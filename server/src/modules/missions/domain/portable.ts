import {
  MISSION_TERMINAL_PHASES,
  missionBriefSchema,
  missionGraphSchema,
  missionWorkforceProposalSchema,
  portableMissionSchema,
  type MissionBrief,
  type MissionGraph,
  type MissionPhase,
  type MissionWorkforceProposal,
  type PortableMission,
} from "@paperclipai/shared";

/**
 * M5 decisions 15-18: a mission travels in a company bundle as history. Live
 * references (approvals, interactions, runs, budget policies, capability
 * snapshots) stay behind; agents, tasks, projects and earlier rounds travel by
 * the slugs the bundle gives them.
 */

export interface MissionExportSource {
  id: string;
  title: string;
  prompt: string;
  constraints: string[];
  phase: string;
  stopCode: string | null;
  round: number;
  parentMissionId: string | null;
  goalTitle: string | null;
  projectId: string;
  rootIssueId: string;
  planningBudgetCents: number;
  executionBudgetCents: number | null;
  settingsSnapshot: Record<string, unknown>;
  estimate: Record<string, unknown> | null;
  briefPayload: Record<string, unknown> | null;
  planPayload: Record<string, unknown> | null;
  roles: ReadonlyArray<{ roleKey: string; mode: string; agentId: string | null }>;
  nodes: ReadonlyArray<{ nodeKey: string; kind: string; roleKey: string; position: number; issueId: string | null; retired: boolean }>;
  createdAt: Date;
  launchedAt: Date | null;
}

export interface ExportRefs {
  missionSlugById: ReadonlyMap<string, string>;
  taskSlugByIssueId: ReadonlyMap<string, string>;
  agentSlugById: ReadonlyMap<string, string>;
  projectSlugById: ReadonlyMap<string, string>;
}

export function toPortableMission(source: MissionExportSource, refs: ExportRefs): PortableMission {
  const brief = missionBriefSchema.safeParse(source.briefPayload?.brief);
  const workforce = missionWorkforceProposalSchema.safeParse(source.planPayload?.workforce);
  const graph = missionGraphSchema.safeParse(source.planPayload?.graph);
  // The estimate's role view names agents by id; it travels with them by slug.
  const estimate = source.estimate ? withPlanRoleAgents(source.estimate, (role) => {
    const { agentId, ...rest } = role;
    return { ...rest, agentSlug: typeof agentId === "string" ? refs.agentSlugById.get(agentId) ?? null : null };
  }) : null;
  return {
    slug: refs.missionSlugById.get(source.id)!,
    title: source.title,
    prompt: source.prompt,
    constraints: source.constraints,
    phase: source.phase as MissionPhase,
    stopCode: source.stopCode,
    round: source.round,
    parentSlug: source.parentMissionId ? refs.missionSlugById.get(source.parentMissionId) ?? null : null,
    goalTitle: source.goalTitle,
    projectSlug: refs.projectSlugById.get(source.projectId) ?? null,
    rootTaskSlug: refs.taskSlugByIssueId.get(source.rootIssueId)!,
    planningBudgetCents: source.planningBudgetCents,
    executionBudgetCents: source.executionBudgetCents,
    settings: source.settingsSnapshot,
    estimate,
    brief: brief.success ? brief.data : null,
    plan: workforce.success && graph.success
      ? { workforce: workforce.data, graph: graph.data, narrativeMarkdown: typeof source.planPayload?.narrativeMarkdown === "string" ? source.planPayload.narrativeMarkdown : "" }
      : null,
    roles: source.roles.map((role) => ({ roleKey: role.roleKey, mode: role.mode, agentSlug: role.agentId ? refs.agentSlugById.get(role.agentId) ?? null : null })),
    nodes: source.nodes.map((node) => ({
      nodeKey: node.nodeKey, kind: node.kind, roleKey: node.roleKey, position: node.position,
      taskSlug: node.issueId ? refs.taskSlugByIssueId.get(node.issueId) ?? null : null, retired: node.retired,
    })),
    createdAt: source.createdAt.toISOString(),
    launchedAt: source.launchedAt?.toISOString() ?? null,
  };
}

function withPlanRoleAgents(estimate: Record<string, unknown>, map: (role: Record<string, unknown>) => Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(estimate.planRoles)) return estimate;
  return { ...estimate, planRoles: estimate.planRoles.map((role) => (role && typeof role === "object" ? map(role as Record<string, unknown>) : role)) };
}

/** Decision 17: a finished mission keeps its ending; any other arrives cancelled with the code `imported`. */
export function importedEnding(phase: string, stopCode: string | null): { phase: MissionPhase; stopCode: string | null } {
  return (MISSION_TERMINAL_PHASES as readonly string[]).includes(phase)
    ? { phase: phase as MissionPhase, stopCode }
    : { phase: "cancelled", stopCode: "imported" };
}

export interface ImportRefs {
  taskIdBySlug: ReadonlyMap<string, string>;
  agentIdBySlug: ReadonlyMap<string, string>;
  projectIdBySlug: ReadonlyMap<string, string>;
}

export interface MissionImportPlan {
  slug: string;
  parentSlug: string | null;
  title: string;
  prompt: string;
  constraints: string[];
  phase: MissionPhase;
  stopCode: string | null;
  round: number;
  goalTitle: string;
  projectId: string;
  rootIssueId: string;
  planningBudgetCents: number;
  executionBudgetCents: number | null;
  settingsSnapshot: Record<string, unknown>;
  estimate: Record<string, unknown> | null;
  brief: MissionBrief | null;
  plan: { workforce: MissionWorkforceProposal; graph: MissionGraph; narrativeMarkdown: string } | null;
  roles: Array<{ roleKey: string; mode: string; agentId: string | null }>;
  nodes: Array<{ nodeKey: string; kind: string; roleKey: string; position: number; issueId: string | null; retired: boolean }>;
  createdAt: Date;
  launchedAt: Date | null;
}

/**
 * Reads the bundle's missions section into rows to create, in an order where
 * a round comes after the round it follows. A mission whose root task or
 * project did not import is skipped with a warning.
 */
export function planMissionImport(raw: unknown, refs: ImportRefs): { missions: MissionImportPlan[]; warnings: string[] } {
  const warnings: string[] = [];
  const entries = Array.isArray(raw) ? raw : [];
  const parsed: PortableMission[] = [];
  entries.forEach((entry, index) => {
    const result = portableMissionSchema.safeParse(entry);
    if (result.success) parsed.push(result.data);
    else warnings.push(`Mission ${index + 1} in the package is not readable and was skipped.`);
  });
  const missions: MissionImportPlan[] = [];
  const planned = new Set<string>();
  // Parents first: a round's parent is planned before it, whatever the bundle's order.
  const pending = [...parsed].sort((left, right) => left.round - right.round);
  for (const mission of pending) {
    const rootIssueId = refs.taskIdBySlug.get(mission.rootTaskSlug);
    const projectId = mission.projectSlug ? refs.projectIdBySlug.get(mission.projectSlug) : undefined;
    if (!rootIssueId || !projectId) {
      warnings.push(`Mission "${mission.title}" was skipped because its ${rootIssueId ? "project" : "root task"} was not imported.`);
      continue;
    }
    const parentSlug = mission.parentSlug && planned.has(mission.parentSlug) ? mission.parentSlug : null;
    if (mission.parentSlug && !parentSlug) warnings.push(`Mission "${mission.title}" was imported without its earlier round, which was not imported.`);
    const missingAgents = mission.roles.filter((role) => role.agentSlug && !refs.agentIdBySlug.has(role.agentSlug)).length;
    if (missingAgents) warnings.push(`Mission "${mission.title}": ${missingAgents} role${missingAgents === 1 ? "'s agent was" : "s' agents were"} not imported; the role${missingAgents === 1 ? " keeps" : "s keep"} no agent.`);
    const ending = importedEnding(mission.phase, mission.stopCode);
    missions.push({
      slug: mission.slug,
      parentSlug,
      title: mission.title,
      prompt: mission.prompt,
      constraints: mission.constraints,
      ...ending,
      round: parentSlug ? mission.round : 1,
      goalTitle: mission.goalTitle ?? mission.title,
      projectId,
      rootIssueId,
      planningBudgetCents: mission.planningBudgetCents,
      executionBudgetCents: mission.executionBudgetCents,
      settingsSnapshot: mission.settings,
      estimate: mission.estimate ? withPlanRoleAgents(mission.estimate, (role) => {
        const { agentSlug, ...rest } = role;
        return { ...rest, agentId: typeof agentSlug === "string" ? refs.agentIdBySlug.get(agentSlug) ?? null : null };
      }) : null,
      brief: mission.brief,
      plan: mission.plan,
      roles: mission.roles.map((role) => ({ roleKey: role.roleKey, mode: role.mode, agentId: role.agentSlug ? refs.agentIdBySlug.get(role.agentSlug) ?? null : null })),
      nodes: mission.nodes.map((node) => ({
        nodeKey: node.nodeKey, kind: node.kind, roleKey: node.roleKey, position: node.position,
        issueId: node.taskSlug ? refs.taskIdBySlug.get(node.taskSlug) ?? null : null, retired: node.retired,
      })),
      createdAt: new Date(mission.createdAt),
      launchedAt: mission.launchedAt ? new Date(mission.launchedAt) : null,
    });
    planned.add(mission.slug);
  }
  return { missions, warnings };
}
