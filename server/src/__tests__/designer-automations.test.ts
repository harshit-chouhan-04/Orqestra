import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agents, authUsers, companies, companyMemberships, createDb, designerConversations, designerMessages,
  heartbeatRuns, issueComments, issues, routineRuns, routines, routineTriggers,
} from "@paperclipai/db";
import type { AutomationDraft, AutomationDraftInput } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { designerAutomationRoutes } from "../routes/designer-automations.js";
import { checkAutomationDraft } from "../services/designer-automation-drafts.js";
import { designerAutomationService, routineInstructions, type DesignerAutomationDeps } from "../services/designer-automations.js";
import { onRoutineRunSettled, syncRoutineRunStatusForIssue } from "../services/routine-run-status.js";
import { routineService } from "../services/routines.js";

function draftOf(over: Partial<AutomationDraftInput> = {}): AutomationDraft {
  const check = checkAutomationDraft({
    name: "Morning AI news",
    summary: "Five bullets on the day's AI news.",
    trigger: { kind: "schedule", cron: "0 9 * * *", label: "Every day at 9:00" },
    steps: [{ title: "Find the news", instructions: "Search for today's AI news {{not a variable}}.", effort: "small", apps: [] }],
    instructions: "Find the top AI news of the day and write five bullets.",
    ...over,
  }, { timezone: "UTC", minIntervalMinutes: 60, now: new Date() });
  if (!check.ok) throw new Error(check.errors.join(" "));
  return { ...check.draft, estimate: { lowCredits: 1, highCredits: 3, runsPerMonth: check.runsPerMonth, ownKey: false, ownKeyRunCredits: 2, model: "openai/gpt-test" } };
}

describe("routine instructions from a draft", () => {
  it("lists the steps and apps, says how to end, and keeps braces from reading as variables", () => {
    const text = routineInstructions(draftOf({ steps: [{ title: "Post it", instructions: "Post {{today}}.", effort: "small", apps: ["Slack"] }] }));
    expect(text).toContain("1. Post it\n   Post { {today} }.\n   Apps: Slack");
    expect(text).toContain("write one comment on this task that is the result for the person");
    expect(text).not.toContain("{{");
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("automations from chat drafts", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let stopListening: (() => void) | null = null;
  const connected = new Set<string>();
  let runnerAvailable = true;

  function deps(): DesignerAutomationDeps {
    return {
      routines: routineService(db, {
        heartbeat: {
          // A queued run for the task, as the heartbeat would make.
          wakeup: async (agentId, opts) => {
            const issueId = typeof opts.payload?.issueId === "string" ? opts.payload.issueId
              : typeof opts.contextSnapshot?.issueId === "string" ? opts.contextSnapshot.issueId : null;
            if (!issueId) return null;
            const [issue] = await db.select({ companyId: issues.companyId, responsibleUserId: issues.responsibleUserId }).from(issues).where(eq(issues.id, issueId));
            const id = randomUUID();
            await db.insert(heartbeatRuns).values({
              id, companyId: issue!.companyId, agentId, invocationSource: opts.source ?? "assignment", status: "queued",
              responsibleUserId: issue!.responsibleUserId, contextSnapshot: { ...(opts.contextSnapshot ?? {}), issueId },
            });
            await db.update(issues).set({ executionRunId: id, executionLockedAt: new Date() }).where(eq(issues.id, issueId));
            return { id };
          },
        },
      }),
      ensureRunner: async (companyId) => {
        if (!runnerAvailable) return { unavailable: "Automations need credits or the workspace's own OpenRouter key." };
        const [agent] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.name, "Automations")));
        return { agentId: agent!.id };
      },
      appConnected: async ({ slug }) => connected.has(slug),
      sleep: async () => {},
    };
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-designer-automations-");
    db = createDb(tempDb.connectionString);
    const service = designerAutomationService(db, deps());
    stopListening = onRoutineRunSettled((event) => service.handleRunSettled(event));
  }, 60_000);

  afterAll(async () => {
    stopListening?.();
    await tempDb?.cleanup();
  });

  async function workspace() {
    const userId = `user-${randomUUID()}`;
    await db.insert(authUsers).values({ id: userId, name: "Ada", email: `${userId}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    const prefix = `A${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const [company] = await db.insert(companies).values({ name: "Automations test", issuePrefix: prefix, teamCreatorUserId: userId, requireBoardApprovalForNewAgents: false }).returning({ id: companies.id });
    const companyId = company!.id;
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "owner" });
    const [agent] = await db.insert(agents).values({
      companyId, name: "Automations", role: "general", status: "idle", adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    }).returning({ id: agents.id });
    const [conversation] = await db.insert(designerConversations).values({ companyId, userId, title: "News" }).returning({ id: designerConversations.id });
    return { companyId, userId, agentId: agent!.id, conversationId: conversation!.id, actor: actorFor(companyId, userId, "owner") };
  }

  function actorFor(companyId: string, userId: string, role: string): Express.Request["actor"] {
    return {
      type: "board", userId, source: "session", isInstanceAdmin: false,
      companyIds: [companyId], memberships: [{ companyId, membershipRole: role as "owner", status: "active" }],
    };
  }

  async function member(companyId: string, role: "member" | "admin") {
    const userId = `user-${randomUUID()}`;
    await db.insert(authUsers).values({ id: userId, name: "Bo", email: `${userId}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: role });
    return actorFor(companyId, userId, role);
  }

  async function postDraft(companyId: string, conversationId: string, draft = draftOf(), at = new Date()) {
    const [row] = await db.insert(designerMessages).values({
      companyId, conversationId, role: "assistant", kind: "draft", status: "complete", content: "draft",
      payload: draft as unknown as Record<string, unknown>, createdAt: at, completedAt: at,
    }).returning({ id: designerMessages.id });
    return row!.id;
  }

  function appAs(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", designerAutomationRoutes(db, deps()));
    app.use(errorHandler);
    return app;
  }

  async function waitForResult(conversationId: string, count = 1) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const rows = await db.select().from(designerMessages)
        .where(and(eq(designerMessages.conversationId, conversationId), eq(designerMessages.kind, "run_result")));
      if (rows.length >= count) return rows;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("no run result");
  }

  async function lastRunIssue(routineId: string) {
    const [run] = await db.select().from(routineRuns).where(eq(routineRuns.routineId, routineId));
    expect(run?.linkedIssueId).toBeTruthy();
    return { runId: run!.id, issueId: run!.linkedIssueId! };
  }

  it("tries a draft once, posts the result in the chat, then approves it", async () => {
    const { companyId, agentId, conversationId, actor } = await workspace();
    const messageId = await postDraft(companyId, conversationId);
    const app = appAs(actor);

    const tried = await request(app).post(`/api/companies/${companyId}/chat/conversations/${conversationId}/drafts/${messageId}/try`);
    expect(tried.status).toBe(200);
    expect(tried.body).toMatchObject({ state: "tried", canManage: true, name: "Morning AI news", missingApps: [], nextRunAt: null, approvedAt: null });
    const [routine] = await db.select().from(routines).where(eq(routines.id, tried.body.routineId));
    expect(routine).toMatchObject({ status: "paused", assigneeAgentId: agentId, originKind: "designer_draft", originId: messageId, concurrencyPolicy: "skip_if_active" });
    expect(await db.select({ cron: routineTriggers.cronExpression, timezone: routineTriggers.timezone }).from(routineTriggers).where(eq(routineTriggers.routineId, routine!.id)))
      .toEqual([{ cron: "0 9 * * *", timezone: "UTC" }]);

    // The runner finishes: it comments with the result and marks the task done.
    const { runId, issueId } = await lastRunIssue(routine!.id);
    await db.insert(issueComments).values({ companyId, issueId, authorAgentId: agentId, authorType: "agent", body: "1. Big model news.\n2. More news." });
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));
    await syncRoutineRunStatusForIssue(db, issueId);
    const [result] = await waitForResult(conversationId);
    expect(result).toMatchObject({ role: "assistant", status: "complete", content: "1. Big model news.\n2. More news." });
    expect(result!.payload).toMatchObject({ automationId: tried.body.id, routineRunId: runId, outcome: "completed" });

    // Trying again reuses the same routine; approving makes it active with its next run.
    const again = await request(app).post(`/api/companies/${companyId}/chat/conversations/${conversationId}/drafts/${messageId}/approve`);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: tried.body.id, state: "active", lastRun: { status: "completed" } });
    expect(again.body.nextRunAt).toEqual(expect.any(String));
    expect(again.body.approvedAt).toEqual(expect.any(String));
    expect((await db.select({ status: routines.status }).from(routines).where(eq(routines.id, routine!.id)))[0]!.status).toBe("active");

    const actions = (await db.select({ action: activityLog.action }).from(activityLog).where(eq(activityLog.companyId, companyId))).map((row) => row.action);
    expect(actions).toEqual(expect.arrayContaining(["automation.tried", "automation.approved"]));

    const detail = await request(app).get(`/api/companies/${companyId}/automations/${tried.body.id}`);
    expect(detail.body.runs).toHaveLength(1);
  });

  it("refuses a draft with apps that are not connected, a replaced draft, and no runner", async () => {
    const { companyId, conversationId, actor } = await workspace();
    const app = appAs(actor);
    const withApps = await postDraft(companyId, conversationId, draftOf({
      steps: [{ title: "Post it", instructions: "Post to Slack.", effort: "small", apps: ["Slack", "Gmailish"] }],
    }), new Date(Date.now() - 60_000));
    const path = (id: string, mode = "approve") => `/api/companies/${companyId}/chat/conversations/${conversationId}/drafts/${id}/${mode}`;

    const blocked = await request(app).post(path(withApps));
    expect(blocked.status).toBe(409);
    expect(blocked.body.details).toMatchObject({ code: "apps_not_connected", missingApps: [{ name: "Slack", slug: "slack" }, { name: "Gmailish", slug: null }] });
    connected.add("slack");
    const stillBlocked = await request(app).post(path(withApps));
    expect(stillBlocked.body.details.missingApps).toEqual([{ name: "Gmailish", slug: null }]);
    connected.delete("slack");

    const newer = await postDraft(companyId, conversationId);
    expect((await request(app).post(path(withApps, "try"))).body.details).toMatchObject({ code: "draft_replaced" });

    runnerAvailable = false;
    const unavailable = await request(app).post(path(newer));
    runnerAvailable = true;
    expect(unavailable.status).toBe(409);
    expect(unavailable.body.details).toMatchObject({ code: "automations_unavailable" });
    expect(await db.select().from(routines).where(eq(routines.companyId, companyId))).toEqual([]);

    // Another person cannot use someone else's draft.
    const other = await member(companyId, "admin");
    expect((await request(appAs(other)).post(path(newer))).status).toBe(404);
  });

  it("pauses an automation whose run was stopped for credits, and says so once", async () => {
    const { companyId, agentId, conversationId, actor } = await workspace();
    const messageId = await postDraft(companyId, conversationId);
    const app = appAs(actor);
    const approved = await request(app).post(`/api/companies/${companyId}/chat/conversations/${conversationId}/drafts/${messageId}/approve`);
    const run = await request(app).post(`/api/companies/${companyId}/automations/${approved.body.id}/run`);
    expect(run.status).toBe(200);

    const { runId, issueId } = await lastRunIssue(approved.body.routineId);
    await db.insert(heartbeatRuns).values({
      companyId, agentId, invocationSource: "assignment", status: "cancelled", errorCode: "credits_exhausted", contextSnapshot: { issueId },
    });
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, issueId));
    await syncRoutineRunStatusForIssue(db, issueId);
    const [result] = await waitForResult(conversationId);
    expect(result!.content).toMatch(/ran out of credits/);
    expect(result!.payload).toMatchObject({ routineRunId: runId, outcome: "credits_exhausted" });

    const list = await request(app).get(`/api/companies/${companyId}/automations`);
    expect(list.body).toEqual([expect.objectContaining({ id: approved.body.id, state: "paused", pausedReason: "credits_exhausted", nextRunAt: null })]);

    // Hearing the same run again posts nothing new.
    await designerAutomationService(db, deps()).handleRunSettled({
      companyId, routineId: approved.body.routineId, runId, status: "failed", failureReason: null, linkedIssueId: issueId,
    });
    expect(await waitForResult(conversationId)).toHaveLength(1);

    const resumed = await request(app).post(`/api/companies/${companyId}/automations/${approved.body.id}/resume`);
    expect(resumed.body).toMatchObject({ state: "active", pausedReason: null });
  });

  it("lets the owner or a team admin change an automation, and not other members", async () => {
    const { companyId, conversationId, actor } = await workspace();
    const messageId = await postDraft(companyId, conversationId, draftOf({ trigger: { kind: "manual" } }));
    const approved = await request(appAs(actor)).post(`/api/companies/${companyId}/chat/conversations/${conversationId}/drafts/${messageId}/approve`);
    expect(approved.body).toMatchObject({ state: "active", nextRunAt: null });
    const id = approved.body.id as string;

    const memberApp = appAs(await member(companyId, "member"));
    expect((await request(memberApp).get(`/api/companies/${companyId}/automations`)).body).toEqual([expect.objectContaining({ id, canManage: false })]);
    expect((await request(memberApp).post(`/api/companies/${companyId}/automations/${id}/pause`)).status).toBe(403);

    const adminApp = appAs(await member(companyId, "admin"));
    expect((await request(adminApp).post(`/api/companies/${companyId}/automations/${id}/pause`)).body).toMatchObject({ state: "paused" });
    expect((await request(appAs(actor)).post(`/api/companies/${companyId}/automations/${id}/resume`)).body).toMatchObject({ state: "active" });

    const deleted = await request(appAs(actor)).delete(`/api/companies/${companyId}/automations/${id}`);
    expect(deleted.body).toMatchObject({ state: "archived" });
    expect((await db.select({ status: routines.status }).from(routines).where(eq(routines.id, approved.body.routineId)))[0]!.status).toBe("archived");
    expect((await request(appAs(actor)).get(`/api/companies/${companyId}/automations`)).body).toEqual([]);

    const otherWorkspace = await workspace();
    expect((await request(appAs(otherWorkspace.actor)).post(`/api/companies/${companyId}/automations/${id}/run`)).status).toBe(403);
  });
});
