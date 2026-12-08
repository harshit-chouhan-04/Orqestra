import type {
  MissionBrief,
  MissionEstimate,
  MissionGraph,
  MissionResolvedModel,
  MissionWorkforceProposal,
} from "@paperclipai/shared";
import { MISSION_DATA_FENCE } from "@paperclipai/shared";
import { describeEstimate } from "./estimator.js";
import type { MissionGraphStats } from "./plan-validator.js";

/**
 * JSON with object keys sorted at every depth, so equal content always yields
 * the same bytes (and the same hash). Arrays keep their order: order carries
 * meaning in briefs and graphs.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
      .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]));
  }
  return value;
}

export { MISSION_DATA_FENCE };

/** Proposal text is agent output: keep it from opening Markdown structure. */
function inline(text: string): string {
  return text.replace(/\s+/g, " ").replace(/([\\`*_[\]<>|#])/g, "\\$1").trim();
}

function dataBlock(kind: "brief" | "plan", payload: unknown): string {
  // A fence longer than any backtick run in the payload cannot be closed early.
  const json = canonicalJson({ kind, payload });
  const longest = Math.max(0, ...(json.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${MISSION_DATA_FENCE}\n${json}\n${fence}`;
}

const list = (items: readonly string[], empty = "_None._") =>
  items.length ? items.map((item) => `- ${inline(item)}`).join("\n") : empty;

/** The `brief` document body. The fenced block is the machine-readable source. */
export function renderBriefDocument(brief: MissionBrief): string {
  const sections = [
    "# Mission brief",
    `**Objective:** ${inline(brief.objective)}`,
    `**Outcome:** ${inline(brief.outcomeSummary)}`,
    `**Work type:** ${brief.workType}${brief.secondaryWorkTypes.length ? ` (also ${brief.secondaryWorkTypes.join(", ")})` : ""} · **Complexity:** ${brief.complexityTier} — ${inline(brief.complexityRationale)}`,
    "## Deliverables",
    list(brief.deliverables.map((entry) => `${entry.title} (${entry.kind}${entry.required ? "" : ", optional"}): ${entry.description}`)),
    "## Requirements",
    list(brief.requirements.map((entry) => `[${entry.priority}${entry.source === "inferred" ? ", inferred" : ""}] ${entry.text}`)),
    "## Constraints",
    list(brief.constraints.map((entry) => `[${entry.kind}] ${entry.text}`)),
    "## Acceptance criteria",
    list(brief.acceptanceCriteria.map((entry) => `${entry.text} — ${entry.verification.replace(/_/g, " ")}: ${entry.method}`)),
    "## Assumptions",
    list(brief.assumptions),
    "## Open questions",
    list(brief.ambiguities.map((entry) =>
      `${entry.blocking ? "[blocking] " : ""}${entry.question}${entry.defaultAssumption ? ` (assuming: ${entry.defaultAssumption})` : ""}`)),
    "## Out of scope",
    list(brief.outOfScope),
    dataBlock("brief", brief),
  ];
  return `${sections.join("\n\n")}\n`;
}

export interface PlanRenderRole {
  roleKey: string;
  resolved: MissionResolvedModel | null;
}

/** The `plan` document body: workforce, graph, estimate, and the data block. */
export function renderPlanDocument(input: {
  workforce: MissionWorkforceProposal;
  graph: MissionGraph;
  stats: MissionGraphStats;
  estimate: MissionEstimate;
  roles: readonly PlanRenderRole[];
}): string {
  const resolved = new Map(input.roles.map((role) => [role.roleKey, role.resolved]));
  const titles = new Map(input.workforce.roles.map((role) => [role.roleKey, role.title]));
  const roleRows = input.workforce.roles.map((role) => {
    const model = resolved.get(role.roleKey);
    const staffing = role.staffing.mode === "reuse" ? "reuse existing agent" : "new hire (not hired until execution)";
    return `| ${inline(role.title)} | ${role.kind} | ${role.modelTier} | ${model ? `${model.adapterType} / ${inline(model.model)}` : "no eligible model"} | ${staffing} |`;
  });
  const nodeRows = input.graph.nodes.map((node) =>
    `| ${node.key} | ${inline(node.title)} | ${node.kind} | ${inline(titles.get(node.ownerRoleKey) ?? node.ownerRoleKey)} | ${node.effort} | ${node.dependsOn.join(", ") || "—"} |`);
  const sections = [
    "# Mission plan",
    "Approving this plan records it. Nothing is hired or executed in this phase.",
    "## Workforce",
    ["| Role | Kind | Tier | Model | Staffing |", "| --- | --- | --- | --- | --- |", ...roleRows].join("\n"),
    "## Tasks",
    `${input.stats.nodeCount} tasks · longest chain ${input.stats.depth} · up to ${input.stats.maxParallel} in parallel`,
    ["| Key | Task | Kind | Owner | Effort | Depends on |", "| --- | --- | --- | --- | --- | --- |", ...nodeRows].join("\n"),
    "## Cost estimate",
    inline(describeEstimate(input.estimate)),
    input.estimate.capCheck
      ? `Execution budget cap $${(input.estimate.capCheck.capCents / 100).toFixed(2)}: ${input.estimate.capCheck.withinCap ? "within" : "over"} the cap${input.estimate.capCheck.pricedPortionOnly ? " (priced portion only)" : ""}.`
      : "No execution budget cap was set.",
    dataBlock("plan", { workforce: input.workforce, graph: input.graph, estimate: input.estimate, roles: input.roles }),
  ];
  return `${sections.join("\n\n")}\n`;
}

/** Reads the data block back out of a rendered document, or null. */
export function extractMissionData(body: string): { kind: string; payload: unknown } | null {
  const match = new RegExp("^(`{3,})" + MISSION_DATA_FENCE + "\\n([\\s\\S]*?)\\n\\1$", "m").exec(body);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[2]!) as { kind?: unknown; payload?: unknown };
    return typeof parsed.kind === "string" ? { kind: parsed.kind, payload: parsed.payload } : null;
  } catch {
    return null;
  }
}
