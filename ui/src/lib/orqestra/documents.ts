import {
  MISSION_DATA_FENCE,
  missionBriefSchema,
  missionGraphSchema,
  missionWorkforceProposalSchema,
  type MissionBrief,
  type MissionGraph,
  type MissionWorkforceProposal,
} from "@paperclipai/shared";

/**
 * Mission documents (brief, plan) end with a fenced JSON block that carries the
 * validated proposal. Reading it back gives the plain-language pages the real
 * brief and plan, never a paraphrase.
 */
export function extractMissionData(body: string | null | undefined): { kind: string; payload: unknown } | null {
  if (!body) return null;
  const match = new RegExp("^(`{3,})" + MISSION_DATA_FENCE + "\\n([\\s\\S]*?)\\n\\1$", "m").exec(body);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[2]!) as { kind?: unknown; payload?: unknown };
    return typeof parsed.kind === "string" ? { kind: parsed.kind, payload: parsed.payload } : null;
  } catch {
    return null;
  }
}

export function parseBriefDocument(body: string | null | undefined): MissionBrief | null {
  const data = extractMissionData(body);
  if (data?.kind !== "brief") return null;
  const parsed = missionBriefSchema.safeParse(data.payload);
  return parsed.success ? parsed.data : null;
}

export interface ParsedPlan {
  workforce: MissionWorkforceProposal;
  graph: MissionGraph;
}

export function parsePlanDocument(body: string | null | undefined): ParsedPlan | null {
  const data = extractMissionData(body);
  if (data?.kind !== "plan" || !data.payload || typeof data.payload !== "object") return null;
  const payload = data.payload as { workforce?: unknown; graph?: unknown };
  const workforce = missionWorkforceProposalSchema.safeParse(payload.workforce);
  const graph = missionGraphSchema.safeParse(payload.graph);
  return workforce.success && graph.success ? { workforce: workforce.data, graph: graph.data } : null;
}

/** A document body without its machine-readable block, for reading as Markdown. */
export function withoutMissionData(body: string): string {
  return body.replace(new RegExp("^(`{3,})" + MISSION_DATA_FENCE + "\\n[\\s\\S]*?\\n\\1$", "m"), "").trim();
}
