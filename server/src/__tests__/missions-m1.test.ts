import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, budgetPolicies, companies, companyMissionSettings, createDb, goals, heartbeatRuns, issues, missionDrafts, missionProposals, missionRunChecks, missions, projects, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { budgetServiceInTransaction } from "../services/budgets.js";
import { reserveRunBudget } from "../services/budget-reservations.js";
import { publishAccountingActivities } from "../services/accounting-transaction.js";
import { documentService } from "../services/documents.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { issueService } from "../services/issues.js";
import { DELIVERY_QUEUES, subscribeDeliveryWork } from "../services/delivery-work-notifications.js";
import type { ActivityPublication } from "../types/activity-publication.js";
import { deleteCompany } from "../services/company-deletion.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createMissions, MissionError } from "../modules/missions/index.js";

// Wakeups would start a real agent run; the lifecycle tests assert the wake request only.
const wakeups = vi.hoisted(() => ({ calls: [] as Array<{ issueId: string; agentId: string | null }> }));
vi.mock("../services/issue-assignment-wakeup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/issue-assignment-wakeup.js")>()),
  queueIssueAssignmentWakeup: vi.fn(async (input: { issue: { id: string; assigneeAgentId: string | null } }) => {
    wakeups.calls.push({ issueId: input.issue.id, agentId: input.issue.assigneeAgentId });
    return null;
  }),
}));

const support = await getEmbeddedPostgresTestSupport();

/**
 * Orqestra Missions M1. Phase 0 pins the platform facts the mission module
 * depends on (budget policy creation inside a caller's transaction, project
 * reservations for step runs, server-authored plan confirmations). Later
 * phases add the mission lifecycle to this same file.
 */
(support.supported ? describe : describe.skip)("missions m1", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("missions-m1-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterEach(async () => {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL client_min_messages = warning`);
      await tx.execute(sql`TRUNCATE companies CASCADE`);
    });
  });
  afterAll(async () => { await database?.cleanup(); });

  async function seedCompany() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Missions", issuePrefix: `M${companyId.slice(0, 4).toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Strategist", role: "pm", status: "idle", adapterType: "process" });
    return { companyId, agentId };
  }

  describe("phase 0: platform facts", () => {
    // S4 (V3): a lifetime project hard stop with a per-run reservation can be
    // created in the same transaction that creates the project, and admission
    // then refuses a step run once reservations would exceed the cap.
    it("creates a project planning cap inside the caller's transaction and enforces its reservation", async () => {
      const { companyId, agentId } = await seedCompany();
      const projectId = randomUUID();
      const publications: ActivityPublication[] = [];
      await db.transaction(async (transaction) => {
        const tx = transaction as unknown as Db;
        await tx.insert(projects).values({ id: projectId, companyId, name: "Mission project", status: "in_progress" });
        await budgetServiceInTransaction(tx, publications).upsertPolicy(companyId, {
          scopeType: "project", scopeId: projectId, amount: 300, reservationCents: "150",
        }, null);
      });
      publishAccountingActivities(companyId, publications);

      const [policy] = await db.select().from(budgetPolicies).where(and(
        eq(budgetPolicies.companyId, companyId), eq(budgetPolicies.scopeId, projectId)));
      expect(policy).toMatchObject({ scopeType: "project", windowKind: "lifetime", amount: 300,
        hardStopEnabled: true, unpricedUsagePolicy: "block", isActive: true });
      expect(Number(policy!.reservationCents)).toBe(150);

      const queuedRun = async () => {
        const id = randomUUID();
        await db.insert(heartbeatRuns).values({ id, companyId, agentId, invocationSource: "on_demand", status: "queued" });
        return id;
      };
      await expect(reserveRunBudget(db, companyId, await queuedRun(), projectId)).resolves.toMatchObject({ reused: false });
      await expect(reserveRunBudget(db, companyId, await queuedRun(), projectId)).resolves.toMatchObject({ reused: false });
      await expect(reserveRunBudget(db, companyId, await queuedRun(), projectId))
        .rejects.toThrow("Available budget is reserved by unfinished runs");
    });

    // S5 (V6, V7): a server-authored (systemId) plan confirmation on the root
    // issue is accepted by a person, satisfies the accepted-plan lookup that M2
    // decomposition uses, and its resolution wakes the company recovery queues
    // the mission reconciler will join.
    it("accepts a server-authored plan confirmation that decomposition recognizes", async () => {
      const { companyId } = await seedCompany();
      const issueId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId, title: "Mission root", status: "todo",
        scope: "agent", originKind: "manual", createdByUserId: "local-board" });
      const plan = await documentService(db).upsertIssueDocument({
        issueId, key: "plan", title: "Plan", format: "markdown", body: "# Plan\n\nOne step.", createdByUserId: null,
      });
      const revisionId = plan.document.latestRevisionId!;
      const interactions = issueThreadInteractionService(db);
      const issue = { id: issueId, companyId, projectId: null, goalId: null, status: "todo" };
      const input = {
        kind: "request_confirmation" as const,
        idempotencyKey: `mission:test:approve:${revisionId}`,
        title: "Approve mission plan",
        resolverPolicy: "human_only" as const,
        continuationPolicy: "none" as const,
        payload: {
          version: 1 as const,
          prompt: "Approve this mission plan?",
          rejectRequiresReason: true,
          target: { type: "issue_document" as const, issueId, documentId: plan.document.id, key: "plan",
            revisionId, revisionNumber: 1 },
        },
      };
      const created = await interactions.create(issue, input as never, { systemId: "missions" });
      const replay = await interactions.create(issue, input as never, { systemId: "missions" });
      expect(replay.id).toBe(created.id);

      const notified = vi.fn();
      const unsubscribe = subscribeDeliveryWork(db, DELIVERY_QUEUES.taskWatchdogs, notified);
      try {
        await interactions.acceptInteraction(issue, created.id, {}, { userId: "local-board" });
        expect(notified).toHaveBeenCalled();
      } finally {
        unsubscribe();
      }

      const result = await issueService(db).decomposeAcceptedPlan(issueId, {
        acceptedPlanRevisionId: revisionId,
        children: [{ title: "First step", status: "todo", workMode: "standard", priority: "medium" }],
        actorUserId: "local-board",
      } as never);
      expect(result.childIssueIds).toHaveLength(1);
    });
  });

  describe("lifecycle", () => {
    const BRIEF = {
      version: 1,
      objective: "Build a landing page for the spring launch",
      outcomeSummary: "A deployed landing page with a signup form",
      workType: "software",
      secondaryWorkTypes: [],
      complexityTier: "M",
      complexityRationale: "Two deliverables, one integration",
      deliverables: [{ key: "site", title: "Site", kind: "deployed_app", description: "The page", required: true }],
      requirements: [],
      constraints: [],
      acceptanceCriteria: [{ key: "works", text: "Signup stores an email", deliverableKeys: ["site"], verification: "independent_review", method: "Submit the form" }],
      assumptions: [],
      ambiguities: [],
      outOfScope: [],
    };
    const createBody = (key = "mission-key-0001") => ({
      prompt: "Build a landing page for the spring launch with a signup form",
      idempotencyKey: key,
      project: { mode: "create" as const },
    });

    async function seedBoardCompany() {
      const companyId = randomUUID();
      await db.insert(companies).values({ id: companyId, name: "Missions", issuePrefix: `M${companyId.slice(0, 4).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false });
      return companyId;
    }

    /** Starts the brief step: the first pass waits for the new Strategist, which the lifecycle driver then makes ready. */
    async function startBriefStep(missionsModule: ReturnType<typeof createMissions>, companyId: string, missionId: string) {
      await missionsModule.reconcile(missionId);
      const waiting = await missionsModule.get(companyId, missionId);
      expect(waiting.phase).toBe("awaiting_strategist");
      expect(waiting.requirements.map((requirement) => requirement.code)).toEqual(["strategist_preparing"]);
      await db.update(agents).set({ status: "idle", lifecycleState: "ready" }).where(eq(agents.id, waiting.strategist.agentId!));
      await missionsModule.reconcile(missionId);
      return missionsModule.get(companyId, missionId);
    }

    beforeAll(async () => {
      await instanceSettingsService(db).updateExperimental({ enableMissions: true });
    });
    afterEach(() => { wakeups.calls.length = 0; });

    it("is unavailable while the flag is off", async () => {
      await instanceSettingsService(db).updateExperimental({ enableMissions: false });
      try {
        const companyId = await seedBoardCompany();
        await expect(createMissions(db).create({ companyId, body: createBody(), userId: "local-board", canProvisionAgents: true }))
          .rejects.toMatchObject({ code: "missions_disabled" });
      } finally {
        await instanceSettingsService(db).updateExperimental({ enableMissions: true });
      }
    });

    it("creates a goal, project, root task and planning cap once per idempotency key", async () => {
      const companyId = await seedBoardCompany();
      const missionsModule = createMissions(db);
      const first = await missionsModule.create({ companyId, body: createBody(), userId: "local-board", canProvisionAgents: true });
      expect(first.replayed).toBe(false);
      const mission = first.mission;
      expect(mission.projectMode).toBe("created");

      const [root] = await db.select().from(issues).where(eq(issues.id, mission.rootIssueId));
      expect(root).toMatchObject({ companyId, projectId: mission.projectId, goalId: mission.goalId, originKind: "mission_root" });
      const [policy] = await db.select().from(budgetPolicies).where(and(
        eq(budgetPolicies.companyId, companyId), eq(budgetPolicies.scopeType, "project"), eq(budgetPolicies.scopeId, mission.projectId)));
      expect(policy).toMatchObject({ windowKind: "lifetime", hardStopEnabled: true, amount: mission.planning.budgetCents });

      const replay = await missionsModule.create({ companyId, body: createBody(), userId: "local-board", canProvisionAgents: true });
      expect(replay).toMatchObject({ replayed: true, mission: { id: mission.id } });
      await expect(missionsModule.create({ companyId, body: { ...createBody(), prompt: "A different outcome entirely, please" },
        userId: "local-board", canProvisionAgents: true })).rejects.toMatchObject({ kind: "conflict" });
      expect(await db.select().from(missions).where(eq(missions.companyId, companyId))).toHaveLength(1);
    });

    it("keeps missions inside their company", async () => {
      const companyId = await seedBoardCompany();
      const otherCompanyId = await seedBoardCompany();
      const missionsModule = createMissions(db);
      const { mission } = await missionsModule.create({ companyId, body: createBody(), userId: "local-board", canProvisionAgents: true });
      await expect(missionsModule.get(otherCompanyId, mission.id)).rejects.toBeInstanceOf(MissionError);
      await expect(missionsModule.cancel({ companyId: otherCompanyId, missionId: mission.id, expectedPhaseVersion: mission.phaseVersion, userId: "local-board" }))
        .rejects.toMatchObject({ kind: "not_found" });
      expect(await missionsModule.list(otherCompanyId, {})).toEqual({ items: [], nextCursor: null, counts: { active: 0, completed: 0, stopped: 0 } });
    });

    it("opens a brief step for the Strategist, accepts only its run's proposal, and records it once", async () => {
      const companyId = await seedBoardCompany();
      const missionsModule = createMissions(db);
      const { mission } = await missionsModule.create({ companyId, body: createBody(), userId: "local-board", canProvisionAgents: true });
      const started = await startBriefStep(missionsModule, companyId, mission.id);
      expect(started.phase).toBe("understanding");
      expect(started.step).toMatchObject({ name: "brief", sequence: 1 });
      const stepIssueId = started.step.issueId!;
      const strategistId = started.strategist.agentId!;
      expect(wakeups.calls).toContainEqual({ issueId: stepIssueId, agentId: strategistId });
      const [stepIssue] = await db.select().from(issues).where(eq(issues.id, stepIssueId));
      expect(stepIssue).toMatchObject({ originKind: "mission_step", assigneeAgentId: strategistId, projectId: mission.projectId });

      // Reconciling again changes nothing.
      await missionsModule.reconcile(mission.id);
      expect((await missionsModule.get(companyId, mission.id)).phaseVersion).toBe(started.phaseVersion);

      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: strategistId, invocationSource: "assignment",
        status: "running", issueId: stepIssueId, contextSnapshot: { issueId: stepIssueId } });
      const actor = { companyId, agentId: strategistId, runId, source: "agent_jwt" };
      const body = { stepSequence: 1, brief: BRIEF };

      await expect(missionsModule.submitBrief({ ...actor, source: "api_key" }, mission.id, body)).rejects.toMatchObject({ kind: "forbidden" });
      await expect(missionsModule.submitBrief({ ...actor, agentId: randomUUID() }, mission.id, body)).rejects.toMatchObject({ kind: "forbidden" });
      await expect(missionsModule.submitBrief({ ...actor, companyId: randomUUID() }, mission.id, body)).rejects.toBeInstanceOf(MissionError);

      const context = await missionsModule.context(actor, mission.id);
      expect(context).toMatchObject({ missionId: mission.id, step: "brief", stepSequence: 1 });

      const rejected = await missionsModule.submitBrief(actor, mission.id, { stepSequence: 1, brief: { ...BRIEF, deliverables: [] } });
      expect(rejected.status).toBe("rejected");

      const accepted = await missionsModule.submitBrief(actor, mission.id, body);
      expect(accepted.status).toBe("accepted");
      await expect(missionsModule.submitBrief(actor, mission.id, body)).resolves.toMatchObject({ status: "accepted", replayed: true });
      const proposals = await db.select().from(missionProposals).where(eq(missionProposals.missionId, mission.id));
      expect(proposals.filter((row) => row.status === "accepted")).toHaveLength(1);

      const briefDoc = await documentService(db).getIssueDocumentByKey(mission.rootIssueId, "brief");
      expect(briefDoc?.body).toContain("Build a landing page for the spring launch");
      const afterBrief = await missionsModule.get(companyId, mission.id);
      expect(afterBrief.brief).toMatchObject({ workType: "software", complexityTier: "M" });
    });

    it("rejects a stale command and cancels the mission's tasks", async () => {
      const companyId = await seedBoardCompany();
      const missionsModule = createMissions(db);
      const { mission } = await missionsModule.create({ companyId, body: createBody(), userId: "local-board", canProvisionAgents: true });
      const started = await startBriefStep(missionsModule, companyId, mission.id);
      expect(started.step.issueId).toBeTruthy();

      await expect(missionsModule.cancel({ companyId, missionId: mission.id, expectedPhaseVersion: started.phaseVersion - 1, userId: "local-board" }))
        .rejects.toMatchObject({ kind: "conflict" });
      const cancelled = await missionsModule.cancel({ companyId, missionId: mission.id, expectedPhaseVersion: started.phaseVersion, userId: "local-board" });
      expect(cancelled).toMatchObject({ phase: "cancelled", stop: { code: "user_cancelled" } });
      const rows = await db.select({ id: issues.id, status: issues.status }).from(issues)
        .where(sql`${issues.id} in (${mission.rootIssueId}, ${started.step.issueId})`);
      expect(rows.map((row) => row.status).sort()).toEqual(["cancelled", "cancelled"]);
      await expect(missionsModule.retry({ companyId, missionId: mission.id, expectedPhaseVersion: cancelled.phaseVersion, userId: "local-board" }))
        .rejects.toMatchObject({ kind: "conflict" });
    });
  });

  describe("company deletion", () => {
    it("removes mission rows before the issues, projects, goals and agents they reference", async () => {
      const { companyId, agentId } = await seedCompany();
      // Agent termination has its own deletion conditions; a terminated agent isolates mission ordering.
      await db.update(agents).set({ status: "terminated", lifecycleState: "terminated" }).where(eq(agents.id, agentId));
      const goalId = randomUUID();
      const projectId = randomUUID();
      const rootIssueId = randomUUID();
      await db.insert(goals).values({ id: goalId, companyId, title: "Mission goal" });
      await db.insert(projects).values({ id: projectId, companyId, name: "Mission project", status: "in_progress" });
      await db.insert(issues).values({ id: rootIssueId, companyId, projectId, goalId, title: "Mission root", status: "todo",
        scope: "agent", originKind: "mission_root" });
      const [mission] = await db.insert(missions).values({ companyId, goalId, projectId, rootIssueId, title: "M", prompt: "Do it",
        strategistAgentId: agentId, planningBudgetCents: 300, settingsSnapshot: {}, idempotencyKey: "k", requestFingerprint: "f" }).returning();
      await db.insert(missionProposals).values({ companyId, missionId: mission!.id, step: "brief", stepSequence: 1,
        runId: randomUUID(), agentId, status: "rejected", payloadSha256: "x" });
      await db.insert(companyMissionSettings).values({ companyId, settings: { planningBudgetMaxCents: 100 } });
      // M4: a follow-up draft references the mission, so it goes first.
      await db.insert(missionDrafts).values({ id: randomUUID(), companyId, userId: "ada", prompt: "Next round", parentMissionId: mission!.id });
      // M5: a checked run references the mission too.
      await db.insert(missionRunChecks).values({ companyId, missionId: mission!.id, runId: randomUUID(), agentId,
        expectedClass: "subscription", observed: { unpricedMeteredEvents: 0, pricedMeteredEvents: 1, subscriptionEvents: 0 }, contradicts: true });

      await expect(deleteCompany(db, companyId)).resolves.toBeTruthy();
      expect(await db.select().from(missionDrafts).where(eq(missionDrafts.companyId, companyId))).toEqual([]);
      expect(await db.select().from(missionRunChecks).where(eq(missionRunChecks.companyId, companyId))).toEqual([]);
      expect(await db.select().from(missions).where(eq(missions.companyId, companyId))).toEqual([]);
      expect(await db.select().from(missionProposals).where(eq(missionProposals.companyId, companyId))).toEqual([]);
      expect(await db.select().from(companyMissionSettings).where(eq(companyMissionSettings.companyId, companyId))).toEqual([]);
      expect(await db.select().from(companies).where(eq(companies.id, companyId))).toEqual([]);
    });
  });
});
