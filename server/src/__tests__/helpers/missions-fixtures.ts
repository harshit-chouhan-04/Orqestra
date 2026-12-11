import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import { agents, companies, issues, missionNodes, missionProposals, missions, type Db } from "@paperclipai/db";
import { documentService } from "../../services/documents.js";
import { createMissions } from "../../modules/missions/index.js";

/**
 * Missions with an approved plan, for tests of launch and execution
 * (missions-m2.test.ts, missions-m3.test.ts). Planning is covered by
 * missions-m1.test.ts.
 */

export const MODEL = "claude-sonnet-5-5";
export const BRIEF = {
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
export const role = (roleKey: string, kind: string, reportsToRoleKey: string | null, staffing: Record<string, unknown>) => ({
  roleKey, title: `Mission ${roleKey}`, kind, responsibilities: ["Do the work"], capabilities: ["web"], modelTier: "strong",
  requiresTools: [], reportsToRoleKey, staffing,
});

export const node = (key: string, ownerRoleKey: string, extra: Record<string, unknown> = {}) => ({
  key, title: `Task ${key}`, description: `Do ${key}`, kind: "production", ownerRoleKey, workstream: "main", effort: "M",
  dependsOn: [], producesDeliverableKeys: [], verifiesNodeKeys: [], acceptanceCriteriaKeys: [], ...extra,
});

/** Graph nodes for `approvedMission`: plan -> build -> check by default. */
export type PlanNode = ReturnType<typeof node>;

export function missionFixtures(db: Db) {
  /** The lifecycle driver does not run in tests; this is what it does once an agent is set up. */
  async function makeReady(agentId: string) {
    await db.update(agents).set({ status: "idle", lifecycleState: "ready" }).where(eq(agents.id, agentId));
  }

  /**
   * A mission whose plan the board approved: a reused lead (also the agent the
   * model was seen on), a hired producer and a hired verifier, and three tasks
   * plan -> build -> check.
   */
  async function approvedMission(options: { requireHireApproval: boolean; capCents?: number | null; completeness?: "complete" | "partial"; nodes?: PlanNode[]; settings?: Record<string, unknown> }) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Missions M2", issuePrefix: `X${companyId.slice(0, 4).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false });
    const leadId = randomUUID();
    await db.insert(agents).values({ id: leadId, companyId, name: "Lead", role: "pm", status: "idle", lifecycleState: "ready",
      adapterType: "claude_local", adapterConfig: { model: MODEL } });
    const missionsModule = createMissions(db);
    const { mission } = await missionsModule.create({ companyId, userId: "local-board", canProvisionAgents: true, body: {
      prompt: "Build a landing page for the spring launch with a signup form",
      idempotencyKey: `mission-${randomUUID()}`,
      project: { mode: "create" },
      ...(options.capCents ? { executionBudgetCapCents: options.capCents } : {}),
    } });
    if (options.requireHireApproval) {
      await db.update(companies).set({ requireBoardApprovalForNewAgents: true }).where(eq(companies.id, companyId));
    }

    const workforce = { version: 1, roles: [
      role("lead", "lead", null, { mode: "reuse", agentId: leadId, rationale: "Already here" }),
      role("dev", "producer", "lead", { mode: "hire", rationale: "Builds the page" }),
      role("qa", "verifier", "lead", { mode: "hire", rationale: "Checks the page" }),
    ] };
    const graph = { version: 1, nodes: options.nodes ?? [
      node("check", "qa", { kind: "verification", dependsOn: ["build"], verifiesNodeKeys: ["build"], acceptanceCriteriaKeys: ["works"] }),
      node("plan", "lead", { kind: "coordination" }),
      node("build", "dev", { dependsOn: ["plan"], producesDeliverableKeys: ["site"], acceptanceCriteriaKeys: ["works"] }),
    ] };
    const plan = await documentService(db).upsertIssueDocument({
      issueId: mission.rootIssueId, key: "plan", title: "Mission plan", format: "markdown", body: "# Plan", createdByUserId: null,
    } as never);
    const revisionId = plan.document.latestRevisionId!;
    const proposal = (step: string, stepSequence: number, payload: Record<string, unknown>, documentRevisionId: string | null) => ({
      companyId, missionId: mission.id, step, stepSequence, runId: randomUUID(), agentId: randomUUID(), status: "accepted",
      payloadSha256: randomUUID(), payload, validationIssues: [], documentRevisionId,
    });
    await db.insert(missionProposals).values([
      proposal("brief", 1, { brief: BRIEF }, null),
      proposal("plan", 2, { workforce, graph, narrativeMarkdown: "" }, revisionId),
    ]);
    const resolved = { adapterType: "claude_local", model: MODEL, spendingClass: "subscription" };
    const planRole = (roleKey: string, staffing: "reuse" | "hire") => ({
      roleKey, title: `Mission ${roleKey}`, kind: "producer", staffing, agentId: staffing === "reuse" ? leadId : null,
      modelTier: "strong", resolvedModel: resolved, unresolvedReason: null, nodeCount: 1,
    });
    const completeness = options.completeness ?? "partial";
    if (options.settings) {
      const [row] = await db.select({ settingsSnapshot: missions.settingsSnapshot }).from(missions).where(eq(missions.id, mission.id));
      await db.update(missions).set({ settingsSnapshot: { ...(row!.settingsSnapshot as Record<string, unknown>), ...options.settings } })
        .where(eq(missions.id, mission.id));
    }
    await db.update(missions).set({
      phase: "approved",
      // The brief and plan proposals above were steps 1 and 2.
      stepSequence: 2,
      planRevisionId: revisionId,
      approvedAt: new Date(),
      approvedByUserId: "local-board",
      capabilitySnapshot: { takenAt: new Date().toISOString(), agents: [], models: [{
        adapterType: "claude_local", model: MODEL, available: true, providerReady: true, toolUse: true, coding: true,
        catalogTier: null, spendingClass: "subscription", pricePerMillionCents: null, sourceAgentId: leadId,
      }] },
      estimate: {
        currency: "USD", estimatorVersion: "token-profile-1", completeness, pricedNodeCount: completeness === "complete" ? 3 : 0, totalNodeCount: 3,
        pricedPortion: completeness === "complete" ? { lowCents: 100, expectedCents: 200, highCents: 400 } : null,
        exclusions: [], capCheck: null,
        planRoles: [planRole("lead", "reuse"), planRole("dev", "hire"), planRole("qa", "hire")],
        planStats: { nodeCount: 3, depth: 3, criticalPathEffort: 9, maxParallel: 1, nodesPerRole: { lead: 1, dev: 1, qa: 1 } },
      },
    }).where(eq(missions.id, mission.id));
    const approved = await missionsModule.get(companyId, mission.id);
    expect(approved).toMatchObject({ phase: "approved", launchBlockers: [] });
    return { companyId, leadId, missionsModule, mission: approved };
  }

  const launchInput = (companyId: string, mission: { id: string; phaseVersion: number }, extra: Record<string, unknown> = {}) => ({
    companyId, missionId: mission.id, expectedPhaseVersion: mission.phaseVersion, executionBudgetCents: 2_000,
    acknowledgeUnpricedWork: true, userId: "local-board", canManageBudgets: true, ...extra,
  });

  async function nodeIssues(missionId: string) {
    return db.select({ nodeKey: missionNodes.nodeKey, position: missionNodes.position, issueId: missionNodes.issueId,
      status: issues.status, assigneeAgentId: issues.assigneeAgentId, originKind: issues.originKind, projectId: issues.projectId,
      parentId: issues.parentId, hiddenAt: issues.hiddenAt })
      .from(missionNodes).leftJoin(issues, eq(issues.id, missionNodes.issueId))
      .where(eq(missionNodes.missionId, missionId)).orderBy(missionNodes.position);
  }

  return { makeReady, approvedMission, launchInput, nodeIssues };
}
