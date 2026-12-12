import type { MissionGraph, MissionGraphNode, MissionRole, MissionValidationIssue, MissionWorkforceProposal } from "@paperclipai/shared";

/**
 * M3 decisions 7 and 11: what a plan revision may change, and what applying it
 * does. Pure functions over plans and node task state.
 */

export interface PlanShape {
  workforce: MissionWorkforceProposal;
  graph: MissionGraph;
}

/** A node's task is done or was started: a revision keeps it unchanged. */
export function isFrozen(task: { status: string | null; startedAt: Date | null }): boolean {
  return task.status === "done" || task.startedAt !== null;
}

const sorted = (values: readonly string[] | undefined) => [...(values ?? [])].sort();

/** The fields that make up a node's task: the ones a frozen node keeps and a changed node updates. */
function taskFields(node: MissionGraphNode) {
  return {
    key: node.key,
    kind: node.kind,
    ownerRoleKey: node.ownerRoleKey,
    dependsOn: sorted(node.dependsOn),
    verifiesNodeKeys: sorted(node.verifiesNodeKeys),
    title: node.title,
    description: node.description,
    // M5: a publish node's target is part of its task.
    publish: node.publish ? `${node.publish.connectionId}/${node.publish.toolName}/${node.publish.deliverableKey}` : null,
  };
}

export function sameTask(left: MissionGraphNode, right: MissionGraphNode): boolean {
  return JSON.stringify(taskFields(left)) === JSON.stringify(taskFields(right));
}

export interface RevisionRules {
  /** Nodes of the running plan whose task is done or started. */
  frozenNodes: readonly MissionGraphNode[];
  /** Roles of the running plan that are already staffed. */
  staffedRoles: readonly MissionRole[];
  /** M6 decision 5: roles whose hire the board declined; a revision staffs their work another way. */
  declinedRoleKeys?: readonly string[];
}

/**
 * F1: each frozen node is in the revision, unchanged. F2: a staffed role the
 * revision still uses keeps its kind and staffing (the agent is already there).
 */
export function revisionIssues(workforce: MissionWorkforceProposal, graph: MissionGraph, rules: RevisionRules): MissionValidationIssue[] {
  const issues: MissionValidationIssue[] = [];
  const nodes = new Map(graph.nodes.map((node) => [node.key, node]));
  for (const frozen of rules.frozenNodes) {
    const next = nodes.get(frozen.key);
    if (!next) {
      issues.push({ code: "F1", path: "graph.nodes", message: `Node "${frozen.key}" is done or started, so the revision must keep it` });
    } else if (!sameTask(frozen, next)) {
      issues.push({ code: "F1", path: `graph.nodes[${graph.nodes.indexOf(next)}]`,
        message: `Node "${frozen.key}" is done or started, so its kind, role, dependencies, checked nodes, title, description and publish target stay as they are` });
    }
  }
  const roles = new Map(workforce.roles.map((role, index) => [role.roleKey, { role, index }]));
  for (const staffed of rules.staffedRoles) {
    const next = roles.get(staffed.roleKey);
    if (!next) continue;
    const sameStaffing = next.role.staffing.mode === staffed.staffing.mode
      && (staffed.staffing.mode !== "reuse" || (next.role.staffing.mode === "reuse" && next.role.staffing.agentId === staffed.staffing.agentId));
    if (next.role.kind !== staffed.kind || !sameStaffing) {
      issues.push({ code: "F2", path: `workforce.roles[${next.index}]`,
        message: `Role "${staffed.roleKey}" is already staffed, so its kind and staffing stay as they are` });
    }
  }
  for (const roleKey of rules.declinedRoleKeys ?? []) {
    const next = roles.get(roleKey);
    if (next) {
      issues.push({ code: "F3", path: `workforce.roles[${next.index}]`,
        message: `The board declined the hire for role "${roleKey}", so the revision gives its work to another role, a new role key, or drops it` });
    }
  }
  return issues;
}

export interface RevisionDiff {
  /** In both plans with the same task. */
  kept: string[];
  /** In both plans with a different task. */
  changed: string[];
  /** Only in the running plan. */
  removed: string[];
  /** Only in the revision. */
  added: string[];
  /** Roles only in the revision. */
  newRoles: string[];
  /** Roles only in the running plan: their agents get no new tasks. */
  droppedRoles: string[];
}

export function diffPlans(current: PlanShape, next: PlanShape): RevisionDiff {
  const before = new Map(current.graph.nodes.map((node) => [node.key, node]));
  const after = new Map(next.graph.nodes.map((node) => [node.key, node]));
  const diff: RevisionDiff = { kept: [], changed: [], removed: [], added: [], newRoles: [], droppedRoles: [] };
  for (const [key, node] of after) {
    const old = before.get(key);
    if (!old) diff.added.push(key);
    else if (sameTask(old, node)) diff.kept.push(key);
    else diff.changed.push(key);
  }
  for (const key of before.keys()) if (!after.has(key)) diff.removed.push(key);
  const rolesBefore = new Set(current.workforce.roles.map((role) => role.roleKey));
  const rolesAfter = new Set(next.workforce.roles.map((role) => role.roleKey));
  diff.newRoles = [...rolesAfter].filter((key) => !rolesBefore.has(key));
  diff.droppedRoles = [...rolesBefore].filter((key) => !rolesAfter.has(key));
  return diff;
}
