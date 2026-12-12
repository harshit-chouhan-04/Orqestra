import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, budgetPolicies, companies, costEvents, createDb, issueComments, issueRelations, issues, projects, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";
import { queueIssueAssignmentWakeup } from "../services/issue-assignment-wakeup.js";
import { recoveryService } from "../services/recovery/service.js";
import { budgetService, flushBudgetEvaluationWork } from "../services/budgets.js";
import { computeObservedSpend } from "../services/budget-exposure.js";

const support = await getEmbeddedPostgresTestSupport();

/**
 * Orqestra Missions M3, phase 0 (doc/plans/2026-12-08-orqestra-missions-m3.md).
 * These spikes pin the platform facts M3 would build on: reopening done work
 * (S10), reading a verifier's reason (S11), replacing an open task's blockers
 * (S12), a second budget raise on one project (S13) and nodes that start while
 * a revision is planned (S14). They add no mission behavior.
 */
(support.supported ? describe : describe.skip)("missions m3 phase 0", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstance = process.env.PAPERCLIP_INSTANCE_ID;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "missions-m3-home-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "missions-m3-spikes";
    database = await startEmbeddedPostgresTestDatabase("missions-m3-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterEach(async () => {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL client_min_messages = warning`);
      await tx.execute(sql`TRUNCATE companies CASCADE`);
    });
  });
  afterAll(async () => {
    await database?.cleanup();
    await rm(home, { recursive: true, force: true });
    if (originalHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = originalHome;
    if (originalInstance === undefined) delete process.env.PAPERCLIP_INSTANCE_ID; else process.env.PAPERCLIP_INSTANCE_ID = originalInstance;
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Missions M3", issuePrefix: `M${companyId.slice(0, 4).toUpperCase()}`, requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function seedAgent(companyId: string, name: string) {
    const id = randomUUID();
    await db.insert(agents).values({ id, companyId, name, role: "engineer", status: "idle", adapterType: "claude_local", adapterConfig: {} });
    return id;
  }

  /** A mission graph: two producers and a check that covers the first. */
  async function seedGraph() {
    const companyId = await seedCompany();
    const writerId = await seedAgent(companyId, "Writer");
    const verifierId = await seedAgent(companyId, "Verifier");
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId, name: "Mission project", status: "in_progress" });
    const svc = issueService(db);
    const root = await svc.create(companyId, { title: "Mission root", status: "todo", projectId });
    const producer = await svc.create(companyId, { title: "Write copy", status: "todo", projectId, parentId: root.id, assigneeAgentId: writerId });
    const other = await svc.create(companyId, { title: "Write the FAQ", status: "todo", projectId, parentId: root.id, assigneeAgentId: writerId });
    const verifier = await svc.create(companyId, {
      title: "Review copy", status: "blocked", projectId, parentId: root.id, assigneeAgentId: verifierId, blockedByIssueIds: [producer.id],
    });
    return { companyId, projectId, writerId, verifierId, root, producer, other, verifier, svc };
  }

  async function issueRow(id: string) {
    const [row] = await db.select().from(issues).where(eq(issues.id, id));
    return row!;
  }

  // S10: rework sets the checked work back to `todo`. The assignee must get a
  // wake, the check must stay blocked, and the check must wake again when the
  // work is done again.
  describe("S10: reopening a done task", () => {
    it("sets a done task back to todo and clears its completion", async () => {
      const { producer, svc } = await seedGraph();
      await svc.update(producer.id, { status: "done" });
      expect(await issueRow(producer.id)).toMatchObject({ status: "done", completedAt: expect.any(Date) });
      await svc.update(producer.id, { status: "todo" });
      expect(await issueRow(producer.id)).toMatchObject({ status: "todo", completedAt: null });
    });

    it("wakes the assignee through the mission's wake path, with no key that would merge a later round", async () => {
      const { producer, writerId, svc } = await seedGraph();
      await svc.update(producer.id, { status: "done" });
      await svc.update(producer.id, { status: "todo" });
      const wakeup = vi.fn(async () => ({ id: randomUUID() }));
      for (const round of [1, 2]) {
        await queueIssueAssignmentWakeup({
          heartbeat: { wakeup }, issue: await issueRow(producer.id), reason: "mission_rework", mutation: "update",
          contextSource: `mission.rework.${round}`, requestedByActorType: "system", requestedByActorId: "missions",
        });
      }
      expect(wakeup).toHaveBeenCalledTimes(2);
      expect(wakeup).toHaveBeenCalledWith(writerId, expect.objectContaining({
        reason: "mission_rework", payload: expect.objectContaining({ issueId: producer.id }),
      }));
      expect(wakeup.mock.calls.every(([, opts]) => !("idempotencyKey" in (opts as object)))).toBe(true);
    });

    it("keeps the check blocked while the work is reopened, and wakes it again when the work is done again", async () => {
      const { companyId, producer, verifier, verifierId, svc } = await seedGraph();
      const backstop = async () => {
        const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
        await recoveryService(db, { enqueueWakeup } as never).reconcileResolvedDependencyWakeBackstop({ companyId });
        return enqueueWakeup.mock.calls.filter(([agentId]) => agentId === verifierId).length;
      };

      // Round 0: the work is done and the check wakes.
      await svc.update(producer.id, { status: "done" });
      expect((await svc.listWakeableBlockedDependents(producer.id)).map((row: { id: string }) => row.id)).toEqual([verifier.id]);
      expect(await backstop()).toBe(1);

      // Rework: the work is open again, so the check is blocked and not woken.
      await svc.update(producer.id, { status: "todo" });
      expect((await issueRow(verifier.id)).status).toBe("blocked");
      expect(await svc.listWakeableBlockedDependents(producer.id)).toEqual([]);
      expect(await backstop()).toBe(0);

      // Round 1: the reworked work is done and the check wakes again.
      await svc.update(producer.id, { status: "done" });
      expect((await svc.listWakeableBlockedDependents(producer.id)).map((row: { id: string }) => row.id)).toEqual([verifier.id]);
      expect(await backstop()).toBe(1);
    });
  });

  // S11: the reason a check failed is the check's assignee's latest comment
  // since the check was last started. Checkout sets `startedAt` again, so a
  // second round reads the second reason.
  describe("S11: the verifier's reason", () => {
    /** The proposed `verificationFailureNote` port. */
    async function verificationFailureNote(issueId: string) {
      const issue = await issueRow(issueId);
      if (!issue.assigneeAgentId || !issue.startedAt) return null;
      const [comment] = await db.select({ body: issueComments.body }).from(issueComments).where(and(
        eq(issueComments.issueId, issueId),
        eq(issueComments.authorAgentId, issue.assigneeAgentId),
        eq(issueComments.origin, "comment"),
        isNull(issueComments.deletedAt),
        gte(issueComments.createdAt, issue.startedAt),
      )).orderBy(desc(issueComments.createdAt)).limit(1);
      return comment?.body ?? null;
    }

    async function comment(companyId: string, issueId: string, authorAgentId: string | null, body: string, createdAt: Date) {
      await db.insert(issueComments).values({
        companyId, issueId, authorAgentId, authorUserId: authorAgentId ? null : "board-user",
        authorType: authorAgentId ? "agent" : "user", body, createdAt,
      });
    }

    it("reads the assignee's latest comment since the start, not older ones or other authors'", async () => {
      const { companyId, writerId, verifierId, verifier } = await seedGraph();
      const started = new Date(Date.now() - 60_000);
      await db.update(issues).set({ startedAt: started }).where(eq(issues.id, verifier.id));
      await comment(companyId, verifier.id, verifierId, "Old note from an earlier run", new Date(started.getTime() - 1_000));
      await comment(companyId, verifier.id, verifierId, "The headline is too long", new Date(started.getTime() + 1_000));
      await comment(companyId, verifier.id, verifierId, "The headline is too long, and the price is missing", new Date(started.getTime() + 2_000));
      await comment(companyId, verifier.id, writerId, "I disagree", new Date(started.getTime() + 3_000));
      await comment(companyId, verifier.id, null, "Board: please check pricing", new Date(started.getTime() + 4_000));
      expect(await verificationFailureNote(verifier.id)).toBe("The headline is too long, and the price is missing");

      await db.update(issueComments).set({ deletedAt: new Date() })
        .where(eq(issueComments.body, "The headline is too long, and the price is missing"));
      expect(await verificationFailureNote(verifier.id)).toBe("The headline is too long");
    });

    it("finds nothing when the assignee wrote no comment since the start", async () => {
      const { verifier } = await seedGraph();
      await db.update(issues).set({ startedAt: new Date() }).where(eq(issues.id, verifier.id));
      expect(await verificationFailureNote(verifier.id)).toBeNull();
    });

    it("sets startedAt again on each checkout, so a later round reads its own reason", async () => {
      const { producer, writerId, svc } = await seedGraph();
      await svc.checkout(producer.id, writerId, ["todo"], null);
      const first = (await issueRow(producer.id)).startedAt!;
      await svc.update(producer.id, { status: "done" });
      await svc.update(producer.id, { status: "todo" });
      expect((await issueRow(producer.id)).startedAt).toEqual(first);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await svc.checkout(producer.id, writerId, ["todo"], null);
      expect((await issueRow(producer.id)).startedAt!.getTime()).toBeGreaterThan(first.getTime());
    });
  });

  // S12: applying a revision changes an open task's blockers.
  describe("S12: replacing an open task's blockers", () => {
    async function edgesInto(companyId: string, issueId: string) {
      const rows = await db.select({ from: issueRelations.issueId }).from(issueRelations).where(and(
        eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks"), eq(issueRelations.relatedIssueId, issueId)));
      return rows.map((row) => row.from).sort();
    }

    it("replaces the edges, refuses a cycle, and wakes the task for its new blocker only", async () => {
      const { companyId, producer, other, verifier, svc } = await seedGraph();
      await svc.update(verifier.id, { blockedByIssueIds: [other.id] });
      expect(await edgesInto(companyId, verifier.id)).toEqual([other.id]);
      expect((await issueRow(verifier.id)).status).toBe("blocked");

      await expect(svc.update(other.id, { blockedByIssueIds: [verifier.id] })).rejects.toThrow();
      expect(await edgesInto(companyId, other.id)).toEqual([]);

      // The old blocker no longer wakes it; the new one does.
      await svc.update(producer.id, { status: "done" });
      expect(await svc.listWakeableBlockedDependents(producer.id)).toEqual([]);
      await svc.update(other.id, { status: "done" });
      expect((await svc.listWakeableBlockedDependents(other.id)).map((row: { id: string }) => row.id)).toEqual([verifier.id]);
    });

    it("keeps several blockers and wakes only when all are done", async () => {
      const { companyId, producer, other, verifier, svc } = await seedGraph();
      await svc.update(verifier.id, { blockedByIssueIds: [producer.id, other.id] });
      expect(await edgesInto(companyId, verifier.id)).toEqual([producer.id, other.id].sort());
      await svc.update(producer.id, { status: "done" });
      expect(await svc.listWakeableBlockedDependents(producer.id)).toEqual([]);
      await svc.update(other.id, { status: "done" });
      expect((await svc.listWakeableBlockedDependents(other.id)).map((row: { id: string }) => row.id)).toEqual([verifier.id]);
    });

    it("changes an open task's title, description and assignee in the same update", async () => {
      const { companyId, other, verifier, svc } = await seedGraph();
      const reviewerId = await seedAgent(companyId, "Second reviewer");
      await svc.update(verifier.id, { title: "Review copy and FAQ", description: "Check both.", assigneeAgentId: reviewerId, blockedByIssueIds: [other.id] });
      expect(await issueRow(verifier.id)).toMatchObject({ title: "Review copy and FAQ", description: "Check both.", assigneeAgentId: reviewerId, status: "blocked" });
    });
  });

  // S13: a follow-up round raises the parent project's lifetime hard stop a
  // second time, and measures its own spend from a baseline.
  describe("S13: a second budget raise on one project", () => {
    it("pauses and resumes the project on each raise, and a baseline gives each round's spend", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId, "Writer");
      const projectId = randomUUID();
      await db.insert(projects).values({ id: projectId, companyId, name: "Mission project", status: "in_progress" });
      await db.insert(budgetPolicies).values({
        companyId, scopeType: "project", scopeId: projectId, metric: "billed_cents", windowKind: "lifetime",
        amount: 100, hardStopEnabled: true, notifyEnabled: true, isActive: true,
      });
      const service = budgetService(db, { cancelWorkForScope: vi.fn().mockResolvedValue(undefined) });
      const spend = async (costCents: number) => {
        const [event] = await db.insert(costEvents).values({
          companyId, agentId, projectId, provider: "anthropic", biller: "anthropic", billingType: "metered_api",
          model: "claude-sonnet-5-5", inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, costCents, occurredAt: new Date(),
        }).returning();
        await service.evaluateCostEvent(event!);
        await flushBudgetEvaluationWork(db, { companyId });
      };
      const observed = async () => Number((await computeObservedSpend(db, {
        companyId, scopeType: "project", scopeId: projectId, windowKind: "lifetime", metric: "billed_cents",
      })).totalExact);
      const pauseReason = async () => (await db.select({ pauseReason: projects.pauseReason }).from(projects).where(eq(projects.id, projectId)))[0]!.pauseReason;

      // Round 1 passes its cap and stops.
      await spend(60);
      await spend(60);
      expect(await pauseReason()).toBe("budget");

      // The follow-up raises the cap and records its baseline.
      await service.upsertPolicy(companyId, { scopeType: "project", scopeId: projectId, amount: 300 }, "board-user");
      expect(await pauseReason()).toBeNull();
      const baseline = await observed();
      expect(baseline).toBe(120);

      // Round 2 spends from the baseline and stops at the new cap.
      await spend(100);
      expect(await pauseReason()).toBeNull();
      await spend(100);
      expect(await pauseReason()).toBe("budget");
      expect((await observed()) - baseline).toBe(200);
      expect(await service.getInvocationBlock(companyId, agentId, { projectId })).toMatchObject({ scopeType: "project", scopeId: projectId });

      // A third raise resumes it again.
      await service.upsertPolicy(companyId, { scopeType: "project", scopeId: projectId, amount: 500 }, "board-user");
      expect(await pauseReason()).toBeNull();
      expect(await service.getInvocationBlock(companyId, agentId, { projectId })).toBeNull();
    });
  });

  // S14: while the Strategist plans a revision, agents keep working. A node the
  // revision changes may start before apply. Apply must see it.
  describe("S14: nodes that start while a revision is planned", () => {
    /** Frozen: done, or started at least once. */
    async function frozenIds(ids: string[]) {
      const rows = await db.select({ id: issues.id, status: issues.status, startedAt: issues.startedAt }).from(issues).where(inArray(issues.id, ids));
      return rows.filter((row) => row.status === "done" || row.startedAt !== null).map((row) => row.id).sort();
    }

    it("sees a node that started after the revision was planned", async () => {
      const { producer, other, writerId, svc } = await seedGraph();
      const planned = await frozenIds([producer.id, other.id]);
      expect(planned).toEqual([]);
      await svc.checkout(other.id, writerId, ["todo"], null);
      expect(await frozenIds([producer.id, other.id])).toEqual([other.id]);
    });

    it("makes a checkout wait for an apply that locks the node, then refuses it when apply retired the node", async () => {
      const { other, writerId, svc } = await seedGraph();
      let releaseApply!: () => void;
      const applyHolds = new Promise<void>((resolve) => { releaseApply = resolve; });
      let locked!: () => void;
      const lockTaken = new Promise<void>((resolve) => { locked = resolve; });

      const apply = db.transaction(async (tx) => {
        const [row] = await tx.select({ status: issues.status, startedAt: issues.startedAt }).from(issues).where(eq(issues.id, other.id)).for("update");
        expect(row).toMatchObject({ status: "todo", startedAt: null });
        locked();
        await applyHolds;
        await tx.update(issues).set({ status: "cancelled", cancelledAt: new Date() }).where(eq(issues.id, other.id));
      });
      await lockTaken;

      let checkoutSettled = false;
      const checkout = svc.checkout(other.id, writerId, ["todo"], null).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      ).finally(() => { checkoutSettled = true; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(checkoutSettled).toBe(false);

      releaseApply();
      await apply;
      const result = await checkout;
      expect(result.ok).toBe(false);
      expect(result.ok ? null : result.error).toMatchObject({ status: 409 });
      expect(await issueRow(other.id)).toMatchObject({ status: "cancelled", startedAt: null });
    });
  });
});
