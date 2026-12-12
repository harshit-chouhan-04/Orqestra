import {
  missionGraphSchema,
  missionWorkforceProposalSchema,
  type MissionBrief,
  type MissionComplexityTier,
  type MissionEffortSize,
  type MissionGraph,
  type MissionGraphNode,
  type MissionValidationIssue,
  type MissionWorkforceProposal,
} from "@paperclipai/shared";
import { revisionIssues, type RevisionRules } from "./revision.js";
import { duplicateKeyIssues, zodIssues } from "./validation-issues.js";

/** Team size cap per tier, verifiers not counted (W4). */
export const MISSION_TEAM_SIZE_CAPS: Record<MissionComplexityTier, number> = { S: 2, M: 4, L: 7, XL: 12 };
/** Node cap per tier (G13). */
export const MISSION_NODE_CAPS: Record<MissionComplexityTier, number> = { S: 8, M: 20, L: 40, XL: 60 };
export const MISSION_MAX_GRAPH_DEPTH = 8;
export const MISSION_MAX_FAN_IN = 10;
export const MISSION_MAX_NODES_PER_WORKSTREAM = 25;
export const MISSION_MAX_WORKSTREAMS = 8;
export const MISSION_EFFORT_WEIGHTS: Record<MissionEffortSize, number> = { XS: 1, S: 2, M: 3, L: 5, XL: 8 };

export interface PlanValidationContext {
  brief: MissionBrief;
  /** Agents the proposal may reuse (company, readable, not terminated, not the Strategist). */
  reusableAgentIds: ReadonlySet<string>;
  strategistAgentId: string | null;
  /** M3: a revision of a launched mission keeps its frozen nodes and staffed roles. */
  revision?: RevisionRules;
  /** M5 decision 20: catalog skill ids a role may name. Absent: names are not checked against a catalog. */
  catalogSkillIds?: ReadonlySet<string>;
  /** M5: write tools of the company's Apps connections a publish node may call. */
  publishTools?: ReadonlyArray<{ connectionId: string; toolName: string }>;
}

export interface MissionGraphStats {
  nodeCount: number;
  depth: number;
  criticalPathEffort: number;
  maxParallel: number;
  nodesPerRole: Record<string, number>;
}

export type PlanValidation =
  | { ok: true; workforce: MissionWorkforceProposal; graph: MissionGraph; stats: MissionGraphStats }
  | { ok: false; issues: MissionValidationIssue[] };

export function validateMissionPlan(rawWorkforce: unknown, rawGraph: unknown, context: PlanValidationContext): PlanValidation {
  const workforceParse = missionWorkforceProposalSchema.safeParse(rawWorkforce);
  const graphParse = missionGraphSchema.safeParse(rawGraph);
  const schemaIssues = [
    ...(workforceParse.success ? [] : zodIssues("W0", workforceParse.error, "workforce")),
    ...(graphParse.success ? [] : zodIssues("G1", graphParse.error, "graph")),
  ];
  if (!workforceParse.success || !graphParse.success) return { ok: false, issues: schemaIssues };
  const workforce = workforceParse.data;
  const graph = graphParse.data;
  const issues = [
    ...workforceIssues(workforce, context),
    ...graphIssues(workforce, graph, context.brief),
    ...publishIssues(graph, context),
    ...(context.revision ? revisionIssues(workforce, graph, context.revision) : []),
  ];
  return issues.length ? { ok: false, issues } : { ok: true, workforce, graph, stats: graphStats(graph) };
}

function workforceIssues(workforce: MissionWorkforceProposal, context: PlanValidationContext): MissionValidationIssue[] {
  const issues: MissionValidationIssue[] = [];
  const roles = workforce.roles;
  issues.push(...duplicateKeyIssues("W0", "workforce.roles", roles.map((role) => role.roleKey)));
  const byKey = new Map(roles.map((role) => [role.roleKey, role]));

  // W1: exactly one lead, and the lead reports to no one.
  const leads = roles.filter((role) => role.kind === "lead");
  if (leads.length !== 1) {
    issues.push({ code: "W1", path: "workforce.roles", message: `Exactly one lead role is required (got ${leads.length})` });
  }

  // W2: a verifier exists when any criterion needs independent review.
  const needsVerifier = context.brief.acceptanceCriteria.some((criterion) => criterion.verification === "independent_review");
  if (needsVerifier && !roles.some((role) => role.kind === "verifier")) {
    issues.push({ code: "W2", path: "workforce.roles",
      message: "An acceptance criterion requires independent_review, so a verifier role is required" });
  }

  // W3: reportsTo resolves, the lead is the only root, and every chain reaches it.
  roles.forEach((role, index) => {
    const path = `workforce.roles[${index}].reportsToRoleKey`;
    if (role.kind === "lead") {
      if (role.reportsToRoleKey !== null) issues.push({ code: "W3", path, message: "The lead must not report to another role" });
      return;
    }
    if (role.reportsToRoleKey === null) {
      issues.push({ code: "W3", path, message: `Role "${role.roleKey}" must report to another role` });
      return;
    }
    if (!byKey.has(role.reportsToRoleKey) || role.reportsToRoleKey === role.roleKey) {
      issues.push({ code: "W3", path, message: `Unknown reportsToRoleKey "${role.reportsToRoleKey}"` });
      return;
    }
    const seen = new Set<string>([role.roleKey]);
    let current = byKey.get(role.reportsToRoleKey);
    while (current && current.reportsToRoleKey !== null) {
      if (seen.has(current.roleKey)) {
        issues.push({ code: "W3", path, message: `Reporting chain from "${role.roleKey}" contains a cycle` });
        return;
      }
      seen.add(current.roleKey);
      current = byKey.get(current.reportsToRoleKey);
    }
    if (!current || current.kind !== "lead") {
      issues.push({ code: "W3", path, message: `Reporting chain from "${role.roleKey}" does not reach the lead` });
    }
  });

  // W4: team size by tier, verifiers not counted.
  const cap = MISSION_TEAM_SIZE_CAPS[context.brief.complexityTier];
  const teamSize = roles.filter((role) => role.kind !== "verifier").length;
  if (teamSize > cap) {
    issues.push({ code: "W4", path: "workforce.roles",
      message: `Tier ${context.brief.complexityTier} allows ${cap} non-verifier roles (got ${teamSize})` });
  }

  // W5: a reused agent is eligible and is never the Strategist.
  roles.forEach((role, index) => {
    if (role.staffing.mode !== "reuse") return;
    const path = `workforce.roles[${index}].staffing.agentId`;
    if (role.staffing.agentId === context.strategistAgentId) {
      issues.push({ code: "W5", path, message: "The Strategist cannot be staffed into a mission role" });
    } else if (!context.reusableAgentIds.has(role.staffing.agentId)) {
      issues.push({ code: "W5", path, message: "The agent is not in the capability snapshot or is not eligible" });
    }
  });

  // W8 (M5 decision 20): a role names catalog skills that exist, each once.
  roles.forEach((role, index) => {
    role.skills.forEach((skill, skillIndex) => {
      const path = `workforce.roles[${index}].skills[${skillIndex}]`;
      if (role.skills.indexOf(skill) !== skillIndex) issues.push({ code: "W8", path, message: `Skill "${skill}" is listed twice` });
      else if (context.catalogSkillIds && !context.catalogSkillIds.has(skill)) issues.push({ code: "W8", path, message: `Unknown catalog skill "${skill}"` });
    });
  });

  // W6: one agent is never both a producer-side role and a verifier.
  const verifierAgents = new Set(roles.filter((role) => role.kind === "verifier" && role.staffing.mode === "reuse")
    .map((role) => (role.staffing as { agentId: string }).agentId));
  roles.forEach((role, index) => {
    if (role.kind === "verifier" || role.staffing.mode !== "reuse") return;
    if (verifierAgents.has(role.staffing.agentId)) {
      issues.push({ code: "W6", path: `workforce.roles[${index}].staffing.agentId`,
        message: "The same agent cannot hold both a verifier role and a producing role" });
    }
  });
  return issues;
}

function graphIssues(workforce: MissionWorkforceProposal, graph: MissionGraph, brief: MissionBrief): MissionValidationIssue[] {
  const issues: MissionValidationIssue[] = [];
  const nodes = graph.nodes;
  const roles = new Map(workforce.roles.map((role) => [role.roleKey, role]));
  const at = (index: number, field?: string) => `graph.nodes[${index}]${field ? `.${field}` : ""}`;

  // G2: unique node keys.
  issues.push(...duplicateKeyIssues("G2", "graph.nodes", nodes.map((node) => node.key)));
  const indexByKey = new Map<string, number>();
  nodes.forEach((node, index) => { if (!indexByKey.has(node.key)) indexByKey.set(node.key, index); });
  const deliverables = new Map(brief.deliverables.map((deliverable) => [deliverable.key, deliverable]));
  const criteria = new Map(brief.acceptanceCriteria.map((criterion) => [criterion.key, criterion]));

  nodes.forEach((node, index) => {
    // G3 + G4: references resolve, no self-reference, dependencies point backwards.
    node.dependsOn.forEach((dependency, depIndex) => {
      const target = indexByKey.get(dependency);
      if (target === undefined) issues.push({ code: "G3", path: at(index, `dependsOn[${depIndex}]`), message: `Unknown node "${dependency}"` });
      else if (dependency === node.key) issues.push({ code: "G3", path: at(index, `dependsOn[${depIndex}]`), message: "A node cannot depend on itself" });
      else if (target > index) issues.push({ code: "G4", path: at(index, `dependsOn[${depIndex}]`),
        message: `"${dependency}" must appear before "${node.key}" (list nodes in dependency order)` });
    });
    node.verifiesNodeKeys.forEach((key, keyIndex) => {
      if (!indexByKey.has(key) || key === node.key) issues.push({ code: "G3", path: at(index, `verifiesNodeKeys[${keyIndex}]`), message: `Unknown node "${key}"` });
    });
    node.producesDeliverableKeys.forEach((key, keyIndex) => {
      if (!deliverables.has(key)) issues.push({ code: "G3", path: at(index, `producesDeliverableKeys[${keyIndex}]`), message: `Unknown deliverable "${key}"` });
    });
    node.acceptanceCriteriaKeys.forEach((key, keyIndex) => {
      if (!criteria.has(key)) issues.push({ code: "G3", path: at(index, `acceptanceCriteriaKeys[${keyIndex}]`), message: `Unknown acceptance criterion "${key}"` });
    });
    // G6: the owner role exists.
    if (!roles.has(node.ownerRoleKey)) issues.push({ code: "G6", path: at(index, "ownerRoleKey"), message: `Unknown role "${node.ownerRoleKey}"` });
    // G10: verification nodes verify production work and produce nothing.
    if (node.kind === "verification") {
      if (node.producesDeliverableKeys.length) issues.push({ code: "G10", path: at(index, "producesDeliverableKeys"), message: "A verification node cannot produce deliverables" });
      if (!node.verifiesNodeKeys.length) issues.push({ code: "G10", path: at(index, "verifiesNodeKeys"), message: "A verification node must name the nodes it verifies" });
      node.verifiesNodeKeys.forEach((key, keyIndex) => {
        const target = indexByKey.get(key);
        if (target !== undefined && nodes[target]!.kind !== "production") {
          issues.push({ code: "G10", path: at(index, `verifiesNodeKeys[${keyIndex}]`), message: `"${key}" is not a production node` });
        }
      });
    } else if (node.verifiesNodeKeys.length) {
      issues.push({ code: "G10", path: at(index, "verifiesNodeKeys"), message: "Only verification nodes may verify other nodes" });
    }
    if (node.kind === "coordination" && node.producesDeliverableKeys.length) {
      issues.push({ code: "G8", path: at(index, "producesDeliverableKeys"), message: "Only production nodes produce deliverables" });
    }
  });

  // G5: acyclic (Kahn). G4 already forbids forward edges; this reports any cycle G4 missed.
  const cycle = findCycle(nodes, indexByKey);
  if (cycle) issues.push({ code: "G5", path: "graph.nodes", message: `Dependency cycle: ${cycle.join(" -> ")}` });

  // G7 / W7: every role owns at least one node.
  const owned = new Set(nodes.map((node) => node.ownerRoleKey));
  workforce.roles.forEach((role, index) => {
    if (!owned.has(role.roleKey)) issues.push({ code: "G7", path: `workforce.roles[${index}]`, message: `Role "${role.roleKey}" owns no node` });
  });

  // G8: each required deliverable is produced by a production node.
  const produced = new Set(nodes.filter((node) => node.kind === "production").flatMap((node) => node.producesDeliverableKeys));
  brief.deliverables.forEach((deliverable) => {
    if (deliverable.required && !produced.has(deliverable.key)) {
      issues.push({ code: "G8", path: "graph.nodes", message: `No production node produces required deliverable "${deliverable.key}"` });
    }
  });

  // G9: every criterion is referenced; independent review is done by a verification node.
  const referenced = new Set(nodes.flatMap((node) => node.acceptanceCriteriaKeys));
  const verifiedCriteria = new Set(nodes.filter((node) => node.kind === "verification").flatMap((node) => node.acceptanceCriteriaKeys));
  brief.acceptanceCriteria.forEach((criterion) => {
    if (!referenced.has(criterion.key)) {
      issues.push({ code: "G9", path: "graph.nodes", message: `Acceptance criterion "${criterion.key}" is not referenced by any node` });
    } else if (criterion.verification === "independent_review" && !verifiedCriteria.has(criterion.key)) {
      issues.push({ code: "G9", path: "graph.nodes", message: `Criterion "${criterion.key}" needs a verification node` });
    }
  });

  if (!cycle) {
    const ancestors = ancestorSets(nodes, indexByKey);
    nodes.forEach((node, index) => {
      if (node.kind !== "verification") return;
      const owner = roles.get(node.ownerRoleKey);
      // G12: a verifier role owns the check and owns none of the checked work.
      if (owner && owner.kind !== "verifier") issues.push({ code: "G12", path: at(index, "ownerRoleKey"), message: "A verification node must be owned by a verifier role" });
      node.verifiesNodeKeys.forEach((key, keyIndex) => {
        const target = indexByKey.get(key);
        if (target === undefined) return;
        // G11: the check runs after everything it verifies.
        if (!ancestors[index]!.has(key)) issues.push({ code: "G11", path: at(index, `verifiesNodeKeys[${keyIndex}]`), message: `"${node.key}" must depend (directly or transitively) on "${key}"` });
        if (nodes[target]!.ownerRoleKey === node.ownerRoleKey) issues.push({ code: "G12", path: at(index, `verifiesNodeKeys[${keyIndex}]`), message: "A role cannot verify its own work" });
      });
    });
  }

  // G13: tier caps on size, depth and fan-in.
  const cap = MISSION_NODE_CAPS[brief.complexityTier];
  if (nodes.length > cap) issues.push({ code: "G13", path: "graph.nodes", message: `Tier ${brief.complexityTier} allows ${cap} nodes (got ${nodes.length})` });
  if (!cycle) {
    const depth = graphStats(graph).depth;
    if (depth > MISSION_MAX_GRAPH_DEPTH) issues.push({ code: "G13", path: "graph.nodes", message: `The longest dependency chain is ${depth} nodes; the limit is ${MISSION_MAX_GRAPH_DEPTH}` });
  }
  nodes.forEach((node, index) => {
    if (node.dependsOn.length > MISSION_MAX_FAN_IN) issues.push({ code: "G13", path: at(index, "dependsOn"), message: `At most ${MISSION_MAX_FAN_IN} dependencies` });
  });

  // G14: workstream bounds.
  const perWorkstream = new Map<string, number>();
  for (const node of nodes) perWorkstream.set(node.workstream, (perWorkstream.get(node.workstream) ?? 0) + 1);
  if (perWorkstream.size > MISSION_MAX_WORKSTREAMS) issues.push({ code: "G14", path: "graph.nodes", message: `At most ${MISSION_MAX_WORKSTREAMS} workstreams (got ${perWorkstream.size})` });
  for (const [workstream, count] of perWorkstream) {
    if (count > MISSION_MAX_NODES_PER_WORKSTREAM) issues.push({ code: "G14", path: "graph.nodes", message: `Workstream "${workstream}" has ${count} nodes; the limit is ${MISSION_MAX_NODES_PER_WORKSTREAM}` });
  }

  // G15: a production node produces a deliverable or feeds another node.
  const dependedOn = new Set(nodes.flatMap((node) => [...node.dependsOn, ...node.verifiesNodeKeys]));
  nodes.forEach((node, index) => {
    if (node.kind === "production" && !node.producesDeliverableKeys.length && !dependedOn.has(node.key)) {
      issues.push({ code: "G15", path: at(index), message: `Production node "${node.key}" produces nothing and nothing depends on it` });
    }
  });
  return issues;
}

/**
 * G16 (M5 decision 12): a publish node names an available write tool and a
 * deliverable that a node before it produces, and produces nothing itself.
 */
function publishIssues(graph: MissionGraph, context: PlanValidationContext): MissionValidationIssue[] {
  const issues: MissionValidationIssue[] = [];
  const nodes = graph.nodes;
  const at = (index: number, field: string) => `graph.nodes[${index}].${field}`;
  const indexByKey = new Map<string, number>();
  nodes.forEach((node, index) => { if (!indexByKey.has(node.key)) indexByKey.set(node.key, index); });
  const tools = context.publishTools ?? [];
  const ancestors = findCycle(nodes, indexByKey) ? null : ancestorSets(nodes, indexByKey);
  nodes.forEach((node, index) => {
    if (node.kind !== "publish") {
      if (node.publish) issues.push({ code: "G16", path: at(index, "publish"), message: "Only publish nodes may publish" });
      return;
    }
    if (!node.publish) {
      issues.push({ code: "G16", path: at(index, "publish"), message: "A publish node must name its connection, tool and deliverable" });
      return;
    }
    const { connectionId, toolName, deliverableKey } = node.publish;
    if (node.producesDeliverableKeys.length) {
      issues.push({ code: "G16", path: at(index, "producesDeliverableKeys"), message: "A publish node sends a deliverable; it produces none" });
    }
    if (!tools.some((tool) => tool.connectionId === connectionId && tool.toolName === toolName)) {
      issues.push({ code: "G16", path: at(index, "publish"), message: `The connection ${connectionId} has no write tool "${toolName}" available to publish with` });
    }
    const producers = nodes.filter((entry) => entry.producesDeliverableKeys.includes(deliverableKey)).map((entry) => entry.key);
    if (ancestors && !producers.some((key) => ancestors[index]!.has(key))) {
      issues.push({ code: "G16", path: at(index, "publish.deliverableKey"),
        message: `"${node.key}" must depend (directly or transitively) on a node that produces "${deliverableKey}"` });
    }
  });
  return issues;
}

function findCycle(nodes: readonly MissionGraphNode[], indexByKey: Map<string, number>): string[] | null {
  const indegree = nodes.map(() => 0);
  const dependents = nodes.map(() => [] as number[]);
  nodes.forEach((node, index) => {
    for (const dependency of new Set(node.dependsOn)) {
      const target = indexByKey.get(dependency);
      if (target === undefined || target === index) continue;
      indegree[index]! += 1;
      dependents[target]!.push(index);
    }
  });
  const queue = indegree.flatMap((degree, index) => (degree === 0 ? [index] : []));
  let visited = 0;
  while (queue.length) {
    const index = queue.shift()!;
    visited += 1;
    for (const next of dependents[index]!) if (--indegree[next]! === 0) queue.push(next);
  }
  if (visited === nodes.length) return null;
  // Walk dependencies among the remaining nodes until one repeats.
  let current = indegree.findIndex((degree) => degree > 0);
  const path: number[] = [];
  const position = new Map<number, number>();
  while (!position.has(current)) {
    position.set(current, path.length);
    path.push(current);
    current = nodes[current]!.dependsOn.map((key) => indexByKey.get(key)).find(
      (target): target is number => target !== undefined && indegree[target]! > 0,
    ) ?? current;
  }
  return path.slice(position.get(current)).concat(current).map((index) => nodes[index]!.key);
}

function ancestorSets(nodes: readonly MissionGraphNode[], indexByKey: Map<string, number>): Array<Set<string>> {
  const result: Array<Set<string>> = [];
  const order = topologicalOrder(nodes, indexByKey);
  const sets = new Map<number, Set<string>>();
  for (const index of order) {
    const set = new Set<string>();
    for (const dependency of nodes[index]!.dependsOn) {
      const target = indexByKey.get(dependency);
      if (target === undefined) continue;
      set.add(dependency);
      for (const key of sets.get(target) ?? []) set.add(key);
    }
    sets.set(index, set);
  }
  nodes.forEach((_, index) => { result[index] = sets.get(index) ?? new Set(); });
  return result;
}

function topologicalOrder(nodes: readonly MissionGraphNode[], indexByKey: Map<string, number>): number[] {
  const visited = new Set<number>();
  const order: number[] = [];
  const visit = (index: number) => {
    if (visited.has(index)) return;
    visited.add(index);
    for (const dependency of nodes[index]!.dependsOn) {
      const target = indexByKey.get(dependency);
      if (target !== undefined && target !== index) visit(target);
    }
    order.push(index);
  };
  nodes.forEach((_, index) => visit(index));
  return order;
}

/** Depth, weighted critical path and widest level of an acyclic graph. */
export function graphStats(graph: MissionGraph): MissionGraphStats {
  const nodes = graph.nodes;
  const indexByKey = new Map(nodes.map((node, index) => [node.key, index]));
  const level = new Map<number, number>();
  const pathEffort = new Map<number, number>();
  for (const index of topologicalOrder(nodes, indexByKey)) {
    let maxLevel = 0;
    let maxEffort = 0;
    for (const dependency of nodes[index]!.dependsOn) {
      const target = indexByKey.get(dependency);
      if (target === undefined || target === index) continue;
      maxLevel = Math.max(maxLevel, level.get(target) ?? 0);
      maxEffort = Math.max(maxEffort, pathEffort.get(target) ?? 0);
    }
    level.set(index, maxLevel + 1);
    pathEffort.set(index, maxEffort + MISSION_EFFORT_WEIGHTS[nodes[index]!.effort]);
  }
  const width = new Map<number, number>();
  for (const value of level.values()) width.set(value, (width.get(value) ?? 0) + 1);
  const nodesPerRole: Record<string, number> = {};
  for (const node of nodes) nodesPerRole[node.ownerRoleKey] = (nodesPerRole[node.ownerRoleKey] ?? 0) + 1;
  return {
    nodeCount: nodes.length,
    depth: Math.max(0, ...level.values()),
    criticalPathEffort: Math.max(0, ...pathEffort.values()),
    maxParallel: Math.max(0, ...width.values()),
    nodesPerRole,
  };
}
