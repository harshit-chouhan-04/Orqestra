import { missionBriefSchema, type MissionBrief, type MissionValidationIssue } from "@paperclipai/shared";
import { duplicateKeyIssues, zodIssues } from "./validation-issues.js";

export const MISSION_BRIEF_MAX_BYTES = 64 * 1024;
export const MISSION_MAX_BLOCKING_AMBIGUITIES = 5;

export type BriefValidation =
  | { ok: true; brief: MissionBrief }
  | { ok: false; issues: MissionValidationIssue[] };

/** B1-B6: the schema plus the cross-field rules a schema cannot express. */
export function validateMissionBrief(raw: unknown): BriefValidation {
  const parsed = missionBriefSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, issues: zodIssues("B0", parsed.error) };
  const brief = parsed.data;
  const issues: MissionValidationIssue[] = [];

  // B1: keys are unique within each array.
  issues.push(...duplicateKeyIssues("B1", "deliverables", brief.deliverables.map((entry) => entry.key)));
  issues.push(...duplicateKeyIssues("B1", "requirements", brief.requirements.map((entry) => entry.key)));
  issues.push(...duplicateKeyIssues("B1", "constraints", brief.constraints.map((entry) => entry.key)));
  issues.push(...duplicateKeyIssues("B1", "acceptanceCriteria", brief.acceptanceCriteria.map((entry) => entry.key)));
  issues.push(...duplicateKeyIssues("B1", "ambiguities", brief.ambiguities.map((entry) => entry.key)));

  // B2: criteria reference existing deliverables.
  const deliverableKeys = new Set(brief.deliverables.map((entry) => entry.key));
  brief.acceptanceCriteria.forEach((criterion, index) => {
    criterion.deliverableKeys.forEach((key, keyIndex) => {
      if (!deliverableKeys.has(key)) {
        issues.push({ code: "B2", path: `acceptanceCriteria[${index}].deliverableKeys[${keyIndex}]`,
          message: `Unknown deliverable "${key}"` });
      }
    });
  });

  // B3: every required deliverable has at least one criterion.
  const covered = new Set(brief.acceptanceCriteria.flatMap((criterion) => criterion.deliverableKeys));
  brief.deliverables.forEach((deliverable, index) => {
    if (deliverable.required && !covered.has(deliverable.key)) {
      issues.push({ code: "B3", path: `deliverables[${index}]`,
        message: `Required deliverable "${deliverable.key}" has no acceptance criterion` });
    }
  });

  // B4: a non-blocking ambiguity states the assumption the plan will use.
  brief.ambiguities.forEach((ambiguity, index) => {
    if (!ambiguity.blocking && !ambiguity.defaultAssumption) {
      issues.push({ code: "B4", path: `ambiguities[${index}].defaultAssumption`,
        message: "A non-blocking ambiguity needs a defaultAssumption" });
    }
  });

  // B5: at most five blocking questions per round.
  const blocking = brief.ambiguities.filter((ambiguity) => ambiguity.blocking).length;
  if (blocking > MISSION_MAX_BLOCKING_AMBIGUITIES) {
    issues.push({ code: "B5", path: "ambiguities",
      message: `At most ${MISSION_MAX_BLOCKING_AMBIGUITIES} blocking ambiguities are allowed (got ${blocking})` });
  }

  // B6: bounded size.
  const bytes = new TextEncoder().encode(JSON.stringify(brief)).length;
  if (bytes > MISSION_BRIEF_MAX_BYTES) {
    issues.push({ code: "B6", path: "", message: `Brief is ${bytes} bytes; the limit is ${MISSION_BRIEF_MAX_BYTES}` });
  }

  return issues.length ? { ok: false, issues } : { ok: true, brief };
}

export function blockingAmbiguities(brief: MissionBrief) {
  return brief.ambiguities.filter((ambiguity) => ambiguity.blocking);
}
