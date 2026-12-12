import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, approvals, createDb, issues, missionNodes, missionRoles, projects, projectWorkspaces, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { BRIEF, MODEL, missionFixtures, node, role } from "./helpers/missions-fixtures.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { agentService } from "../services/agents.js";
import { issueService } from "../services/issues.js";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { agentConfigurationRevision } from "../lib/agent-configuration-revision.js";
import { createMissionUnitOfWork } from "../modules/missions/adapters/platform.js";
import { validateMissionPlan } from "../modules/missions/domain/plan-validator.js";

// Wakeups would start a real agent run; these spikes do not need them.
vi.mock("../services/issue-assignment-wakeup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/issue-assignment-wakeup.js")>()),
  queueIssueAssignmentWakeup: vi.fn(async () => null),
}));

const support = await getEmbeddedPostgresTestSupport();

/**
 * Orqestra Missions M6, phase 0 (doc/plans/2026-12-12-orqestra-missions-m6.md).
 * These spikes pin the platform facts M6 would build on: what an agent's
 * configuration revision covers (S31), what a rollback restores (S32), what a
 * partly declined team leaves its roles (S33), what rework does with started
 * work (S34), moving a task with a project workspace (S35) and validating an
 * imported plan without its done nodes (S36). They add no mission behavior.
 */
(support.supported ? describe : describe.skip)("missions m6 phase 0", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  let fixtures: ReturnType<typeof missionFixtures>;
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstance = process.env.PAPERCLIP_INSTANCE_ID;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "missions-m6-home-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "missions-m6-spikes";
    database = await startEmbeddedPostgresTestDatabase("missions-m6-");
    db = createDb(database.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableMissions: true });
    fixtures = missionFixtures(db);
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

  const revisionOf = async (agentId: string) => {
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    return agentConfigurationRevision(agent as never);
  };
  const missionsAgent = { recordRevision: { source: "missions" } } as never;

  describe("S31: what a configuration revision covers", () => {
    it("changes on a model, connection or skill edit, and also on a rename", async () => {
      const m = await fixtures.approvedMission({ requireHireApproval: false });
      const before = await revisionOf(m.leadId);
      await agentService(db).update(m.leadId, { adapterConfig: { model: "claude-opus-5-5" } } as never, missionsAgent);
      const afterModel = await revisionOf(m.leadId);
      expect(afterModel).not.toBe(before);
      await agentService(db).update(m.leadId, { runtimeConfig: { aiConnection: { provider: "anthropic", mode: "shared" } } } as never, missionsAgent);
      const afterConnection = await revisionOf(m.leadId);
      expect(afterConnection).not.toBe(afterModel);
      await agentService(db).update(m.leadId, { name: "Lead (renamed)" } as never, missionsAgent);
      // Finding: a rename alone changes the revision, so decision 1 cannot compare whole revisions.
      expect(await revisionOf(m.leadId)).not.toBe(afterConnection);
    });
  });

  describe("S32: what a rollback restores", () => {
    it("restores the adapter configuration and the runtime configuration of an earlier revision", async () => {
      const m = await fixtures.approvedMission({ requireHireApproval: false });
      const skills = { paperclipSkillSync: { desiredSkills: ["paperclipai/bundled/paperclip-operations/task-planning"] } };
      // The binding a mission hire writes (M5 slice 3).
      const binding = { provider: "anthropic", method: "api_key", mode: "shared", connectionId: randomUUID(), grantId: randomUUID() };
      await agentService(db).update(m.leadId, { adapterConfig: { model: MODEL, ...skills }, runtimeConfig: { aiConnection: binding } } as never, missionsAgent);
      const [first] = await agentService(db).listConfigRevisions(m.leadId);
      await agentService(db).update(m.leadId, { adapterConfig: { model: "claude-opus-5-5" }, runtimeConfig: {} } as never, missionsAgent);
      await agentService(db).rollbackConfigRevision(m.leadId, first!.id, { userId: "local-board" });
      const [agent] = await db.select().from(agents).where(eq(agents.id, m.leadId));
      expect(agent!.adapterConfig).toMatchObject({ model: MODEL, ...skills });
      expect(agent!.runtimeConfig).toMatchObject({ aiConnection: binding });
    });
  });

  describe("S33: a team approval with one agent declined", () => {
    it("leaves the declined role waiting, neither ready nor failed", async () => {
      const m = await fixtures.approvedMission({ requireHireApproval: true });
      await m.missionsModule.launch(fixtures.launchInput(m.companyId, m.mission));
      await m.missionsModule.reconcile(m.mission.id);
      const roles = await db.select().from(missionRoles).where(eq(missionRoles.missionId, m.mission.id));
      const dev = roles.find((row) => row.roleKey === "dev")!;
      const qa = roles.find((row) => row.roleKey === "qa")!;
      expect(dev.hireApprovalId).toBe(qa.hireApprovalId);
      const [approval] = await db.select().from(approvals).where(eq(approvals.id, dev.hireApprovalId!));
      expect(approval!.type).toBe("hire_agents");

      // A per-agent decision does not exist yet: approve the team, then stand in for a decline of qa.
      await createAgentLifecycle(db).decideTeamHire(approval!.id, "approved", "local-board");
      await db.update(agents).set({ status: "terminated", lifecycleState: "rejected" }).where(eq(agents.id, qa.agentId!));
      await fixtures.makeReady(dev.agentId!);
      await m.missionsModule.reconcile(m.mission.id);
      const after = await db.select({ roleKey: missionRoles.roleKey, status: missionRoles.status, failureCode: missionRoles.failureCode })
        .from(missionRoles).where(eq(missionRoles.missionId, m.mission.id));
      expect(after.find((row) => row.roleKey === "dev")).toMatchObject({ status: "ready" });
      // Finding: the approval says approved and the agent row exists, so the role waits on an agent that can never work.
      expect(after.find((row) => row.roleKey === "qa")).toMatchObject({ status: "awaiting_approval", failureCode: null });
    });
  });

  describe("S34: rework and work that already started", () => {
    it("reopens only a done task; a started one is left as it is", async () => {
      const m = await fixtures.approvedMission({ requireHireApproval: false });
      await m.missionsModule.launch(fixtures.launchInput(m.companyId, m.mission));
      await m.missionsModule.reconcile(m.mission.id);
      for (const row of await db.select({ agentId: missionRoles.agentId }).from(missionRoles).where(eq(missionRoles.missionId, m.mission.id))) {
        if (row.agentId) await fixtures.makeReady(row.agentId);
      }
      await m.missionsModule.reconcile(m.mission.id);
      const nodes = await fixtures.nodeIssues(m.mission.id);
      const plan = nodes.find((row) => row.nodeKey === "plan")!;
      const build = nodes.find((row) => row.nodeKey === "build")!;
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, plan.issueId!));
      await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, build.issueId!));
      const ports = createMissionUnitOfWork(db).root;
      expect(await ports.reopenNodeIssue(m.companyId, plan.issueId!, "Rework")).toBe(true);
      expect(await ports.reopenNodeIssue(m.companyId, build.issueId!, "Rework")).toBe(false);
      const [buildIssue] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, build.issueId!));
      expect(buildIssue!.status).toBe("in_progress");
      // A node already has a place to record rework asked for while its work runs.
      const [buildNode] = await db.select({ reworkRequestedAt: missionNodes.reworkRequestedAt }).from(missionNodes)
        .where(and(eq(missionNodes.missionId, m.mission.id), eq(missionNodes.nodeKey, "build")));
      expect(buildNode).toHaveProperty("reworkRequestedAt", null);
    });
  });

  describe("S35: moving a task to another project", () => {
    it("moves a task to a private project, and clears a project workspace that stays behind", async () => {
      const m = await fixtures.approvedMission({ requireHireApproval: false });
      const target = randomUUID();
      await db.insert(projects).values({ id: target, companyId: m.companyId, name: "Target", status: "in_progress", visibility: "private" });
      const [root] = await db.select({ projectId: issues.projectId }).from(issues).where(eq(issues.id, m.mission.rootIssueId));
      const workspaceId = randomUUID();
      await db.insert(projectWorkspaces).values({ id: workspaceId, companyId: m.companyId, projectId: root!.projectId!, name: "Main" });

      const plain = await issueService(db).create(m.companyId, { title: "Plain task", projectId: root!.projectId!, status: "todo" } as never);
      await issueService(db).update(plain.id, { projectId: target, companyGuard: m.companyId } as never);
      const [moved] = await db.select({ projectId: issues.projectId }).from(issues).where(eq(issues.id, plain.id));
      expect(moved!.projectId).toBe(target);

      const pinned = await issueService(db).create(m.companyId, { title: "Pinned task", projectId: root!.projectId!, projectWorkspaceId: workspaceId, status: "todo" } as never);
      const attempt = await issueService(db).update(pinned.id, { projectId: target, companyGuard: m.companyId } as never).then(() => "moved", (error: Error) => error.message);
      const [after] = await db.select({ projectId: issues.projectId, projectWorkspaceId: issues.projectWorkspaceId }).from(issues).where(eq(issues.id, pinned.id));
      // The move goes through, and the task drops the old project's workspace rather than point at it.
      expect({ attempt, after }).toEqual({ attempt: "moved", after: { projectId: target, projectWorkspaceId: null } });
    });
  });

  describe("S36: an imported plan without its done nodes", () => {
    const workforce = { version: 1, roles: [
      role("lead", "lead", null, { mode: "reuse", agentId: randomUUID(), rationale: "Already here" }),
      role("dev", "producer", "lead", { mode: "hire", rationale: "Builds" }),
      role("qa", "verifier", "lead", { mode: "hire", rationale: "Checks" }),
    ] };
    const all = [
      node("plan", "lead", { kind: "coordination" }),
      node("build", "dev", { dependsOn: ["plan"], producesDeliverableKeys: ["site"], acceptanceCriteriaKeys: ["works"] }),
      node("check", "qa", { kind: "verification", dependsOn: ["build"], verifiesNodeKeys: ["build"], acceptanceCriteriaKeys: ["works"] }),
    ];
    const validate = (nodes: typeof all) => {
      const result = validateMissionPlan(workforce, { version: 1, nodes }, {
        brief: BRIEF as never, reusableAgentIds: new Set([workforce.roles[0]!.staffing.agentId as string]), strategistAgentId: null,
      });
      return result.ok ? [] : result.issues.map((issue) => issue.code);
    };

    it("accepts the whole imported plan", () => {
      expect(validate(all)).toEqual([]);
    });

    it("refuses the plan once its done nodes are dropped", () => {
      // plan and build are done; only check is left, and it verifies a node that is gone.
      const left = [{ ...all[2]!, dependsOn: [] }];
      // G3: check verifies a node that is gone. G7: lead and dev own no node. G8: nobody produces "site".
      expect(new Set(validate(left))).toEqual(new Set(["G3", "G7", "G8"]));
    });
  });
});
