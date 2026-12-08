import { createHash } from "node:crypto";
import { and, desc, eq, gte, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import {
  agents,
  budgetPolicies,
  companies,
  heartbeatRuns,
  issues,
  projects,
  type Db,
} from "@paperclipai/db";
import {
  MISSION_STRATEGIST_BUILT_IN_KEY,
  type MissionSettings,
  type MissionSettingsOverride,
} from "@paperclipai/shared";
import { resolveClaudeModel } from "@paperclipai/adapter-claude-local";
import { goalService } from "../../../services/goals.js";
import { projectService } from "../../../services/projects.js";
import { issueService } from "../../../services/issues.js";
import { documentService } from "../../../services/documents.js";
import { issueThreadInteractionService } from "../../../services/issue-thread-interactions.js";
import { approvalService } from "../../../services/approvals.js";
import { builtInAgentService } from "../../../services/built-in-agents.js";
import { agentService } from "../../../services/agents.js";
import { budgetService, budgetServiceInTransaction } from "../../../services/budgets.js";
import { computeObservedSpend } from "../../../services/budget-exposure.js";
import { heartbeatService } from "../../../services/heartbeat.js";
import { queueIssueAssignmentWakeup } from "../../../services/issue-assignment-wakeup.js";
import { instanceSettingsService } from "../../../services/instance-settings.js";
import { logActivity, publishActivity } from "../../../services/activity-log.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../../services/delivery-work-notifications.js";
import { assertAgentRunWriteAllowed } from "../../../agent-run-cancellation.js";
import { agentConfigurationRevision } from "../../../lib/agent-configuration-revision.js";
import type { ActivityPublication } from "../../../types/activity-publication.js";
import { applyStrategistGuards as guardPatch, missingGuardKeys, type StrategistProvisioningState } from "../domain/strategist-guards.js";
import { predictSpendingClass, readEnvPresence } from "../domain/spending-class.js";
import type { ModelCandidate } from "../domain/model-resolver.js";
import type { CapabilityAgent, InteractionFacts, MissionPorts, MissionUnitOfWork, StrategistSnapshot } from "../application/ports.js";
import { MissionError } from "../application/ports.js";
import { missionStore } from "./mission-store.js";
import { isModelPriced, priceResolvedModel, priceSyntheticUsage } from "./pricing.js";

const LOCAL_HARNESSES = new Set(["claude_local", "codex_local", "gemini_local", "opencode_local"]);
const ACTIVE_RUN_STATUSES = ["queued", "scheduled_retry", "running"];
const SYSTEM_ACTOR = { systemId: "missions" };

/** The model a run of this agent would use, resolved as the adapter resolves it. */
function effectiveModel(adapterType: string, adapterConfig: Record<string, unknown>): string | null {
  if (adapterType === "claude_local") {
    const env = Object.fromEntries([...readEnvPresence(adapterConfig.env)].filter(([, value]) => typeof value === "string"));
    const model = resolveClaudeModel(adapterConfig.model, env);
    return model || null;
  }
  return typeof adapterConfig.model === "string" && adapterConfig.model.trim() ? adapterConfig.model.trim() : null;
}

function spendingClassOf(adapterType: string, adapterConfig: Record<string, unknown>) {
  const model = effectiveModel(adapterType, adapterConfig);
  return predictSpendingClass({ adapterType, adapterConfig: { ...adapterConfig, model }, connectionMethod: null }, isModelPriced);
}

function provisioningState(status: string): StrategistProvisioningState {
  return (["not_provisioned", "pending_approval", "needs_setup", "paused", "ready"] as const).find((value) => value === status) ?? "needs_setup";
}

function interactionFacts(raw: Record<string, unknown>): InteractionFacts {
  const payload = (raw.payload ?? {}) as { target?: { revisionId?: string }; questions?: Array<{ id: string; prompt: string; options?: Array<{ id: string; label: string }> }> };
  const result = (raw.result ?? null) as { reason?: string | null; answers?: Array<{ questionId: string; optionIds?: string[]; otherText?: string | null }> } | null;
  const questions = new Map((payload.questions ?? []).map((question) => [question.id, question]));
  const answers = (result?.answers ?? []).flatMap((answer) => {
    const question = questions.get(answer.questionId);
    if (!question) return [];
    const labels = (answer.optionIds ?? []).map((id) => question.options?.find((option) => option.id === id)?.label).filter(Boolean);
    const text = [...labels, answer.otherText?.trim()].filter(Boolean).join("; ");
    return text ? [{ question: question.prompt, answer: text }] : [];
  });
  return {
    id: String(raw.id),
    status: String(raw.status),
    targetRevisionId: payload.target?.revisionId ?? null,
    resolvedByUserId: (raw.resolvedByUserId as string | null | undefined) ?? null,
    answers,
    rejectionReason: result?.reason ?? null,
  };
}

/** Binds the mission ports to the server's services on `db` (root or one transaction). */
/**
 * `publications` is set inside a transaction (published after commit) and
 * undefined on the root database, where activity publishes immediately.
 */
function bindPorts(db: Db, publications: ActivityPublication[] | undefined): MissionPorts {
  const store = missionStore(db);
  const interactions = () => issueThreadInteractionService(db);
  const issueForInteraction = async (companyId: string, issueId: string) => {
    const [issue] = await db.select({ id: issues.id, companyId: issues.companyId, projectId: issues.projectId, goalId: issues.goalId, status: issues.status })
      .from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
    if (!issue) throw new MissionError("not_found", "mission_root_missing", "Mission root task not found");
    return issue;
  };

  const strategist = async (companyId: string, approvalId: string | null): Promise<StrategistSnapshot> => {
    const state = await builtInAgentService(db).get(companyId, MISSION_STRATEGIST_BUILT_IN_KEY);
    const agent = state.agent;
    const approvalStatus = approvalId ? (await approvalService(db).getById(approvalId))?.status ?? null : null;
    if (!agent) return { provisioning: provisioningState(state.status), agent: null, approvalStatus, monthlyPolicy: null, spendingClass: null };
    const [policy] = await db.select().from(budgetPolicies).where(and(
      eq(budgetPolicies.companyId, companyId), eq(budgetPolicies.scopeType, "agent"), eq(budgetPolicies.scopeId, agent.id),
      eq(budgetPolicies.metric, "billed_cents"), eq(budgetPolicies.windowKind, "calendar_month_utc"),
    ));
    const adapterConfig = (agent.adapterConfig ?? {}) as Record<string, unknown>;
    const [lifecycle] = await db.select({ lifecycleState: agents.lifecycleState }).from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.id, agent.id)));
    return {
      provisioning: provisioningState(state.status),
      agent: {
        id: agent.id,
        status: agent.status,
        lifecycleState: lifecycle?.lifecycleState ?? "ready",
        adapterType: agent.adapterType,
        adapterConfig,
        runtimeConfig: (agent.runtimeConfig ?? {}) as Record<string, unknown>,
      },
      approvalStatus,
      monthlyPolicy: policy
        ? { amount: policy.amount, hardStopEnabled: policy.hardStopEnabled, isActive: policy.isActive, unpricedUsagePolicy: policy.unpricedUsagePolicy }
        : null,
      spendingClass: spendingClassOf(agent.adapterType, adapterConfig),
    };
  };

  return {
    insertMission: (values) => store.insert(values),
    findByIdempotencyKey: (companyId, key) => store.findByIdempotencyKey(companyId, key),
    getMission: (companyId, id) => store.get(companyId, id),
    getMissionById: (id) => store.getById(id),
    lockMission: (id) => store.lock(id),
    listMissions: (companyId, limit) => store.list(companyId, limit),
    countActiveMissions: (companyId) => store.countActive(companyId),
    compareAndSet: (id, expectedVersion, patch, now) => store.compareAndSet(id, expectedVersion, patch, now),
    async insertProposal(values) {
      const { row, replayed } = await store.insertProposal(values);
      return { proposal: row as never, replayed };
    },
    acceptedProposal: (missionId, seq) => store.acceptedProposal(missionId, seq) as never,
    latestAcceptedProposal: (missionId, step) => store.latestAccepted(missionId, step) as never,
    latestRejectedProposal: (missionId, seq) => store.latestRejection(missionId, seq) as never,
    companySettings: (companyId) => store.companySettings(companyId) as Promise<{ settings: MissionSettingsOverride; version: number }>,
    putCompanySettings: (companyId, settings, version, userId, now) => store.putCompanySettings(companyId, settings as Record<string, unknown>, version, userId, now),
    dueMissions: (now, limit) => store.due(now, limit),
    activeMissions: (companyId, limit) => store.activeIds(companyId, limit),
    nextDeadline: () => store.nextDeadline(),

    async missionsEnabled() {
      return (await instanceSettingsService(db).getExperimental()).enableMissions === true;
    },
    async instanceMissionSettings() {
      return (await instanceSettingsService(db).getGeneral()).missions ?? {};
    },
    async lockCompany(companyId) {
      const [row] = await db.select({ id: companies.id }).from(companies)
        .where(and(eq(companies.id, companyId), ne(companies.status, "archived"))).for("key share");
      return Boolean(row);
    },
    async createGoal(companyId, input) {
      const goal = await goalService(db).create(companyId, { title: input.title, description: input.description, level: "company", status: "active" });
      return { id: goal.id };
    },
    async createProject(companyId, input) {
      const project = await projectService(db).create(companyId, { name: input.name, description: input.description, status: "in_progress", goalIds: [input.goalId] });
      return { id: project.id };
    },
    async getProject(companyId, id) {
      const [row] = await db.select({ id: projects.id, archivedAt: projects.archivedAt }).from(projects)
        .where(and(eq(projects.companyId, companyId), eq(projects.id, id)));
      return row ? { id: row.id, archived: row.archivedAt !== null } : null;
    },
    async createProjectBudget(companyId, projectId, amountCents, reservationCents, actorUserId) {
      // A lifetime hard stop that also blocks unpriced usage: the planning cap.
      const policy = await budgetServiceInTransaction(db, publications ?? []).upsertPolicy(companyId, {
        scopeType: "project", scopeId: projectId, windowKind: "lifetime", amount: amountCents,
        reservationCents: String(reservationCents), hardStopEnabled: true, unpricedUsagePolicy: "block",
      }, actorUserId);
      return { policyId: policy.policyId };
    },
    async updateProjectBudget(companyId, projectId, amountCents, reservationCents, actorUserId) {
      await budgetService(db).upsertPolicy(companyId, {
        scopeType: "project", scopeId: projectId, windowKind: "lifetime", amount: amountCents,
        reservationCents: String(reservationCents), hardStopEnabled: true, unpricedUsagePolicy: "block",
      }, actorUserId);
    },
    async planningSpend(companyId, projectId, strategistAgentId) {
      const observed = await computeObservedSpend(db, { companyId, scopeType: "project", scopeId: projectId, windowKind: "lifetime", metric: "billed_cents" } as never);
      const block = await budgetService(db).getInvocationBlock(companyId, strategistAgentId, { projectId } as never);
      return {
        spentCents: String(observed.totalExact),
        spentWholeCents: Math.ceil(Number(observed.totalExact)),
        includesUnpricedUsage: observed.unpricedEventCount > 0,
        accountingPending: observed.pendingRunCount > 0,
        hardStop: block !== null,
      };
    },

    async createIssue(companyId, draft) {
      const issue = await issueService(db).create(companyId, {
        title: draft.title,
        description: draft.description,
        status: draft.status,
        priority: "medium",
        projectId: draft.projectId,
        goalId: draft.goalId,
        parentId: draft.parentId,
        assigneeAgentId: draft.assigneeAgentId,
        scope: "agent",
        workMode: "standard",
        originKind: draft.originKind,
        originId: draft.originId,
        createdByUserId: draft.createdByUserId,
        idempotencyKey: draft.idempotencyKey,
      } as never, db);
      return { id: (issue as { id: string }).id };
    },
    async getIssueStatus(companyId, id) {
      const [row] = await db.select({ status: issues.status }).from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, id)));
      return row?.status ?? null;
    },
    async setIssueStatus(companyId, id, status) {
      await issueService(db).update(id, { status, companyGuard: companyId } as never, db);
    },
    async wakeAssignee(companyId, issueId) {
      const [issue] = await db.select({ id: issues.id, assigneeAgentId: issues.assigneeAgentId, status: issues.status }).from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
      if (!issue) return;
      await queueIssueAssignmentWakeup({
        heartbeat: heartbeatService(db),
        issue,
        reason: "mission_step",
        mutation: "create",
        contextSource: "mission.step",
        requestedByActorType: "system",
        requestedByActorId: "missions",
      });
    },
    async stepRunFacts(companyId, issueId, since) {
      const [issue] = await db.select({ status: issues.status, updatedAt: issues.updatedAt }).from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
      const runs = await db.select({ status: heartbeatRuns.status, finishedAt: heartbeatRuns.finishedAt }).from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.companyId, companyId),
          gte(heartbeatRuns.createdAt, since),
          or(eq(heartbeatRuns.issueId, issueId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`),
        ))
        .orderBy(desc(heartbeatRuns.createdAt)).limit(20);
      const finished = runs.map((run) => run.finishedAt).filter((value): value is Date => value instanceof Date);
      return {
        issueStatus: issue?.status ?? null,
        issueUpdatedAt: issue?.updatedAt ?? null,
        activeRun: runs.some((run) => ACTIVE_RUN_STATUSES.includes(run.status)),
        lastFinishedAt: finished.length ? new Date(Math.max(...finished.map((value) => value.getTime()))) : null,
      };
    },
    async upsertRootDocument(companyId, issueId, key, title, body, runId, agentId) {
      const documents = documentService(db);
      const existing = await documents.getIssueDocumentByKey(issueId, key).catch(() => null) as { latestRevisionId?: string } | null | undefined;
      const result = await documents.upsertIssueDocument({
        issueId, key, title, format: "markdown", body,
        baseRevisionId: existing?.latestRevisionId ?? null,
        createdByAgentId: agentId, createdByRunId: runId, createdByUserId: null,
        changeSummary: key === "brief" ? "Mission brief" : "Mission plan",
      } as never);
      return { documentId: result.document.id, revisionId: result.document.latestRevisionId!, revisionNumber: result.document.latestRevisionNumber };
    },
    async documentForRevision(companyId, issueId, key) {
      const document = await documentService(db).getIssueDocumentByKey(issueId, key).catch(() => null) as
        { id: string; companyId: string; latestRevisionId: string | null; latestRevisionNumber: number } | null | undefined;
      if (!document || document.companyId !== companyId || !document.latestRevisionId) return null;
      return { documentId: document.id, revisionId: document.latestRevisionId, revisionNumber: document.latestRevisionNumber };
    },
    async openClarification(companyId, rootIssueId, input) {
      const issue = await issueForInteraction(companyId, rootIssueId);
      const created = await interactions().create(issue, {
        kind: "ask_user_questions",
        idempotencyKey: input.idempotencyKey,
        title: "Answer these questions so the mission can be planned",
        continuationPolicy: "none",
        resolverPolicy: "human_only",
        addresseeUserId: input.addresseeUserId ?? undefined,
        payload: {
          version: 1,
          questions: input.questions.map((question) => ({
            id: question.id,
            prompt: question.prompt,
            selectionMode: "single",
            required: true,
            allowOther: true,
            options: question.options.length
              ? question.options.map((label, index) => ({ id: `option-${index + 1}`, label }))
              : [{ id: "answer", label: "Answer in my own words", freeText: true }],
          })),
        },
      } as never, SYSTEM_ACTOR);
      return { id: created.id };
    },
    async openApproval(companyId, rootIssueId, input) {
      const issue = await issueForInteraction(companyId, rootIssueId);
      const created = await interactions().create(issue, {
        kind: "request_confirmation",
        idempotencyKey: input.idempotencyKey,
        title: "Approve mission plan",
        resolverPolicy: "human_only",
        continuationPolicy: "none",
        addresseeUserId: input.addresseeUserId ?? undefined,
        payload: {
          version: 1,
          prompt: "Approve this mission plan? Approving records the plan; nothing is hired or executed yet.",
          acceptLabel: "Approve plan",
          rejectLabel: "Request changes",
          rejectRequiresReason: true,
          target: { type: "issue_document", issueId: rootIssueId, documentId: input.documentId, key: "plan", revisionId: input.revisionId, revisionNumber: input.revisionNumber },
        },
      } as never, SYSTEM_ACTOR, { supersedePendingSiblingInteractions: true } as never);
      return { id: created.id };
    },
    async readInteraction(companyId, id) {
      const found = await interactions().getById(id) as Record<string, unknown> | null;
      if (!found || found.companyId !== companyId) return null;
      return interactionFacts(found);
    },
    async withdrawInteraction(companyId, rootIssueId, id, reason) {
      const found = await interactions().getById(id) as { status?: string; companyId?: string } | null;
      if (!found || found.companyId !== companyId || found.status !== "pending") return;
      const issue = await issueForInteraction(companyId, rootIssueId);
      await interactions().withdrawInteraction(issue as never, id, { reason }, SYSTEM_ACTOR).catch(() => undefined);
    },

    strategist,
    async applyStrategistGuards(companyId, agentId, settings: MissionSettings) {
      const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
      if (!agent || agent.status === "terminated") return false;
      const facts = {
        id: agent.id, status: agent.status, lifecycleState: agent.lifecycleState, adapterType: agent.adapterType,
        adapterConfig: (agent.adapterConfig ?? {}) as Record<string, unknown>, runtimeConfig: (agent.runtimeConfig ?? {}) as Record<string, unknown>,
      };
      if (!missingGuardKeys(facts, settings).length) return false;
      const { patch } = guardPatch(facts, settings);
      const updated = await agentService(db).update(agent.id, patch as never, {
        expectedConfigurationRevision: agentConfigurationRevision(agent as never),
        recordRevision: { source: "missions" },
      } as never).catch(() => null);
      return updated !== null;
    },
    async provisionStrategist(companyId, settings, requestedByUserId) {
      const service = builtInAgentService(db);
      const current = await service.get(companyId, MISSION_STRATEGIST_BUILT_IN_KEY);
      if (current.status !== "not_provisioned") {
        return { agentId: current.agentId, approvalId: current.approval?.id ?? null };
      }
      const { state, approval } = await service.provision(companyId, MISSION_STRATEGIST_BUILT_IN_KEY, {
        runner: "legacy",
        budgetMonthlyCents: settings.strategistMonthlyBudgetCents,
      }, { requestedByUserId });
      return { agentId: state.agentId, approvalId: approval?.id ?? null };
    },
    async liveRunIssue(companyId, agentId, runId) {
      const [run] = await db.select({ issueId: heartbeatRuns.issueId, contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.id, runId),
          inArray(heartbeatRuns.status, ACTIVE_RUN_STATUSES)));
      if (!run) return null;
      const snapshotIssue = (run.contextSnapshot as { issueId?: unknown } | null)?.issueId;
      return typeof snapshotIssue === "string" ? snapshotIssue : run.issueId ?? null;
    },
    async assertRunWriteAllowed(companyId, agentId, runId) {
      await assertAgentRunWriteAllowed(db, companyId, { agentId, runId });
    },
    async capabilitySnapshot(companyId, excludeAgentId, now) {
      const rows = await db.select().from(agents).where(and(
        eq(agents.companyId, companyId),
        notInArray(agents.status, ["terminated", "pending_approval"]),
        excludeAgentId ? ne(agents.id, excludeAgentId) : undefined,
      ));
      const capabilityAgents: CapabilityAgent[] = rows.map((row) => {
        const adapterConfig = (row.adapterConfig ?? {}) as Record<string, unknown>;
        return {
          agentId: row.id, name: row.name, role: row.role, adapterType: row.adapterType,
          model: effectiveModel(row.adapterType, adapterConfig),
          spendingClass: spendingClassOf(row.adapterType, adapterConfig),
        };
      });
      const models = new Map<string, ModelCandidate>();
      for (const agent of capabilityAgents) {
        if (!agent.model || !LOCAL_HARNESSES.has(agent.adapterType)) continue;
        const key = `${agent.adapterType}:${agent.model}`;
        if (models.has(key)) continue;
        const provider = agent.adapterType === "claude_local" ? "anthropic" : agent.adapterType === "codex_local" ? "openai" : null;
        models.set(key, {
          adapterType: agent.adapterType, model: agent.model, available: true, providerReady: true, toolUse: true, coding: true,
          catalogTier: null, spendingClass: agent.spendingClass,
          pricePerMillionCents: provider ? priceSyntheticUsage(provider, agent.model, { inputTokens: 800_000, outputTokens: 200_000 }) : null,
        });
      }
      return { takenAt: now.toISOString(), agents: capabilityAgents, models: [...models.values()] };
    },
    pricer: priceResolvedModel,

    async logActivity(input) {
      await logActivity(db, {
        companyId: input.companyId,
        actorType: input.actor.type,
        actorId: input.actor.id,
        action: input.action,
        entityType: input.entity.type,
        entityId: input.entity.id,
        ...(input.actor.agentId ? { agentId: input.actor.agentId } : {}),
        ...(input.actor.runId ? { runId: input.actor.runId } : {}),
        ...(input.issueId ? { issueId: input.issueId } : {}),
        details: input.details ?? {},
      }, publications);
    },
    async notify(companyId, missionId) {
      await notifyDeliveryWork(db, DELIVERY_QUEUES.missions, JSON.stringify({ companyId, missionId }));
    },
    sha256: (text) => createHash("sha256").update(text).digest("hex"),
  };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "23505";
}

export function createMissionUnitOfWork(db: Db): MissionUnitOfWork {
  return {
    root: bindPorts(db, undefined),
    async transaction(fn) {
      const publications: ActivityPublication[] = [];
      try {
        const result = await db.transaction(async (tx) => fn(bindPorts(tx as unknown as Db, publications)));
        for (const publication of publications) {
          try { publishActivity(publication); } catch { /* live publication is best effort */ }
        }
        return result;
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new MissionError("conflict", "mission_concurrent_write", "Another request changed this mission at the same time; retry");
        }
        throw error;
      }
    },
  };
}
