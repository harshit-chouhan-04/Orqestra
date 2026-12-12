import { createHash } from "node:crypto";
import { and, desc, eq, gte, inArray, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import {
  agentConfigRevisions,
  agents,
  approvals,
  assets,
  budgetPolicies,
  companies,
  documents,
  heartbeatRuns,
  issueAttachments,
  issueThreadInteractions,
  issueWorkProducts,
  issueComments,
  issueDocuments,
  issueRelations,
  issues,
  creditLedgerEntries,
  connectionGrants,
  costEvents,
  missionNodes,
  missionRoles as missionRoleRows,
  missionRunChecks,
  projects,
  toolCatalogEntries,
  toolConnectionInstalls,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  aiConnectionMetadataSchema,
  isAgentUsingPlatformInference,
  MISSION_NODE_ORIGIN_KIND,
  MISSION_PLANNING_SKILL_ID,
  MISSION_STEP_ORIGIN_KIND,
  MISSION_STRATEGIST_BUILT_IN_KEY,
  type MissionSettings,
  type MissionSpendingClass,
  type MissionSettingsOverride,
  TEAM_HIRE_APPROVAL_TYPE,
} from "@paperclipai/shared";
import { DEFAULT_CLAUDE_LOCAL_MODEL, resolveClaudeModel } from "@paperclipai/adapter-claude-local";
import type { ModelConnection } from "../domain/model-resolver.js";
import { agentBillingFingerprint } from "../domain/agent-change.js";
import { goalService } from "../../../services/goals.js";
import { projectService } from "../../../services/projects.js";
import { issueService } from "../../../services/issues.js";
import { documentService } from "../../../services/documents.js";
import { issueThreadInteractionService } from "../../../services/issue-thread-interactions.js";
import { approvalService } from "../../../services/approvals.js";
import { builtInAgentService } from "../../../services/built-in-agents.js";
import { agentService } from "../../../services/agents.js";
import { companySkillService } from "../../../services/company-skills.js";
import { readPaperclipSkillSyncPreference, writePaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import { catalogSkills, getCatalogSkill } from "@paperclipai/skills-catalog";
import { budgetService, budgetServiceInTransaction } from "../../../services/budgets.js";
import { computeObservedSpend, computeObservedSpends } from "../../../services/budget-exposure.js";
import { heartbeatService } from "../../../services/heartbeat.js";
import { queueIssueAssignmentWakeup } from "../../../services/issue-assignment-wakeup.js";
import { instanceSettingsService } from "../../../services/instance-settings.js";
import { CREDITS_EXHAUSTED, creditsAdmissionBlock, loadCreditsSettings } from "../../../services/credits.js";
import { logActivity, publishActivity } from "../../../services/activity-log.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../../services/delivery-work-notifications.js";
import { assertAgentRunWriteAllowed } from "../../../agent-run-cancellation.js";
import { agentConfigurationRevision } from "../../../lib/agent-configuration-revision.js";
import { createAgentLifecycle } from "../../../services/agent-lifecycle.js";
import { agentInstructionsService } from "../../../services/agent-instructions.js";
import { assertAssignableAgent } from "../../../services/agent-assignability.js";
import { resolveNewAgentRunnerForCompany } from "../../../services/agent-runner-selection.js";
import type { ActivityPublication } from "../../../types/activity-publication.js";
import { applyStrategistGuards as guardPatch, missingGuardKeys, type StrategistProvisioningState } from "../domain/strategist-guards.js";
import { predictSpendingClass, readEnvPresence } from "../domain/spending-class.js";
import { copyCredentialEnv } from "../domain/execution.js";
import type { ModelCandidate } from "../domain/model-resolver.js";
import type {
  CapabilityAgent,
  InteractionFacts,
  MissionDigestFacts,
  PlanningSpend,
  MissionHireInput,
  MissionAgentChangeInput,
  MissionAgentChangeResult,
  MissionHireResult,
  MissionNodeState,
  MissionPorts,
  MissionRoleRecord,
  MissionUnitOfWork,
  StrategistSnapshot,
} from "../application/ports.js";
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

/** M5: the method of the shared AI connection an agent is bound to, if any. */
function boundConnectionMethod(runtimeConfig: unknown): "subscription" | "api_key" | null {
  const binding = (runtimeConfig as { aiConnection?: { mode?: unknown; method?: unknown } } | null)?.aiConnection;
  if (binding?.mode !== "shared") return null;
  return binding.method === "api_key" || binding.method === "subscription" ? binding.method : null;
}

function spendingClassOf(adapterType: string, adapterConfig: Record<string, unknown>, runtimeConfig: unknown) {
  const model = effectiveModel(adapterType, adapterConfig);
  return predictSpendingClass({
    adapterType, adapterConfig: { ...adapterConfig, model }, connectionMethod: boundConnectionMethod(runtimeConfig),
    platformKey: isAgentUsingPlatformInference(runtimeConfig),
  }, isModelPriced);
}

/** M6 decision 1 (amended by S31): what decides how an agent is billed, and its skills. */
function agentBillingNowOf(agent: { adapterType: string; adapterConfig: unknown; runtimeConfig: unknown }) {
  const adapterConfig = (agent.adapterConfig ?? {}) as Record<string, unknown>;
  const runtime = (agent.runtimeConfig ?? {}) as Record<string, unknown>;
  const binding = runtime.aiConnection && typeof runtime.aiConnection === "object" ? runtime.aiConnection as Record<string, unknown> : null;
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  const spendingClass = spendingClassOf(agent.adapterType, adapterConfig, agent.runtimeConfig);
  const fingerprint = agentBillingFingerprint({
    adapterType: agent.adapterType,
    model: effectiveModel(agent.adapterType, adapterConfig),
    aiConnection: binding ? { provider: text(binding.provider), method: text(binding.method), mode: text(binding.mode), connectionId: text(binding.connectionId) } : null,
    platformInference: isAgentUsingPlatformInference(agent.runtimeConfig),
    skills: readPaperclipSkillSyncPreference(adapterConfig).desiredSkills,
    spendingClass,
  });
  return { fingerprint, spendingClass };
}

/** M5 decision 5: the harness each AI connection provider runs on, and its default model. */
const CONNECTION_HARNESS: Record<string, { adapterType: string; defaultModel: string; pricedProvider: "anthropic" }> = {
  anthropic: { adapterType: "claude_local", defaultModel: DEFAULT_CLAUDE_LOCAL_MODEL, pricedProvider: "anthropic" },
};

/**
 * M5 decision 5 (amended by S22): the company's shared AI connections that a
 * new agent may use. A connection qualifies only when it is installed for the
 * whole company, its grant is the organization's and active, and it is healthy;
 * a connection that lists agents refuses an agent hired after it.
 */
async function openSharedAiConnections(db: Pick<Db, "select">, companyId: string): Promise<Array<ModelConnection & { adapterType: string; defaultModel: string; pricedProvider: "anthropic" }>> {
  const rows = await db.select({ connection: toolConnections, grant: connectionGrants }).from(toolConnections)
    .innerJoin(connectionGrants, and(eq(connectionGrants.companyId, toolConnections.companyId), eq(connectionGrants.connectionId, toolConnections.id)))
    .innerJoin(toolConnectionInstalls, and(
      eq(toolConnectionInstalls.connectionId, toolConnections.id),
      eq(toolConnectionInstalls.targetType, "company"),
      eq(toolConnectionInstalls.targetId, companyId),
    ))
    .where(and(
      eq(toolConnections.companyId, companyId),
      eq(toolConnections.connectionPurpose, "ai"),
      eq(toolConnections.enabled, true),
      eq(toolConnections.status, "active"),
      eq(toolConnections.healthStatus, "ok"),
      eq(connectionGrants.kind, "organization"),
      eq(connectionGrants.status, "active"),
    ))
    .orderBy(toolConnections.createdAt, toolConnections.id);
  return rows.flatMap(({ connection, grant }) => {
    const metadata = aiConnectionMetadataSchema.safeParse((connection.config as Record<string, unknown>).ai);
    // A routed connection runs another provider's protocol; M5 offers direct providers only.
    if (!metadata.success || metadata.data.routing) return [];
    const harness = CONNECTION_HARNESS[metadata.data.provider];
    if (!harness) return [];
    return [{ connectionId: connection.id, grantId: grant.id, provider: metadata.data.provider, method: metadata.data.method, name: connection.name, ...harness }];
  });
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
      spendingClass: spendingClassOf(agent.adapterType, adapterConfig, agent.runtimeConfig),
    };
  };

  return {
    insertMission: (values) => store.insert(values),
    continuationOf: (missionId) => store.continuationOf(missionId),
    findByIdempotencyKey: (companyId, key) => store.findByIdempotencyKey(companyId, key),
    getMission: (companyId, id) => store.get(companyId, id),
    getMissionById: (id) => store.getById(id),
    lockMission: (id) => store.lock(id),
    listMissionPage: (companyId, query) => store.listPage(companyId, query) as never,
    countMissionStates: (companyId, q) => store.countStates(companyId, q),
    listDrafts: (companyId, userId) => store.listDrafts(companyId, userId),
    getDraft: (companyId, draftId) => store.getDraft(companyId, draftId),
    countDrafts: (companyId, userId) => store.countDrafts(companyId, userId),
    insertDraft: ({ now, ...values }) => store.insertDraft({ ...values, createdAt: now, updatedAt: now }),
    updateDraft: (companyId, userId, draftId, patch) => store.updateDraft(companyId, userId, draftId, patch),
    deleteDraft: (companyId, userId, draftId) => store.deleteDraft(companyId, userId, draftId),
    async uncheckedRuns(mission, limit) {
      // The mission's own tasks: the root, and the step and node tasks it created.
      const missionTasks = db.select({ id: sql<string>`${issues.id}::text` }).from(issues).where(and(
        eq(issues.companyId, mission.companyId),
        or(eq(issues.id, mission.rootIssueId), and(eq(issues.originId, mission.id), inArray(issues.originKind, [MISSION_STEP_ORIGIN_KIND, MISSION_NODE_ORIGIN_KIND]))),
      ));
      const metered = sql`${costEvents.billingType} = 'metered_api'`;
      const rows = await db.select({
        runId: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        adapterType: agents.adapterType,
        adapterConfig: agents.adapterConfig,
        runtimeConfig: agents.runtimeConfig,
        unpriced: sql<number>`count(${costEvents.id}) filter (where ${metered} and ${costEvents.costStatus} = 'unpriced')::int`,
        priced: sql<number>`count(${costEvents.id}) filter (where ${metered} and ${costEvents.costStatus} <> 'unpriced')::int`,
        subscription: sql<number>`count(${costEvents.id}) filter (where ${costEvents.billingType} like 'subscription%')::int`,
      }).from(heartbeatRuns)
        .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)))
        .leftJoin(costEvents, and(eq(costEvents.heartbeatRunId, heartbeatRuns.id), eq(costEvents.companyId, heartbeatRuns.companyId)))
        .where(and(
          eq(heartbeatRuns.companyId, mission.companyId),
          // Settled: accounting wrote the run's cost, and no late receipt is still owed.
          sql`${heartbeatRuns.costAccountedAt} is not null`,
          sql`${heartbeatRuns.usageJson}->>'accountingLateReceiptPending' is distinct from 'true'`,
          sql`coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.issueId}::text) in (${missionTasks})`,
          sql`not exists (select 1 from ${missionRunChecks} where ${missionRunChecks.missionId} = ${mission.id} and ${missionRunChecks.runId} = ${heartbeatRuns.id})`,
        ))
        .groupBy(heartbeatRuns.id, agents.id)
        .orderBy(heartbeatRuns.costAccountedAt, heartbeatRuns.id)
        .limit(limit);
      return rows.map((row) => ({
        runId: row.runId,
        agentId: row.agentId,
        observed: { unpricedMeteredEvents: row.unpriced, pricedMeteredEvents: row.priced, subscriptionEvents: row.subscription },
        agentSpendingClass: spendingClassOf(row.adapterType, (row.adapterConfig ?? {}) as Record<string, unknown>, row.runtimeConfig),
      }));
    },
    recordRunChecks: (companyId, missionId, rows, now) => store.insertRunChecks(rows.map((row) => ({ ...row, companyId, missionId, checkedAt: now }))),
    acceptRunChecks: (missionId, now) => store.acceptRunChecks(missionId, now),
    acceptedBillingAgents: (missionId) => store.acceptedBillingAgents(missionId),
    async openBillingMismatch(missionId) {
      const row = await store.openBillingMismatch(missionId);
      return row ? {
        runId: row.runId, agentId: row.agentId, expectedClass: row.expectedClass as MissionSpendingClass | null,
        observed: row.observed, contradicts: row.contradicts, acceptedAt: row.acceptedAt, checkedAt: row.checkedAt,
      } : null;
    },
    async missionDigestFacts(companyId, page) {
      const facts = new Map<string, MissionDigestFacts>();
      if (!page.length) return facts;
      const missionIds = page.map((mission) => mission.id);
      const projectIds = [...new Set(page.map((mission) => mission.projectId))];
      // Four reads for the whole page, whatever its size (M4 decision 13).
      const [nodeRows, roleRows, spends, pausedRows, confirmationRows] = await Promise.all([
        db.select({ missionId: missionNodes.missionId, nodeKey: missionNodes.nodeKey, issueId: missionNodes.issueId, title: issues.title, status: issues.status })
          .from(missionNodes)
          .leftJoin(issues, and(eq(issues.id, missionNodes.issueId), eq(issues.companyId, missionNodes.companyId)))
          .where(and(eq(missionNodes.companyId, companyId), inArray(missionNodes.missionId, missionIds), isNull(missionNodes.retiredAt)))
          .orderBy(missionNodes.position),
        db.select({ missionId: missionRoleRows.missionId, status: missionRoleRows.status }).from(missionRoleRows)
          .where(and(eq(missionRoleRows.companyId, companyId), inArray(missionRoleRows.missionId, missionIds))),
        computeObservedSpends(db, projectIds.map((projectId) => ({
          companyId, scopeType: "project", scopeId: projectId, windowKind: "lifetime", metric: "billed_cents",
        }) as never)),
        db.select({ id: projects.id }).from(projects).where(and(
          eq(projects.companyId, companyId), inArray(projects.id, projectIds), eq(projects.pauseReason, "budget"), sql`${projects.pausedAt} is not null`)),
        pendingConfirmationRows(db, companyId, missionIds),
      ]);
      const spentByProject = new Map(projectIds.map((projectId, index) => [projectId, String(spends[index]!.totalExact)]));
      // M4 decision 7: an attached mission counts its own task tree; one more read for all of them.
      const attached = page.filter((mission) => mission.projectMode === "attached");
      const trees = await treeSpends(db, companyId, attached.map((mission) => mission.rootIssueId));
      const spentByRoot = new Map(attached.map((mission, index) => [mission.rootIssueId, trees[index]!.spentCents]));
      const paused = new Set(pausedRows.map((row) => row.id));
      for (const mission of page) {
        facts.set(mission.id, {
          missionSpentCents: (mission.projectMode === "attached" ? spentByRoot.get(mission.rootIssueId) : spentByProject.get(mission.projectId)) ?? "0",
          budgetPaused: paused.has(mission.projectId),
          roles: roleRows.filter((row) => row.missionId === mission.id),
          nodes: nodeRows.filter((row) => row.missionId === mission.id)
            .map((row) => ({ title: row.title ?? row.nodeKey, issueId: row.issueId, status: row.status })),
          pendingConfirmations: confirmationRows.filter((row) => row.missionId === mission.id).length,
        });
      }
      return facts;
    },
    pendingConfirmations: (companyId, missionIds) => pendingConfirmationRows(db, companyId, missionIds),
    countActiveMissions: (companyId) => store.countActive(companyId),
    followUps: (companyId, parentMissionId) => store.followUps(companyId, parentMissionId) as never,
    compareAndSet: (id, expectedVersion, patch, now) => store.compareAndSet(id, expectedVersion, patch, now),
    async insertProposal(values) {
      const { row, replayed } = await store.insertProposal(values);
      return { proposal: row as never, replayed };
    },
    acceptedProposal: (missionId, seq) => store.acceptedProposal(missionId, seq) as never,
    latestAcceptedProposal: (missionId, step) => store.latestAccepted(missionId, step) as never,
    latestRejectedProposal: (missionId, seq) => store.latestRejection(missionId, seq) as never,
    proposalForRevision: (missionId, revisionId) => store.proposalForRevision(missionId, revisionId) as never,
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
      const budgets = publications ? budgetServiceInTransaction(db, publications) : budgetService(db);
      await budgets.upsertPolicy(companyId, {
        scopeType: "project", scopeId: projectId, windowKind: "lifetime", amount: amountCents,
        reservationCents: String(reservationCents), hardStopEnabled: true, unpricedUsagePolicy: "block",
      }, actorUserId);
    },
    async missionSpend(mission, strategistAgentId) {
      if (mission.projectMode !== "attached") return projectSpend(db, mission.companyId, mission.projectId, strategistAgentId);
      const [tree] = await treeSpends(db, mission.companyId, [mission.rootIssueId]);
      const block = await budgetService(db).getInvocationBlock(mission.companyId, strategistAgentId, { projectId: mission.projectId } as never);
      return {
        spentCents: tree!.spentCents,
        spentWholeCents: Math.ceil(Number(tree!.spentCents)),
        includesUnpricedUsage: tree!.unpricedCount > 0,
        accountingPending: tree!.runningCount > 0,
        hardStop: block !== null,
      };
    },
    async issueAttachments(companyId, issueId) {
      const rows = await db.select({ id: issueAttachments.id, name: assets.originalFilename, contentType: assets.contentType, byteSize: assets.byteSize })
        .from(issueAttachments)
        .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
        .where(and(eq(issueAttachments.companyId, companyId), eq(issueAttachments.issueId, issueId)))
        .orderBy(issueAttachments.createdAt, issueAttachments.id);
      // The path the attachment routes serve; the run token reads it (S18).
      return rows.map((row) => ({ id: row.id, name: row.name ?? "file", contentType: row.contentType, byteSize: Number(row.byteSize),
        contentPath: `/api/attachments/${row.id}/content` }));
    },
    async moveMissionTasks(companyId, rootIssueId, projectId) {
      const moved = await db.update(issues).set({ projectId, projectWorkspaceId: null, updatedAt: new Date() })
        .where(and(eq(issues.companyId, companyId), or(eq(issues.id, rootIssueId), eq(issues.parentId, rootIssueId))))
        .returning({ id: issues.id });
      return moved.length;
    },
    async projectBudgetAmount(companyId, projectId) {
      const [policy] = await db.select({ amount: budgetPolicies.amount }).from(budgetPolicies).where(and(
        eq(budgetPolicies.companyId, companyId), eq(budgetPolicies.scopeType, "project"), eq(budgetPolicies.scopeId, projectId),
        eq(budgetPolicies.windowKind, "lifetime")));
      return policy ? Number(policy.amount) : null;
    },
    async setAttachedProjectBudget(companyId, projectId, amountCents, actorUserId) {
      const budgets = publications ? budgetServiceInTransaction(db, publications) : budgetService(db);
      // Only the amount and the hard stop; the owner's reservation and unpriced-usage choices stay.
      await budgets.upsertPolicy(companyId, {
        scopeType: "project", scopeId: projectId, windowKind: "lifetime", amount: amountCents, hardStopEnabled: true,
      }, actorUserId);
    },
    planningSpend: (companyId, projectId, strategistAgentId) => projectSpend(db, companyId, projectId, strategistAgentId),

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
        ...(draft.blockedByIssueIds?.length ? { blockedByIssueIds: draft.blockedByIssueIds } : {}),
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
    async rootDocumentBody(companyId, issueId, key) {
      const [row] = await db.select({ body: documents.latestBody }).from(issueDocuments)
        .innerJoin(documents, and(eq(documents.id, issueDocuments.documentId), eq(documents.companyId, companyId)))
        .where(and(eq(issueDocuments.companyId, companyId), eq(issueDocuments.issueId, issueId), eq(issueDocuments.key, key)));
      return row?.body ?? null;
    },
    async issueDocuments(companyId, issueIds) {
      const result = new Map<string, Array<{ key: string; title: string | null }>>();
      if (!issueIds.length) return result;
      const rows = await db.select({ issueId: issueDocuments.issueId, key: issueDocuments.key, title: documents.title })
        .from(issueDocuments).innerJoin(documents, eq(documents.id, issueDocuments.documentId))
        .where(and(eq(issueDocuments.companyId, companyId), inArray(issueDocuments.issueId, issueIds)));
      for (const row of rows) result.set(row.issueId, [...(result.get(row.issueId) ?? []), { key: row.key, title: row.title }]);
      return result;
    },
    async deliverableOutputs(companyId, issueIds, keys, options) {
      if (!issueIds.length || !keys.length) return { documents: [], workProducts: [] };
      const documentRows = await db.select({
        issueId: issueDocuments.issueId, key: issueDocuments.key, title: documents.title,
        body: options?.bodies ? documents.latestBody : sql<string | null>`null`,
      }).from(issueDocuments).innerJoin(documents, eq(documents.id, issueDocuments.documentId))
        .where(and(eq(issueDocuments.companyId, companyId), inArray(issueDocuments.issueId, issueIds), inArray(issueDocuments.key, keys)))
        .orderBy(issueDocuments.issueId, issueDocuments.key);
      const deliverableKey = sql<string>`${issueWorkProducts.metadata} ->> 'deliverableKey'`;
      const productRows = await db.select({
        issueId: issueWorkProducts.issueId, id: issueWorkProducts.id, title: issueWorkProducts.title, url: issueWorkProducts.url, deliverableKey,
        attachmentId: issueAttachments.id, filename: assets.originalFilename, contentType: assets.contentType,
      }).from(issueWorkProducts)
        // A file is linked through an attachment of the same task (S23).
        .leftJoin(issueAttachments, and(
          sql`${issueAttachments.id}::text = ${issueWorkProducts.metadata} ->> 'attachmentId'`,
          eq(issueAttachments.issueId, issueWorkProducts.issueId),
          eq(issueAttachments.companyId, issueWorkProducts.companyId),
        ))
        .leftJoin(assets, eq(assets.id, issueAttachments.assetId))
        .where(and(eq(issueWorkProducts.companyId, companyId), inArray(issueWorkProducts.issueId, issueIds), inArray(deliverableKey, keys)))
        .orderBy(issueWorkProducts.createdAt, issueWorkProducts.id);
      return {
        documents: documentRows.map((row) => ({ issueId: row.issueId, key: row.key, title: row.title, ...(row.body !== null ? { body: row.body } : {}) })),
        workProducts: productRows.map((row) => ({
          issueId: row.issueId, id: row.id, title: row.title, url: row.url, deliverableKey: row.deliverableKey,
          attachment: row.attachmentId ? { id: row.attachmentId, filename: row.filename, contentType: row.contentType } : null,
        })),
      };
    },
    async missionNodeOfIssue(companyId, issueId) {
      const [row] = await db.select({ missionId: missionNodes.missionId, nodeKey: missionNodes.nodeKey }).from(missionNodes)
        .where(and(eq(missionNodes.companyId, companyId), eq(missionNodes.issueId, issueId))).limit(1);
      return row ?? null;
    },
    async attachmentObjects(companyId, attachmentIds) {
      const result = new Map<string, { companyId: string; objectKey: string }>();
      if (!attachmentIds.length) return result;
      const rows = await db.select({ id: issueAttachments.id, objectKey: assets.objectKey }).from(issueAttachments)
        .innerJoin(assets, eq(assets.id, issueAttachments.assetId))
        .where(and(eq(issueAttachments.companyId, companyId), inArray(issueAttachments.id, attachmentIds)));
      for (const row of rows) result.set(row.id, { companyId, objectKey: row.objectKey });
      return result;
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
        changeSummary: key === "brief" ? "Mission brief" : key === "plan" ? "Mission plan" : "Mission report",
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
    async ensureAgentSkills(companyId, agentId, catalogIds) {
      const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
      if (!agent || agent.status === "terminated") return false;
      const result = await withCatalogSkills(db, companyId, (agent.adapterConfig ?? {}) as Record<string, unknown>, catalogIds);
      if (!result.changed) return false;
      const updated = await agentService(db).update(agent.id, { adapterConfig: result.adapterConfig } as never, {
        expectedConfigurationRevision: agentConfigurationRevision(agent as never),
        recordRevision: { source: "missions" },
      } as never).catch(() => null);
      return updated !== null;
    },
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
          spendingClass: spendingClassOf(row.adapterType, adapterConfig, row.runtimeConfig),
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
          catalogTier: null, spendingClass: agent.spendingClass, sourceAgentId: agent.agentId,
          pricePerMillionCents: provider ? priceSyntheticUsage(provider, agent.model, { inputTokens: 800_000, outputTokens: 200_000 }) : null,
        });
      }
      // M5 decision 7: a shared connection is preferred over a copied key for
      // the same model: the board sees it and can revoke it. It offers the
      // models agents of its harness already use, or the harness's default.
      for (const connection of await openSharedAiConnections(db, companyId)) {
        const { adapterType, defaultModel, pricedProvider, ...binding } = connection;
        const seen = [...models.values()].filter((candidate) => candidate.adapterType === adapterType);
        const modelIds = seen.length ? [...new Set(seen.map((candidate) => candidate.model))] : [defaultModel];
        for (const model of modelIds) {
          const key = `${adapterType}:${model}`;
          if (models.get(key)?.connection) continue;
          const spendingClass = predictSpendingClass({ adapterType, adapterConfig: { model }, connectionMethod: binding.method }, isModelPriced);
          models.set(key, {
            adapterType, model, available: true, providerReady: true, toolUse: true, coding: true, catalogTier: null, spendingClass,
            ...(models.get(key)?.sourceAgentId ? { sourceAgentId: models.get(key)!.sourceAgentId } : {}),
            pricePerMillionCents: priceSyntheticUsage(pricedProvider, model, { inputTokens: 800_000, outputTokens: 200_000 }),
            connection: binding,
          });
        }
      }
      // M5 decision 12: the write tools a publish node may call, on enabled, healthy Apps connections.
      const publishTools = await db.select({
        connectionId: toolConnections.id, connectionName: toolConnections.name, toolName: toolCatalogEntries.toolName, title: toolCatalogEntries.title,
      }).from(toolCatalogEntries)
        .innerJoin(toolConnections, and(eq(toolConnections.id, toolCatalogEntries.connectionId), eq(toolConnections.companyId, toolCatalogEntries.companyId)))
        .where(and(
          eq(toolCatalogEntries.companyId, companyId),
          eq(toolCatalogEntries.status, "active"),
          eq(toolCatalogEntries.isWrite, true),
          eq(toolConnections.connectionPurpose, "tool"),
          eq(toolConnections.enabled, true),
          eq(toolConnections.status, "active"),
        ))
        .orderBy(toolConnections.name, toolCatalogEntries.toolName)
        .limit(200);
      // M5 decision 20: catalog skills a role may name, for the Strategist to choose from.
      const roleSkills = catalogSkills
        .filter((skill) => skill.compatibility === "compatible" && skill.id !== MISSION_PLANNING_SKILL_ID)
        .map((skill) => ({ id: skill.id, name: skill.name, description: skill.description }));
      return { takenAt: now.toISOString(), agents: capabilityAgents, models: [...models.values()], publishTools, catalogSkills: roleSkills };
    },
    pricer: priceResolvedModel,

    async missionRoles(missionId) {
      return (await store.roles(missionId)) as MissionRoleRecord[];
    },
    insertMissionRoles: (rows) => store.insertRoles(rows),
    updateMissionRole: (id, fromStatus, patch, now, updatedBefore) => store.updateRole(id, fromStatus, patch, now, updatedBefore),
    insertMissionNodes: (rows) => store.insertNodes(rows),
    addRevisionNodes: (rows) => store.addRevisionNodes(rows),
    reviseNode: (nodeId, patch) => store.reviseNode(nodeId, patch),
    retireNode: (nodeId, now) => store.retireNode(nodeId, now),
    async lockNodeIssues(companyId, issueIds) {
      if (!issueIds.length) return [];
      return db.select({ id: issues.id, status: issues.status, startedAt: issues.startedAt }).from(issues)
        .where(and(eq(issues.companyId, companyId), inArray(issues.id, issueIds)))
        .orderBy(issues.id).for("update");
    },
    async updateNodeIssue(companyId, issueId, revision) {
      await issueService(db).update(issueId, {
        title: revision.title,
        description: revision.description,
        assigneeAgentId: revision.assigneeAgentId,
        blockedByIssueIds: revision.blockedByIssueIds,
        ...(revision.status ? { status: revision.status } : {}),
        companyGuard: companyId,
      } as never, db);
    },
    setNodeIssue: (nodeId, issueId) => store.setNodeIssue(nodeId, issueId),
    startReworkRound: (nodeId, round, now) => store.startReworkRound(nodeId, round, now),
    setNodeReworkPending: (nodeId, round, checkNodeKey) => store.setNodeReworkPending(nodeId, round, checkNodeKey),
    moveNodeIssue: (fromNodeId, toNodeId, issueId) => store.moveNodeIssue(fromNodeId, toNodeId, issueId),
    async verificationFailureNote(companyId, issueId) {
      const [issue] = await db.select({ assigneeAgentId: issues.assigneeAgentId, startedAt: issues.startedAt }).from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
      if (!issue?.assigneeAgentId || !issue.startedAt) return null;
      const [comment] = await db.select({ body: issueComments.body }).from(issueComments).where(and(
        eq(issueComments.companyId, companyId),
        eq(issueComments.issueId, issueId),
        eq(issueComments.authorAgentId, issue.assigneeAgentId),
        eq(issueComments.origin, "comment"),
        isNull(issueComments.deletedAt),
        gte(issueComments.createdAt, issue.startedAt),
      )).orderBy(desc(issueComments.createdAt)).limit(1);
      return comment?.body ?? null;
    },
    async reopenNodeIssue(companyId, issueId, comment) {
      const [issue] = await db.select({ status: issues.status }).from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
      if (issue?.status !== "done") return false;
      await issueService(db).update(issueId, { status: "todo", companyGuard: companyId } as never, db);
      await issueService(db).addComment(issueId, comment, {}, { authorType: "system" }, db);
      return true;
    },
    async addSystemComment(companyId, issueId, body) {
      const [issue] = await db.select({ id: issues.id }).from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
      if (issue) await issueService(db).addComment(issueId, body, {}, { authorType: "system" }, db);
    },
    async listMissionNodes(companyId, missionId) {
      const blockers = sql<number>`(
        select count(*)::integer from ${issueRelations} r
        join ${issues} blocker on blocker.id = r.issue_id
        where r.related_issue_id = ${missionNodes.issueId} and r.type = 'blocks' and blocker.status <> 'done'
      )`;
      const rows = await db.select({
        id: missionNodes.id, nodeKey: missionNodes.nodeKey, kind: missionNodes.kind, roleKey: missionNodes.roleKey,
        position: missionNodes.position, issueId: missionNodes.issueId, reworkRound: missionNodes.reworkRound,
        reworkRequestedAt: missionNodes.reworkRequestedAt, addedInRevisionId: missionNodes.addedInRevisionId,
        reworkPendingRound: missionNodes.reworkPendingRound, reworkPendingCheckKey: missionNodes.reworkPendingCheckKey,
        title: issues.title, identifier: issues.identifier, status: issues.status, assigneeAgentId: issues.assigneeAgentId,
        startedAt: issues.startedAt, updatedAt: issues.updatedAt, openBlockers: blockers,
      }).from(missionNodes)
        .leftJoin(issues, and(eq(issues.id, missionNodes.issueId), eq(issues.companyId, missionNodes.companyId)))
        .where(and(eq(missionNodes.companyId, companyId), eq(missionNodes.missionId, missionId), isNull(missionNodes.retiredAt)))
        .orderBy(missionNodes.position);
      return rows.map((row) => ({ ...row, openBlockers: Number(row.openBlockers ?? 0) })) as MissionNodeState[];
    },
    changeMissionAgent: (input) => changeMissionAgent(db, input),
    async agentHasLiveRun(companyId, agentId) {
      const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId), inArray(heartbeatRuns.status, ACTIVE_RUN_STATUSES))).limit(1);
      return Boolean(run);
    },
    async agentBillingNow(companyId, agentIds) {
      const result = new Map<string, { fingerprint: string; spendingClass: MissionSpendingClass; latestRevisionId: string | null }>();
      if (!agentIds.length) return result;
      const rows = await db.select({ id: agents.id, adapterType: agents.adapterType, adapterConfig: agents.adapterConfig, runtimeConfig: agents.runtimeConfig, status: agents.status })
        .from(agents).where(and(eq(agents.companyId, companyId), inArray(agents.id, [...agentIds])));
      for (const row of rows) {
        if (row.status === "terminated") continue;
        const [latest] = await db.select({ id: agentConfigRevisions.id }).from(agentConfigRevisions)
          .where(eq(agentConfigRevisions.agentId, row.id)).orderBy(desc(agentConfigRevisions.createdAt)).limit(1);
        result.set(row.id, { ...agentBillingNowOf(row), latestRevisionId: latest?.id ?? null });
      }
      return result;
    },
    async rollbackAgentConfiguration(companyId, agentId, revisionId, userId) {
      const [agent] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
      if (!agent) return { ok: false, detail: "The agent is gone" };
      try {
        const rolledBack = await agentService(db).rollbackConfigRevision(agentId, revisionId, { userId });
        return rolledBack ? { ok: true } : { ok: false, detail: "The earlier configuration is gone" };
      } catch (error) {
        return { ok: false, detail: error instanceof Error ? error.message : "The earlier configuration cannot be restored" };
      }
    },
    async agentStaffing(companyId, agentId) {
      const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
      if (!agent) return null;
      let unassignableReason: string | null = null;
      try {
        await assertAssignableAgent(db, companyId, agentId, { kind: "work" });
      } catch (error) {
        const details = (error as { details?: { reason?: unknown } }).details;
        unassignableReason = typeof details?.reason === "string" ? details.reason : "unassignable";
      }
      const adapterConfig = (agent.adapterConfig ?? {}) as Record<string, unknown>;
      return { id: agent.id, name: agent.name, status: agent.status, unassignableReason, lifecycleState: agent.lifecycleState,
        spendingClass: spendingClassOf(agent.adapterType, adapterConfig, agent.runtimeConfig) };
    },
    async findMissionAgent(companyId, missionId, roleKey) {
      const [agent] = await db.select({ id: agents.id, status: agents.status }).from(agents).where(and(
        eq(agents.companyId, companyId),
        ne(agents.status, "terminated"),
        sql`${agents.metadata} ->> 'missionId' = ${missionId}`,
        sql`${agents.metadata} ->> 'missionRoleKey' = ${roleKey}`,
      )).limit(1);
      if (!agent) return null;
      // M4: the team approval that lists the agent, if one is open; asking for the team adopts it otherwise.
      const [team] = agent.status === "pending_approval" ? await db.select({ id: approvals.id }).from(approvals).where(and(
        eq(approvals.companyId, companyId), eq(approvals.type, TEAM_HIRE_APPROVAL_TYPE),
        inArray(approvals.status, ["pending", "revision_requested"]),
        sql`${approvals.payload} @> ${JSON.stringify({ missionId, agents: [{ agentId: agent.id }] })}::jsonb`,
      )).limit(1) : [];
      return { id: agent.id, status: agent.status, approvalId: team?.id ?? null };
    },
    hireMissionAgent: (input) => hireMissionAgent(db, input),
    async openTeamHireApproval(companyId, missionId) {
      const [row] = await db.select({ id: approvals.id, payload: approvals.payload }).from(approvals).where(and(
        eq(approvals.companyId, companyId), eq(approvals.type, TEAM_HIRE_APPROVAL_TYPE),
        inArray(approvals.status, ["pending", "revision_requested"]),
        sql`${approvals.payload} ->> 'missionId' = ${missionId}`,
      )).orderBy(desc(approvals.createdAt)).limit(1);
      const listed = Array.isArray(row?.payload?.agents) ? row.payload.agents as Array<{ agentId?: unknown }> : [];
      return row ? { id: row.id, agentIds: listed.flatMap((entry) => typeof entry?.agentId === "string" ? [entry.agentId] : []) } : null;
    },
    async requestTeamHire(input) {
      // Each entry carries what a `hire_agent` payload carries, read from the pending agent.
      const pending = await db.select().from(agents).where(and(eq(agents.companyId, input.companyId), inArray(agents.id, input.agentIds),
        eq(agents.status, "pending_approval")));
      const byId = new Map(pending.map((agent) => [agent.id, agent]));
      const entries = input.agentIds.flatMap((agentId) => {
        const agent = byId.get(agentId);
        return agent ? [{
          agentId, name: agent.name, role: agent.role, title: agent.title, capabilities: agent.capabilities,
          adapterType: agent.adapterType, adapterConfig: agent.adapterConfig, runtimeConfig: agent.runtimeConfig,
          budgetMonthlyCents: agent.budgetMonthlyCents, metadata: agent.metadata,
        }] : [];
      });
      const approval = await approvalService(db).create(input.companyId, {
        type: TEAM_HIRE_APPROVAL_TYPE,
        requestedByAgentId: null,
        requestedByUserId: input.requestedByUserId,
        status: "pending",
        payload: { missionId: input.missionId, agents: entries },
        decisionNote: null, decidedByUserId: null, decidedAt: null, updatedAt: new Date(),
      }) as { id: string };
      return approval.id;
    },
    async approvalStatus(companyId, approvalId) {
      const [row] = await db.select({ status: approvals.status }).from(approvals)
        .where(and(eq(approvals.companyId, companyId), eq(approvals.id, approvalId)));
      return row?.status ?? null;
    },
    async cancelApproval(companyId, approvalId, reason, userId) {
      const [row] = await db.select({ status: approvals.status }).from(approvals)
        .where(and(eq(approvals.companyId, companyId), eq(approvals.id, approvalId)));
      if (!row || (row.status !== "pending" && row.status !== "revision_requested")) return;
      await approvalService(db).cancel(approvalId, reason, { cancelledByUserId: userId });
    },
    async creditsUsed(companyId, projectId) {
      if (!(await loadCreditsSettings(db)).enabled) return null;
      const [row] = await db.select({ total: sql<string>`coalesce(sum(${creditLedgerEntries.amountMicro}), 0)` })
        .from(creditLedgerEntries)
        .where(and(
          eq(creditLedgerEntries.companyId, companyId),
          inArray(creditLedgerEntries.kind, ["usage", "fee"]),
          inArray(creditLedgerEntries.issueId, db.select({ id: issues.id }).from(issues)
            .where(and(eq(issues.companyId, companyId), eq(issues.projectId, projectId)))),
        ));
      // Charges are negative entries; a corrected charge can only bring the total back toward zero.
      const total = -BigInt(row?.total ?? "0");
      return total > 0n ? total : 0n;
    },
    async creditsFacts(companyId, issueIds, since) {
      const settings = await loadCreditsSettings(db);
      if (!settings.enabled) return { refused: false, available: true };
      const [refused] = issueIds.length ? await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, companyId),
        eq(heartbeatRuns.errorCode, CREDITS_EXHAUSTED),
        gte(heartbeatRuns.createdAt, since),
        or(inArray(heartbeatRuns.issueId, issueIds), inArray(sql<string>`${heartbeatRuns.contextSnapshot}->>'issueId'`, issueIds)),
      )).limit(1) : [];
      return { refused: Boolean(refused), available: !(await creditsAdmissionBlock(db, companyId, { settings })) };
    },
    async projectBudgetPaused(companyId, projectId) {
      const [row] = await db.select({ pauseReason: projects.pauseReason, pausedAt: projects.pausedAt }).from(projects)
        .where(and(eq(projects.companyId, companyId), eq(projects.id, projectId)));
      return row?.pauseReason === "budget" && row.pausedAt !== null;
    },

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

/**
 * Hires the agent for one mission role through the normal lifecycle. When the
 * company requires approval the agent stays pending; staffing then asks for
 * the whole team with one `hire_agents` approval (M4). The configuration comes from settings and the source
 * agent, never from the model: the adapter and model the plan resolved, the
 * source agent's company secret references and non-secret flags, the
 * Strategist's run limits and a monthly hard stop. The spending class is
 * predicted again from the final configuration and must match the estimate.
 */
/**
 * The model and credentials a mission agent gets from a candidate (M2, M5,
 * M6): a shared AI connection is bound, with no key copied; otherwise the
 * source agent's company secret references and Orqestra's key flag are copied.
 */
async function candidateConfig(
  db: Db, companyId: string, model: string, connection: ModelConnection | null,
  source: { adapterConfig: unknown; runtimeConfig: unknown } | null,
): Promise<{ ok: true; adapterConfig: Record<string, unknown>; runtimeConfig: Record<string, unknown> }
  | { ok: false; code: "role_model_unset" | "role_spending_class_changed"; detail: string }> {
  if (connection) {
    // M5 decision 6: bind the shared connection; no key is copied. It must still be open to every agent.
    const open = (await openSharedAiConnections(db, companyId))
      .find((entry) => entry.connectionId === connection.connectionId && entry.grantId === connection.grantId);
    if (!open) return { ok: false, code: "role_model_unset", detail: "The AI connection is gone or no longer open to every agent" };
    return { ok: true, adapterConfig: { model },
      runtimeConfig: { aiConnection: { provider: open.provider, method: open.method, mode: "shared", connectionId: open.connectionId, grantId: open.grantId } } };
  }
  if (!source) return { ok: false, code: "role_model_unset", detail: "The agent the model was seen on is gone or changed its adapter" };
  const credentials = copyCredentialEnv(((source.adapterConfig ?? {}) as Record<string, unknown>).env);
  if (!credentials.ok) {
    return { ok: false, code: "role_spending_class_changed",
      detail: `The source agent's ${credentials.key} is ${credentials.reason === "user_secret" ? "a person's own secret" : "an inline key"} and is never copied` };
  }
  // A source agent on Orqestra's key passes the key on: the agent runs through
  // the same platform proxy, never with a copied credential.
  const platformKey = isAgentUsingPlatformInference(source.runtimeConfig);
  return { ok: true, adapterConfig: { model, ...(Object.keys(credentials.env).length ? { env: credentials.env } : {}) },
    runtimeConfig: platformKey ? { platformInference: true } : {} };
}

/**
 * M6 decisions 3-4: moves a hired agent to another model candidate of its
 * harness, and sets the catalog skills the mission manages. Keys the agent's
 * other configuration; the new class must be the candidate's.
 */
async function changeMissionAgent(db: Db, input: MissionAgentChangeInput): Promise<MissionAgentChangeResult> {
  const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, input.companyId), eq(agents.id, input.agentId)));
  if (!agent || agent.status === "terminated") return { ok: false, code: "mission_role_agent_unavailable", detail: "The role's agent is gone" };
  if (agent.adapterType !== input.adapterType) {
    return { ok: false, code: "mission_role_adapter_change", detail: `The agent runs on ${agent.adapterType}; a mission does not move it to another harness` };
  }
  const [found] = input.sourceAgentId
    ? await db.select().from(agents).where(and(eq(agents.companyId, input.companyId), eq(agents.id, input.sourceAgentId)))
    : [];
  const source = found && found.status !== "terminated" && found.adapterType === input.adapterType ? found : null;
  const config = await candidateConfig(db, input.companyId, input.model, input.connection, source);
  if (!config.ok) return { ok: false, code: "mission_model_unavailable", detail: config.detail };
  const { env: _oldEnv, ...keptAdapter } = (agent.adapterConfig ?? {}) as Record<string, unknown>;
  const { aiConnection: _oldBinding, platformInference: _oldKey, ...keptRuntime } = (agent.runtimeConfig ?? {}) as Record<string, unknown>;
  let adapterConfig: Record<string, unknown> = { ...keptAdapter, ...config.adapterConfig };
  const runtimeConfig = { ...keptRuntime, ...config.runtimeConfig };
  const predicted = spendingClassOf(input.adapterType, adapterConfig, runtimeConfig);
  if (predicted !== input.expectedSpendingClass) {
    return { ok: false, code: "mission_role_change_class", detail: `The agent would be ${predicted}, but the candidate is ${input.expectedSpendingClass}` };
  }
  // Skills the mission added and the change drops go; the agent's own skills stay.
  const removeKeys = new Set(input.removeSkills.flatMap((id: string) => getCatalogSkill(id)?.key ?? []));
  const sync = readPaperclipSkillSyncPreference(adapterConfig);
  if (removeKeys.size) {
    adapterConfig = writePaperclipSkillSyncPreference(adapterConfig, sync.desiredSkillEntries.filter((entry) => !removeKeys.has(entry.key)));
  }
  adapterConfig = (await withCatalogSkills(db, input.companyId, adapterConfig, input.addSkills)).adapterConfig;
  try {
    await agentService(db).update(agent.id, { adapterConfig, runtimeConfig } as never, {
      expectedConfigurationRevision: agentConfigurationRevision(agent as never),
      recordRevision: { source: "missions" },
    } as never);
  } catch (error) {
    return { ok: false, code: "mission_role_agent_unavailable", detail: error instanceof Error ? error.message : "The agent could not be changed" };
  }
  return { ok: true };
}

async function hireMissionAgent(db: Db, input: MissionHireInput): Promise<MissionHireResult> {
  const [found] = input.sourceAgentId
    ? await db.select().from(agents).where(and(eq(agents.companyId, input.companyId), eq(agents.id, input.sourceAgentId)))
    : [];
  const source = found && found.status !== "terminated" && found.adapterType === input.adapterType ? found : null;
  const config = await candidateConfig(db, input.companyId, input.model, input.connection, source);
  if (!config.ok) return config;
  const base = { adapterType: input.adapterType, lifecycleState: "ready", status: "idle", id: "", adapterConfig: config.adapterConfig, runtimeConfig: config.runtimeConfig };
  const { patch } = guardPatch(base as never, input.settings);
  const predicted = spendingClassOf(input.adapterType, patch.adapterConfig, patch.runtimeConfig);
  if (predicted !== input.expectedSpendingClass) {
    return { ok: false, code: "role_spending_class_changed",
      detail: `The hire would be ${predicted}, but the approved estimate showed ${input.expectedSpendingClass}` };
  }
  let selected: { adapterType: string; adapterConfig: Record<string, unknown> };
  try {
    selected = await resolveNewAgentRunnerForCompany(db, input.companyId, {
      adapterType: input.adapterType, adapterConfig: patch.adapterConfig, runner: "legacy",
      defaultEnvironmentId: source?.defaultEnvironmentId ?? null,
    }) as typeof selected;
  } catch (error) {
    return { ok: false, code: "role_hire_failed", detail: error instanceof Error ? error.message : "The runner cannot run this harness" };
  }
  const [company] = await db.select({ requiresApproval: companies.requireBoardApprovalForNewAgents }).from(companies).where(eq(companies.id, input.companyId));
  const pending = company?.requiresApproval === true;
  const requestedBy = input.requestedByUserId ?? "board";
  try {
    const created = await createAgentLifecycle(db).requestHire(input.companyId, {
      name: input.name,
      role: input.agentRole,
      title: input.title,
      capabilities: input.capabilities,
      adapterType: selected.adapterType,
      adapterConfig: selected.adapterConfig,
      // The hire path resolves the runner again; keep the harness the class check approved.
      runner: "legacy",
      runtimeConfig: patch.runtimeConfig,
      defaultEnvironmentId: source?.defaultEnvironmentId ?? null,
      status: pending ? "pending_approval" : "idle",
      metadata: { missionId: input.missionId, missionRoleKey: input.roleKey },
      permissions: {},
      budgetMonthlyCents: input.settings.roleMonthlyBudgetCents,
      spentMonthlyCents: 0,
      lastHeartbeatAt: null,
    } as never, { createdByUserId: input.requestedByUserId, initialBudgetPolicyUserId: requestedBy } as never) as { id: string; name: string; role: string; title: string | null; adapterType: string; adapterConfig: Record<string, unknown>; runtimeConfig: Record<string, unknown>; metadata: Record<string, unknown> | null; budgetMonthlyCents: number; status: string };
    const bundle = await agentInstructionsService(db).materializeManagedBundle(created as never, { "AGENTS.md": input.instructions }, {
      entryFile: "AGENTS.md", replaceExisting: false,
    } as never) as { adapterConfig: Record<string, unknown> };
    // M5 decision 20: the role's catalog skills, attached as a skill edit would.
    const withSkills = await withCatalogSkills(db, input.companyId, bundle.adapterConfig, input.skills ?? []);
    await agentService(db).update(created.id, { adapterConfig: withSkills.adapterConfig } as never, {
      allowPendingApprovalConfigUpdate: true, recordRevision: { source: "missions" },
    } as never);
    // M4: a pending hire waits for the one team approval staffing asks for once every role is hired.
    return { ok: true, agentId: created.id, approvalId: null, pending };
  } catch (error) {
    return { ok: false, code: "role_hire_failed", detail: error instanceof Error ? error.message : "The hire failed" };
  }
}

/**
 * M5 decisions 19-20: installs each catalog skill into the company (a no-op when
 * it is there) and adds it to the agent's desired skills, as a skill edit does.
 * A skill that cannot be installed is left out and reported.
 */
async function withCatalogSkills(db: Db, companyId: string, adapterConfig: Record<string, unknown>, catalogIds: readonly string[]) {
  const entries = [...readPaperclipSkillSyncPreference(adapterConfig).desiredSkillEntries];
  const unavailable: string[] = [];
  let changed = false;
  for (const catalogId of catalogIds) {
    const catalogSkill = getCatalogSkill(catalogId);
    if (!catalogSkill) { unavailable.push(catalogId); continue; }
    if (entries.some((entry) => entry.key === catalogSkill.key)) continue;
    const installed = await companySkillService(db).installFromCatalog(companyId, { catalogSkillId: catalogId }).catch(() => null);
    if (!installed) { unavailable.push(catalogId); continue; }
    entries.push({ key: installed.skill.key, versionId: null });
    changed = true;
  }
  return { adapterConfig: changed ? writePaperclipSkillSyncPreference(adapterConfig, entries) : adapterConfig, changed, unavailable };
}

/** Lifetime spend of the whole project, and whether its hard stop blocks the Strategist. */
async function projectSpend(db: Db, companyId: string, projectId: string, strategistAgentId: string | null): Promise<PlanningSpend> {
  const observed = await computeObservedSpend(db, { companyId, scopeType: "project", scopeId: projectId, windowKind: "lifetime", metric: "billed_cents" } as never);
  const block = await budgetService(db).getInvocationBlock(companyId, strategistAgentId, { projectId } as never);
  return {
    spentCents: String(observed.totalExact),
    spentWholeCents: Math.ceil(Number(observed.totalExact)),
    includesUnpricedUsage: observed.unpricedEventCount > 0,
    accountingPending: observed.pendingRunCount > 0,
    hardStop: block !== null,
  };
}

/**
 * M4 decision 7: the spend of each mission's task tree, in the order of the
 * roots: the root task, its descendants, and any task whose origin is in the
 * tree, recursively (S16: an agent's sub-task placed at the top level keeps its
 * origin). `union` drops repeats, so a cycle ends. Also counts unpriced cost
 * events and runs still going, which the report and the stop show.
 */
async function treeSpends(db: Db, companyId: string, rootIssueIds: readonly string[]) {
  if (!rootIssueIds.length) return [];
  const roots = sql.join(rootIssueIds.map((id) => sql`${id}::uuid`), sql`, `);
  const rows = await db.execute(sql`
    with recursive tree(root_id, id) as (
      select id, id from issues where company_id = ${companyId} and id in (${roots})
      union
      select tree.root_id, child.id from issues child
        join tree on child.parent_id = tree.id or child.origin_issue_id = tree.id
        where child.company_id = ${companyId}
    )
    select tree.root_id::text as root_id,
      coalesce((select sum(ce.cost_cents) from cost_events ce
        where ce.company_id = ${companyId} and ce.issue_id in (select t.id from tree t where t.root_id = tree.root_id)), 0)::text as spent,
      (select count(*) from cost_events ce
        where ce.company_id = ${companyId} and ce.cost_status = 'unpriced' and ce.billing_type <> 'subscription_included'
          and ce.issue_id in (select t.id from tree t where t.root_id = tree.root_id))::int as unpriced,
      (select count(*) from heartbeat_runs run
        where run.company_id = ${companyId} and run.status in ('queued', 'running')
          and run.issue_id in (select t.id from tree t where t.root_id = tree.root_id))::int as running
    from tree group by tree.root_id
  `);
  const list = (Array.isArray(rows) ? rows : (rows as { rows: unknown[] }).rows) as Array<{ root_id: string; spent: string; unpriced: number; running: number }>;
  const byRoot = new Map(list.map((row) => [row.root_id, row]));
  return rootIssueIds.map((id) => {
    const row = byRoot.get(id);
    return { spentCents: row ? String(Number(row.spent)) : "0", unpricedCount: Number(row?.unpriced ?? 0), runningCount: Number(row?.running ?? 0) };
  });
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

/** M5 decision 13 (S24): request_confirmation interactions a person owes on mission node tasks. */
async function pendingConfirmationRows(db: Db, companyId: string, missionIds: readonly string[]) {
  if (!missionIds.length) return [];
  const rows = await db.select({
    missionId: missionNodes.missionId,
    nodeKey: missionNodes.nodeKey,
    interactionId: issueThreadInteractions.id,
    issueId: issueThreadInteractions.issueId,
    prompt: sql<string | null>`${issueThreadInteractions.payload}->>'prompt'`,
    createdAt: issueThreadInteractions.createdAt,
  }).from(issueThreadInteractions)
    .innerJoin(missionNodes, and(eq(missionNodes.issueId, issueThreadInteractions.issueId), eq(missionNodes.companyId, issueThreadInteractions.companyId)))
    .where(and(
      eq(issueThreadInteractions.companyId, companyId),
      inArray(missionNodes.missionId, [...missionIds]),
      eq(issueThreadInteractions.kind, "request_confirmation"),
      eq(issueThreadInteractions.status, "pending"),
    ))
    .orderBy(issueThreadInteractions.createdAt);
  return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
}
