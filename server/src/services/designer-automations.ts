import { and, desc, eq, inArray, isNotNull, isNull, min, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  companyMemberships,
  designerAutomations,
  designerConversations,
  designerMessages,
  heartbeatRuns,
  issueComments,
  routineRuns,
  routines,
  routineTriggers,
} from "@paperclipai/db";
import {
  resolveAutomationsSettings,
  type AutomationDraft,
  type AutomationDraftApp,
  type AutomationRunOutcome,
  type DesignerAutomationDetail,
  type DesignerAutomationRunView,
  type DesignerAutomationState,
  type DesignerAutomationView,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound } from "../errors.js";
import { builtInAgentService } from "./built-in-agents.js";
import { connectionIntentService } from "./connection-intents.js";
import { instanceSettingsService } from "./instance-settings.js";
import type { RoutineRunSettled } from "./routine-run-status.js";
import { routineService } from "./routines.js";

/**
 * Automations made from chat drafts (doc/plans/2026-12-11-orqestra-saas-automations.md).
 * A draft becomes a routine assigned to the workspace's built-in Automations
 * agent. Try once makes it paused and runs it; Approve makes it active. When a
 * run ends, its result goes back to the chat as a `run_result` message, and a
 * run stopped for credits pauses the automation.
 */

export const DESIGNER_DRAFT_ORIGIN = "designer_draft";
export const AUTOMATION_RESULT_MAX = 8000;
const RUNNER_KEY = "automations";
const COMMIT_WAIT_TRIES = 20;
const COMMIT_WAIT_MS = 250;

type RoutineSvc = ReturnType<typeof routineService>;
type AutomationRow = typeof designerAutomations.$inferSelect;

export type RunnerResolution = { agentId: string } | { unavailable: string };

export interface DesignerAutomationDeps {
  routines?: RoutineSvc;
  /** The workspace's Automations agent, provisioned on first use. */
  ensureRunner?: (companyId: string, userId: string) => Promise<RunnerResolution>;
  /** Whether the workspace has a usable connection for this app, for this agent and person. */
  appConnected?: (input: { companyId: string; agentId: string; userId: string; slug: string }) => Promise<boolean>;
  /** How long to wait before reading a settled run again; tests make it short. */
  sleep?: (ms: number) => Promise<void>;
}

/** The routine's task text: what to do, the steps, and how to end. */
export function routineInstructions(draft: AutomationDraft): string {
  const steps = draft.steps.map((step, index) => {
    const apps = step.apps.length ? `\n   Apps: ${step.apps.map((app) => app.name).join(", ")}` : "";
    return `${index + 1}. ${step.title}\n   ${step.instructions}${apps}`;
  });
  const text = [
    draft.instructions,
    "",
    "Steps:",
    ...steps,
    "",
    "Use only the apps named above. When you are done, write one comment on this task that is the result for the person: short, plain and complete. Then mark the task done.",
  ].join("\n");
  // Routines read {{name}} as a variable; a draft has none.
  return text.replace(/\{\{/g, "{ {").replace(/\}\}/g, "} }");
}

export function designerAutomationService(db: Db, deps: DesignerAutomationDeps = {}) {
  const routinesSvc = () => deps.routines ?? routineService(db);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  async function ensureRunner(companyId: string, userId: string): Promise<RunnerResolution> {
    if (deps.ensureRunner) return deps.ensureRunner(companyId, userId);
    const automations = resolveAutomationsSettings((await instanceSettingsService(db).getGeneral()).automations);
    if (automations.enabled === false) return { unavailable: "Automations are turned off." };
    const state = await builtInAgentService(db).ensure(companyId, RUNNER_KEY, { platformModel: automations.model }, { createdByUserId: userId });
    if (!state.agentId || !state.agent) return { unavailable: "The Automations agent could not be set up." };
    const metadata = (state.agent.metadata ?? {}) as Record<string, unknown>;
    if (metadata.paperclipBuiltInSetupRequired === true) {
      return { unavailable: "Automations need credits or the workspace's own OpenRouter key." };
    }
    return { agentId: state.agentId };
  }

  async function appConnected(input: { companyId: string; agentId: string; userId: string; slug: string }) {
    if (deps.appConnected) return deps.appConnected(input);
    try {
      const connection = await connectionIntentService(db).usableConnectionForAgent({
        companyId: input.companyId, agentId: input.agentId, responsibleUserId: input.userId, serviceSlug: input.slug,
      });
      return connection !== null;
    } catch {
      return false;
    }
  }

  /** Apps the draft needs that are not connected; an app Orqestra does not have is always missing. */
  async function missingApps(companyId: string, agentId: string | null, userId: string, draft: AutomationDraft): Promise<AutomationDraftApp[]> {
    const seen = new Map<string, AutomationDraftApp>();
    for (const app of draft.steps.flatMap((step) => step.apps)) seen.set(app.slug ?? `name:${app.name.toLowerCase()}`, app);
    const missing: AutomationDraftApp[] = [];
    for (const app of seen.values()) {
      if (!app.slug || !agentId || !(await appConnected({ companyId, agentId, userId, slug: app.slug }))) missing.push(app);
    }
    return missing;
  }

  async function isTeamAdmin(companyId: string, userId: string) {
    const [membership] = await db
      .select({ role: companyMemberships.membershipRole })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
        eq(companyMemberships.status, "active"),
      ));
    return membership?.role === "owner" || membership?.role === "admin";
  }

  function runView(row: typeof routineRuns.$inferSelect): DesignerAutomationRunView {
    return {
      id: row.id,
      status: row.status,
      triggeredAt: row.triggeredAt.toISOString(),
      completedAt: row.completedAt?.toISOString() ?? null,
      failureReason: row.failureReason ?? null,
    };
  }

  async function views(rows: AutomationRow[], userId: string): Promise<DesignerAutomationView[]> {
    if (rows.length === 0) return [];
    const companyId = rows[0]!.companyId;
    const routineIds = rows.map((row) => row.routineId);
    const [routineRows, nextRuns, lastRuns, admin] = await Promise.all([
      db.select({ id: routines.id, title: routines.title, status: routines.status, assigneeAgentId: routines.assigneeAgentId })
        .from(routines).where(inArray(routines.id, routineIds)),
      db.select({ routineId: routineTriggers.routineId, nextRunAt: min(routineTriggers.nextRunAt) })
        .from(routineTriggers)
        .where(and(inArray(routineTriggers.routineId, routineIds), eq(routineTriggers.enabled, true), isNotNull(routineTriggers.nextRunAt)))
        .groupBy(routineTriggers.routineId),
      db.selectDistinctOn([routineRuns.routineId]).from(routineRuns)
        .where(inArray(routineRuns.routineId, routineIds))
        .orderBy(routineRuns.routineId, desc(routineRuns.createdAt)),
      isTeamAdmin(companyId, userId),
    ]);
    const routineById = new Map(routineRows.map((row) => [row.id, row]));
    const nextById = new Map(nextRuns.map((row) => [row.routineId, row.nextRunAt]));
    const lastById = new Map(lastRuns.map((row) => [row.routineId, row]));
    return Promise.all(rows.map(async (row) => {
      const routine = routineById.get(row.routineId);
      const draft = row.spec as unknown as AutomationDraft;
      let state: DesignerAutomationState = "active";
      if (row.deletedAt || routine?.status === "archived") state = "archived";
      else if (!row.approvedAt) state = "tried";
      else if (routine?.status === "paused") state = "paused";
      const last = lastById.get(row.routineId);
      const next = state === "active" ? nextById.get(row.routineId) : null;
      return {
        id: row.id,
        routineId: row.routineId,
        conversationId: row.conversationId,
        draftMessageId: row.draftMessageId,
        ownerUserId: row.ownerUserId,
        canManage: row.ownerUserId === userId || admin,
        name: routine?.title ?? draft.name,
        state,
        pausedReason: row.pausedReason,
        draft,
        missingApps: state === "archived" ? [] : await missingApps(row.companyId, routine?.assigneeAgentId ?? null, row.ownerUserId, draft),
        nextRunAt: next ? new Date(next as unknown as string).toISOString() : null,
        lastRun: last ? runView(last) : null,
        approvedAt: row.approvedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
      };
    }));
  }

  async function view(row: AutomationRow, userId: string) {
    return (await views([row], userId))[0]!;
  }

  async function loadAutomation(companyId: string, automationId: string) {
    const [row] = await db.select().from(designerAutomations)
      .where(and(eq(designerAutomations.id, automationId), eq(designerAutomations.companyId, companyId), isNull(designerAutomations.deletedAt)));
    if (!row) throw notFound("Automation not found");
    return row;
  }

  async function manageable(companyId: string, userId: string, automationId: string) {
    const row = await loadAutomation(companyId, automationId);
    if (row.ownerUserId !== userId && !(await isTeamAdmin(companyId, userId))) {
      throw forbidden("Only the person who set it up, or a team owner or admin, can change this automation");
    }
    return row;
  }

  async function assertReady(companyId: string, agentId: string | null, userId: string, draft: AutomationDraft) {
    const missing = await missingApps(companyId, agentId, userId, draft);
    if (missing.length) {
      throw conflict(`Connect ${missing.map((app) => app.name).join(", ")} first`, { code: "apps_not_connected", missingApps: missing });
    }
  }

  async function runOnce(row: AutomationRow, userId: string) {
    const run = await routinesSvc().runRoutine(row.routineId, { source: "manual" }, { userId });
    return run;
  }

  return {
    /** Try once (`try`) or Approve (`approve`) a draft from the person's own conversation. */
    async fromDraft(companyId: string, userId: string, conversationId: string, messageId: string, mode: "try" | "approve") {
      const [message] = await db
        .select({ id: designerMessages.id, kind: designerMessages.kind, payload: designerMessages.payload })
        .from(designerMessages)
        .innerJoin(designerConversations, eq(designerConversations.id, designerMessages.conversationId))
        .where(and(
          eq(designerMessages.id, messageId),
          eq(designerMessages.conversationId, conversationId),
          eq(designerMessages.companyId, companyId),
          eq(designerConversations.userId, userId),
          isNull(designerConversations.deletedAt),
        ));
      if (!message || message.kind !== "draft" || !message.payload) throw notFound("Draft not found");
      const draft = message.payload as unknown as AutomationDraft;

      let [row] = await db.select().from(designerAutomations)
        .where(and(eq(designerAutomations.draftMessageId, messageId), isNull(designerAutomations.deletedAt)));
      if (!row) {
        const [newest] = await db.select({ id: designerMessages.id }).from(designerMessages)
          .where(and(eq(designerMessages.conversationId, conversationId), eq(designerMessages.kind, "draft")))
          .orderBy(desc(designerMessages.createdAt)).limit(1);
        if (newest?.id !== messageId) throw conflict("A newer draft replaced this one", { code: "draft_replaced" });
        const runner = await ensureRunner(companyId, userId);
        if ("unavailable" in runner) throw conflict(runner.unavailable, { code: "automations_unavailable" });
        await assertReady(companyId, runner.agentId, userId, draft);
        const routine = await routinesSvc().create(companyId, {
          title: draft.name,
          description: routineInstructions(draft),
          assigneeAgentId: runner.agentId,
          priority: "medium",
          status: mode === "approve" ? "active" : "paused",
          concurrencyPolicy: "skip_if_active",
          catchUpPolicy: "skip_missed",
          variables: [],
        }, { userId }, { origin: { kind: DESIGNER_DRAFT_ORIGIN, id: messageId } });
        if (draft.trigger.kind === "schedule") {
          await routinesSvc().createTrigger(routine.id, {
            kind: "schedule", cronExpression: draft.trigger.cron, timezone: draft.trigger.timezone, label: draft.trigger.label,
          } as Parameters<RoutineSvc["createTrigger"]>[1], { userId });
        }
        const now = new Date();
        [row] = await db.insert(designerAutomations).values({
          companyId, conversationId, draftMessageId: messageId, routineId: routine.id, ownerUserId: userId,
          spec: draft as unknown as Record<string, unknown>, approvedAt: mode === "approve" ? now : null,
        }).returning();
      } else {
        const [routine] = await db.select({ assigneeAgentId: routines.assigneeAgentId }).from(routines).where(eq(routines.id, row.routineId));
        await assertReady(companyId, routine?.assigneeAgentId ?? null, userId, draft);
        if (mode === "approve" && !row.approvedAt) {
          await routinesSvc().update(row.routineId, { status: "active" }, { userId });
          [row] = await db.update(designerAutomations).set({ approvedAt: new Date(), pausedReason: null, updatedAt: new Date() })
            .where(eq(designerAutomations.id, row.id)).returning();
        }
      }
      if (mode === "try") await runOnce(row!, userId);
      return view(row!, userId);
    },

    async list(companyId: string, userId: string) {
      const rows = await db.select().from(designerAutomations)
        .where(and(eq(designerAutomations.companyId, companyId), isNull(designerAutomations.deletedAt)))
        .orderBy(desc(designerAutomations.createdAt));
      return views(rows, userId);
    },

    async detail(companyId: string, userId: string, automationId: string): Promise<DesignerAutomationDetail> {
      const row = await loadAutomation(companyId, automationId);
      const runs = await db.select().from(routineRuns).where(eq(routineRuns.routineId, row.routineId))
        .orderBy(desc(routineRuns.createdAt)).limit(20);
      return { ...(await view(row, userId)), runs: runs.map(runView) };
    },

    async act(companyId: string, userId: string, automationId: string, action: "run" | "pause" | "resume" | "archive") {
      let row = await manageable(companyId, userId, automationId);
      const draft = row.spec as unknown as AutomationDraft;
      const [routine] = await db.select({ assigneeAgentId: routines.assigneeAgentId }).from(routines).where(eq(routines.id, row.routineId));
      if (action === "run") {
        await assertReady(companyId, routine?.assigneeAgentId ?? null, row.ownerUserId, draft);
        await runOnce(row, userId);
      } else if (action === "pause") {
        await routinesSvc().update(row.routineId, { status: "paused" }, { userId });
      } else if (action === "resume") {
        if (!row.approvedAt) throw conflict("Approve this automation first", { code: "not_approved" });
        await assertReady(companyId, routine?.assigneeAgentId ?? null, row.ownerUserId, draft);
        await routinesSvc().update(row.routineId, { status: "active" }, { userId });
        [row] = await db.update(designerAutomations).set({ pausedReason: null, updatedAt: new Date() })
          .where(eq(designerAutomations.id, row.id)).returning();
      } else {
        await routinesSvc().update(row.routineId, { status: "archived" }, { userId });
        [row] = await db.update(designerAutomations).set({ deletedAt: new Date(), updatedAt: new Date() })
          .where(eq(designerAutomations.id, row.id)).returning();
      }
      return view(row!, userId);
    },

    /**
     * Reports a finished run in the automation's conversation. Listens to
     * `onRoutineRunSettled`; acts only on routines made from chat drafts.
     */
    async handleRunSettled(event: RoutineRunSettled) {
      const [automation] = await db.select().from(designerAutomations)
        .where(and(eq(designerAutomations.routineId, event.routineId), eq(designerAutomations.companyId, event.companyId)));
      if (!automation) return;
      // The run may have settled inside a transaction that has not committed yet.
      let committed = false;
      for (let attempt = 0; attempt < COMMIT_WAIT_TRIES; attempt += 1) {
        const [run] = await db.select({ status: routineRuns.status }).from(routineRuns).where(eq(routineRuns.id, event.runId));
        if (run?.status === event.status) { committed = true; break; }
        await sleep(COMMIT_WAIT_MS);
      }
      if (!committed) return;

      const creditsStopped = event.status === "failed" && event.linkedIssueId !== null && (await db
        .select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.companyId, event.companyId),
          eq(heartbeatRuns.errorCode, "credits_exhausted"),
          sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${event.linkedIssueId}`,
        )).limit(1)).length > 0;
      const outcome: AutomationRunOutcome = creditsStopped ? "credits_exhausted" : event.status;

      const [already] = await db.select({ id: designerMessages.id }).from(designerMessages)
        .where(and(
          eq(designerMessages.companyId, event.companyId),
          eq(designerMessages.kind, "run_result"),
          sql`${designerMessages.payload}->>'routineRunId' = ${event.runId}`,
          sql`${designerMessages.payload}->>'outcome' = ${outcome}`,
        )).limit(1);
      if (already) return;

      let content: string;
      if (creditsStopped) {
        await routinesSvc().update(automation.routineId, { status: "paused" }, { userId: automation.ownerUserId });
        await db.update(designerAutomations).set({ pausedReason: "credits_exhausted", updatedAt: new Date() })
          .where(eq(designerAutomations.id, automation.id));
        content = "This automation is paused: the workspace ran out of credits. Add credits, then resume it on the Automations page.";
      } else {
        const [comment] = event.linkedIssueId ? await db.select({ body: issueComments.body }).from(issueComments)
          .where(and(eq(issueComments.issueId, event.linkedIssueId), isNotNull(issueComments.authorAgentId), isNull(issueComments.deletedAt)))
          .orderBy(desc(issueComments.createdAt)).limit(1) : [];
        const body = comment?.body?.trim() ?? "";
        content = event.status === "completed"
          ? body || "The run finished without a result."
          : [`The run did not finish${event.failureReason ? ` (${event.failureReason})` : ""}.`, body].filter(Boolean).join("\n\n");
      }
      if (content.length > AUTOMATION_RESULT_MAX) content = `${content.slice(0, AUTOMATION_RESULT_MAX - 1)}…`;

      if (!automation.conversationId) return;
      const [conversation] = await db.select({ id: designerConversations.id }).from(designerConversations)
        .where(and(eq(designerConversations.id, automation.conversationId), isNull(designerConversations.deletedAt)));
      if (!conversation) return;
      const now = new Date();
      await db.insert(designerMessages).values({
        companyId: event.companyId, conversationId: conversation.id, role: "assistant", kind: "run_result", status: "complete",
        content, payload: { automationId: automation.id, routineRunId: event.runId, outcome, issueId: event.linkedIssueId },
        createdAt: now, completedAt: now,
      });
      await db.update(designerConversations).set({ lastMessageAt: now, updatedAt: now }).where(eq(designerConversations.id, conversation.id));
    },
  };
}
