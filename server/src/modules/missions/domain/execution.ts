import type {
  MissionBrief,
  MissionDeliverableView,
  MissionGraph,
  MissionGraphNode,
  MissionRole,
  MissionWorkforceProposal,
} from "@paperclipai/shared";

/** The keys a node waits for: its dependencies and the nodes it verifies. */
export function nodeBlockerKeys(node: Pick<MissionGraphNode, "dependsOn" | "verifiesNodeKeys">): string[] {
  return [...new Set([...node.dependsOn, ...node.verifiesNodeKeys])];
}

/**
 * Orders the nodes so every blocker comes before the nodes it blocks (Kahn's
 * algorithm, ties broken by plan order). The plan validator already refused
 * cycles and unknown keys, so every node is returned.
 */
export function orderNodes(graph: MissionGraph): MissionGraphNode[] {
  const index = new Map(graph.nodes.map((node, position) => [node.key, position]));
  const remaining = new Map(graph.nodes.map((node) => [node.key, new Set(nodeBlockerKeys(node).filter((key) => index.has(key)))]));
  const ordered: MissionGraphNode[] = [];
  while (remaining.size) {
    const ready = [...remaining.entries()].filter(([, blockers]) => blockers.size === 0).map(([key]) => key)
      .sort((left, right) => index.get(left)! - index.get(right)!);
    if (!ready.length) throw new Error("The mission graph has a cycle");
    for (const key of ready) {
      remaining.delete(key);
      ordered.push(graph.nodes[index.get(key)!]!);
      for (const blockers of remaining.values()) blockers.delete(key);
    }
  }
  return ordered;
}

export function nodeIssueTitle(node: MissionGraphNode): string {
  return node.title.slice(0, 200);
}

/** The task description an agent reads: the node, what it must satisfy, and where it fits. */
export function nodeIssueDescription(input: {
  missionTitle: string;
  node: MissionGraphNode;
  brief: MissionBrief | null;
  role: MissionRole | null;
  /** M5: the tool a publish node calls, as the capability snapshot named it. */
  publishTool?: { connectionName: string; toolName: string; title: string | null } | null;
}): string {
  const { node, brief, role } = input;
  const criteria = brief
    ? brief.acceptanceCriteria.filter((criterion) => node.acceptanceCriteriaKeys.includes(criterion.key))
    : [];
  const deliverables = brief
    ? brief.deliverables.filter((deliverable) => node.producesDeliverableKeys.includes(deliverable.key))
    : [];
  const lines = [
    `Part of the mission **${input.missionTitle}**.`,
    "",
    node.description,
    "",
  ];
  if (deliverables.length) {
    lines.push("## Deliverables", "");
    for (const deliverable of deliverables) lines.push(`- **${deliverable.title}** (${deliverable.kind}): ${deliverable.description}`);
    lines.push("");
    // M5 decision 9: outputs name their deliverable, so the results group them.
    lines.push("## How to hand in", "");
    for (const deliverable of deliverables) {
      lines.push(
        `- **${deliverable.title}:** write a document with the key \`${deliverable.key}\` on this task, or record a work product`
          + ` (a link, or a file you attached) with \`"deliverableKey": "${deliverable.key}"\` in its metadata.`
          + " For a file, also put the attachment's id in `attachmentId`.",
      );
    }
    lines.push("");
  }
  if (criteria.length) {
    lines.push("## Acceptance criteria", "");
    for (const criterion of criteria) lines.push(`- ${criterion.text} — check: ${criterion.method}`);
    lines.push("");
  }
  if (node.kind === "publish" && node.publish) {
    const { toolName, deliverableKey } = node.publish;
    const deliverable = brief?.deliverables.find((entry) => entry.key === deliverableKey);
    const connection = input.publishTool?.connectionName ?? node.publish.connectionId;
    lines.push(
      "## How to publish",
      "",
      `Send the deliverable **${deliverable?.title ?? deliverableKey}** (\`${deliverableKey}\`), as the tasks this task is blocked by produced it,`
        + ` with the tool \`${toolName}\` of the Apps connection **${connection}**.`,
      "A person confirms the call before anything is sent. Wait for their answer; if they decline, mark this task `blocked` and say why.",
      `When it succeeds, record a work product with the published URL and \`"deliverableKey": "${deliverableKey}"\` in its metadata, then mark this task \`done\`.`,
      "",
    );
  }
  if (node.kind === "verification") {
    lines.push(
      "## How to finish",
      "",
      "Check the work of the tasks this task is blocked by against the criteria above.",
      "- If it meets them, mark this task `done` and say what you checked.",
      "- If it does not, mark this task `blocked` and explain what is missing. A person will review it.",
      "",
    );
  }
  if (role) lines.push(`_Role: ${role.title}. Effort: ${node.effort}._`);
  return lines.join("\n").trim();
}

/** The managed instructions bundle of an agent hired for a mission role. */
export function roleInstructions(input: { missionTitle: string; role: MissionRole; brief: MissionBrief | null }): string {
  const { role, brief } = input;
  const lines = [
    `# ${role.title}`,
    "",
    `You were hired for the mission **${input.missionTitle}**.`,
    "",
    "## Responsibilities",
    "",
    ...role.responsibilities.map((item) => `- ${item}`),
    "",
    "## Capabilities",
    "",
    ...role.capabilities.map((item) => `- ${item}`),
    "",
  ];
  if (brief) {
    lines.push("## Mission brief", "", brief.objective, "", brief.outcomeSummary, "");
    if (brief.constraints.length) {
      lines.push("### Constraints", "", ...brief.constraints.map((constraint) => `- ${constraint.text}`), "");
    }
    if (brief.outOfScope.length) {
      lines.push("### Out of scope", "", ...brief.outOfScope.map((item) => `- ${item}`), "");
    }
  }
  lines.push(
    "## How you work",
    "",
    "- Work only on tasks assigned to you. Check a task out before you work on it.",
    "- Mark a task `done` when its acceptance criteria are met, or `blocked` with a comment that says what you need.",
    "- Do not create tasks for other agents or change the mission's plan.",
  );
  return `${lines.join("\n").trim()}\n`;
}

export function hiredAgentName(role: MissionRole): string {
  return role.title.slice(0, 80);
}

// ---------------------------------------------------------------------------
// Credentials of a hired role
// ---------------------------------------------------------------------------

const SECRET_KEY_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;

export type CredentialCopy =
  | { ok: true; env: Record<string, unknown> }
  | { ok: false; reason: "user_secret" | "inline_secret"; key: string };

/**
 * The env bindings a hired agent may take from the agent its model was seen
 * on: company secret references and plain values whose key is not secret.
 * A person's own secret (`user_secret_ref`) or an inline key is never copied
 * to another agent, so such a source is not eligible.
 */
export function copyCredentialEnv(raw: unknown): CredentialCopy {
  const env: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: true, env };
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const binding = value as Record<string, unknown>;
      if (binding.type === "secret_ref") {
        env[key] = { ...binding };
        continue;
      }
      if (binding.type === "user_secret_ref") return { ok: false, reason: "user_secret", key };
      if (binding.type === "plain") {
        if (SECRET_KEY_PATTERN.test(key)) return { ok: false, reason: "inline_secret", key };
        env[key] = { ...binding };
        continue;
      }
      return { ok: false, reason: "inline_secret", key };
    }
    if (typeof value === "string") {
      if (SECRET_KEY_PATTERN.test(key)) return { ok: false, reason: "inline_secret", key };
      env[key] = value;
    }
  }
  return { ok: true, env };
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export interface ReportNode {
  nodeKey: string;
  title: string;
  kind: string;
  identifier: string | null;
  issueId: string;
  status: string;
}

/** The `report` document written on the root task when every node is done. */
export function renderMissionReport(input: {
  missionTitle: string;
  workforce: MissionWorkforceProposal;
  graph: MissionGraph;
  brief: MissionBrief | null;
  nodes: ReportNode[];
  /** M5 decision 10: each deliverable with the outputs its producing tasks linked. */
  deliverables: MissionDeliverableView[];
  execution: { budgetCents: number; spentCents: string; includesUnpricedUsage: boolean; accountingPending: boolean };
}): string {
  const byKey = new Map(input.nodes.map((node) => [node.nodeKey, node]));
  const link = (node: ReportNode | undefined) => node ? (node.identifier ?? node.title) : "missing task";
  const lines = [`# Mission report: ${input.missionTitle}`, "", "Every task of the approved plan is done.", ""];

  lines.push("## Deliverables", "");
  if (!input.deliverables.length) lines.push("- No deliverables were listed in the brief.");
  for (const deliverable of input.deliverables) {
    const producers = input.graph.nodes.filter((node) => node.producesDeliverableKeys.includes(deliverable.key));
    if (!deliverable.outputs.length) {
      lines.push(`- **${deliverable.title}** (${deliverable.kind}): ${deliverable.required ? "missing. No task linked an output to it." : "not produced."}`);
      continue;
    }
    lines.push(`- **${deliverable.title}** (${deliverable.kind}), from ${producers.map((node) => link(byKey.get(node.key))).join(", ")}:`);
    for (const output of deliverable.outputs) {
      if (output.type === "document") lines.push(`  - ${output.title ?? output.key} (document \`${output.key}\`)`);
      else if (output.type === "file") lines.push(`  - ${output.title} (file ${output.filename ?? "attached"})`);
      else lines.push(`  - ${output.url ? `[${output.title}](${output.url})` : output.title}`);
    }
  }
  lines.push("");

  const verifications = input.graph.nodes.filter((node) => node.kind === "verification");
  lines.push("## Verification", "");
  if (!verifications.length) lines.push("- The plan had no verification tasks.");
  for (const node of verifications) {
    const verified = node.verifiesNodeKeys.map((key) => link(byKey.get(key))).join(", ");
    lines.push(`- ${link(byKey.get(node.key))} checked ${verified || "the listed work"}: ${byKey.get(node.key)?.status ?? "unknown"}`);
  }
  lines.push("");

  lines.push("## Tasks", "");
  for (const node of input.nodes) lines.push(`- ${link(node)} — ${node.title} (${node.kind}): ${node.status}`);
  lines.push("");

  const spent = (Math.round(Number(input.execution.spentCents)) / 100).toFixed(2);
  const budget = (input.execution.budgetCents / 100).toFixed(2);
  lines.push("## Execution spend", "", `- $${spent} of the $${budget} execution budget (priced usage only).`);
  if (input.execution.includesUnpricedUsage) lines.push("- Some usage could not be priced, so the real cost is higher.");
  if (input.execution.accountingPending) lines.push("- Some runs are still being accounted; the final figure may change.");
  lines.push("- Subscription runs report no cost and are not included.");
  return `${lines.join("\n").trim()}\n`;
}
