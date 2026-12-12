import type { MissionDeliverableView } from "@paperclipai/shared";
import { deliverableArchiveEntries, deliverableKeyRefusal as refusalFor, groupDeliverables, type ArchiveEntry } from "../domain/deliverables.js";
import { approvedPlan } from "./staffing.js";
import { MissionError, type MissionPorts, type MissionRecord } from "./ports.js";

/** What a launched mission's deliverables need: the plan, the brief and the node tasks. */
async function deliverableInputs(ports: MissionPorts, mission: MissionRecord) {
  if (!mission.launchedAt) return null;
  const plan = await approvedPlan(ports, mission);
  if (!plan?.brief) return null;
  const nodes = await ports.listMissionNodes(mission.companyId, mission.id);
  const nodeIssues = new Map(nodes.flatMap((node) => node.issueId ? [[node.nodeKey, node.issueId] as const] : []));
  return { plan: { ...plan, brief: plan.brief }, nodeIssues };
}

/** M5 decision 10: the brief's deliverables and their linked outputs; null before launch. */
export async function missionDeliverables(ports: MissionPorts, mission: MissionRecord): Promise<MissionDeliverableView[] | null> {
  const inputs = await deliverableInputs(ports, mission);
  if (!inputs) return null;
  const found = await ports.deliverableOutputs(mission.companyId, [...inputs.nodeIssues.values()],
    inputs.plan.brief.deliverables.map((deliverable) => deliverable.key));
  return groupDeliverables(inputs.plan.brief, inputs.plan.graph, inputs.nodeIssues, found);
}

/**
 * M5 decision 9: the reason a document or work product on `issueId` may not
 * name `key`, or null. Tasks outside a mission are never refused.
 */
export async function deliverableKeyRefusal(ports: MissionPorts, companyId: string, issueId: string, key: string): Promise<string | null> {
  const node = await ports.missionNodeOfIssue(companyId, issueId);
  if (!node) return null;
  const mission = await ports.getMission(companyId, node.missionId);
  if (!mission) return null;
  const plan = await approvedPlan(ports, mission);
  if (!plan?.brief) return null;
  return refusalFor(plan.brief, plan.graph, node.nodeKey, key);
}

/** M5 decision 11: the entries of the results download, and its file name. */
export async function deliverablesArchive(ports: MissionPorts, mission: MissionRecord, now: Date): Promise<{ filename: string; entries: ArchiveEntry[] }> {
  const inputs = await deliverableInputs(ports, mission);
  if (!inputs) throw new MissionError("conflict", "mission_not_launched", "The mission has no results before it is launched");
  const found = await ports.deliverableOutputs(mission.companyId, [...inputs.nodeIssues.values()],
    inputs.plan.brief.deliverables.map((deliverable) => deliverable.key), { bodies: true });
  const deliverables = groupDeliverables(inputs.plan.brief, inputs.plan.graph, inputs.nodeIssues, found);
  const fileIds = deliverables.flatMap((deliverable) => deliverable.outputs.flatMap((output) => output.type === "file" ? [output.attachmentId] : []));
  const documentBodies = new Map(found.documents.flatMap((document) => document.body !== undefined ? [[`${document.issueId}:${document.key}`, document.body] as const] : []));
  const entries = deliverableArchiveEntries({
    mission: { id: mission.id, title: mission.title },
    deliverables,
    documentBodies,
    objects: await ports.attachmentObjects(mission.companyId, fileIds),
    generatedAt: now,
  });
  const slug = mission.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "mission";
  return { filename: `${slug}-deliverables.zip`, entries };
}
