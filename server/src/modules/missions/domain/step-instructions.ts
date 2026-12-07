import { z } from "zod";
import {
  missionBriefSchema,
  missionGraphSchema,
  missionWorkforceProposalSchema,
  type MissionStep,
} from "@paperclipai/shared";

const schemaJson = (schema: z.ZodType) => JSON.stringify(z.toJSONSchema(schema, { io: "input" }), null, 2);

/** The step issue title. */
export function stepIssueTitle(step: MissionStep, missionTitle: string, attempt: number): string {
  const label = step === "brief" ? "Write the mission brief" : "Propose the mission plan";
  return `${label}: ${missionTitle.slice(0, 120)}${attempt > 1 ? ` (attempt ${attempt})` : ""}`;
}

/**
 * The step issue description: the whole protocol for one Strategist run. The
 * schemas are generated from the validators, so instructions cannot drift
 * from what the server accepts.
 */
export function stepIssueDescription(input: { missionId: string; step: MissionStep; stepSequence: number }): string {
  const endpoint = input.step === "brief" ? "brief-proposals" : "plan-proposals";
  const body = input.step === "brief"
    ? `{ "stepSequence": ${input.stepSequence}, "brief": <brief> }`
    : `{ "stepSequence": ${input.stepSequence}, "workforce": <workforce>, "graph": <graph>, "narrativeMarkdown": "<optional short rationale>" }`;
  const schemas = input.step === "brief"
    ? [["brief", schemaJson(missionBriefSchema)]]
    : [["workforce", schemaJson(missionWorkforceProposalSchema)], ["graph", schemaJson(missionGraphSchema)]];
  return [
    `Mission step for mission \`${input.missionId}\`: **${input.step}**, step sequence **${input.stepSequence}**.`,
    "",
    "1. Read `GET /api/missions/" + input.missionId + "/context`.",
    "2. Submit one proposal to `POST /api/missions/" + input.missionId + "/" + endpoint + "` with the `X-Paperclip-Run-Id` header:",
    "",
    "```json",
    body,
    "```",
    "",
    "3. On `422`, fix every listed issue and resubmit in this run. On success, stop: the server closes this task.",
    "",
    "Plan only. Do not hire, create tasks, or change configuration.",
    "",
    ...schemas.flatMap(([name, json]) => [`<details><summary>${name} schema</summary>`, "", "```json", json, "```", "", "</details>", ""]),
  ].join("\n");
}
