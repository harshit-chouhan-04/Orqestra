import type { MissionBrief, MissionNodeView } from "@paperclipai/shared";
import type { ParsedPlan } from "./documents";

export type DeliverableState = "done" | "incomplete" | "not_planned";

export interface DeliverableResult {
  key: string;
  title: string;
  description: string;
  required: boolean;
  state: DeliverableState;
  /** Titles of the specialists whose finished check covered this deliverable. Empty when no check ran. */
  checkedBy: string[];
}

export interface RequestResults {
  deliverables: DeliverableResult[];
  /** Steps that did not finish, by title. */
  unfinishedSteps: string[];
  /** Whether the plan had any check steps at all. */
  planHadChecks: boolean;
}

/**
 * What a finished (or stopped) request produced, built only from the approved
 * plan and the real step statuses. A deliverable is done when every step that
 * produces it is done. A check is claimed only when a check step that covers
 * one of those steps is itself done.
 */
export function requestResults(input: {
  brief: MissionBrief | null;
  plan: ParsedPlan | null;
  nodes: readonly MissionNodeView[];
}): RequestResults {
  const status = new Map(input.nodes.map((node) => [node.nodeKey, node.status]));
  const graph = input.plan?.graph.nodes ?? [];
  const roleTitle = new Map((input.plan?.workforce.roles ?? []).map((role) => [role.roleKey, role.title]));
  const checks = graph.filter((node) => node.kind === "verification");

  const deliverables = (input.brief?.deliverables ?? []).map((deliverable): DeliverableResult => {
    const producers = graph.filter((node) => node.producesDeliverableKeys.includes(deliverable.key));
    const state: DeliverableState = producers.length === 0
      ? "not_planned"
      : producers.every((node) => status.get(node.key) === "done") ? "done" : "incomplete";
    const producerKeys = new Set(producers.map((node) => node.key));
    const checkedBy = state === "done"
      ? [...new Set(checks
        .filter((check) => status.get(check.key) === "done" && check.verifiesNodeKeys.some((key) => producerKeys.has(key)))
        .map((check) => roleTitle.get(check.ownerRoleKey) ?? "A specialist"))]
      : [];
    return {
      key: deliverable.key,
      title: deliverable.title,
      description: deliverable.description,
      required: deliverable.required,
      state,
      checkedBy,
    };
  });

  return {
    deliverables,
    unfinishedSteps: input.nodes.filter((node) => node.status !== "done").map((node) => node.title),
    planHadChecks: checks.length > 0,
  };
}
