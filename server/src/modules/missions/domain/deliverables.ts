import type { MissionBrief, MissionDeliverableOutput, MissionDeliverableView, MissionGraph } from "@paperclipai/shared";

/** The outputs found on a mission's node tasks, before grouping (M5 decision 9). */
export interface FoundOutputs {
  /** Documents whose key is a deliverable key. */
  documents: Array<{ issueId: string; key: string; title: string | null; body?: string }>;
  /** Work products whose `metadata.deliverableKey` is set. */
  workProducts: Array<{
    issueId: string;
    id: string;
    title: string;
    url: string | null;
    deliverableKey: string;
    attachment: { id: string; filename: string | null; contentType: string | null } | null;
  }>;
}

/** The keys a node may link outputs to: what it produces, and what it publishes (M5 decision 14). */
function linkableKeys(node: MissionGraph["nodes"][number]): string[] {
  return node.publish ? [...node.producesDeliverableKeys, node.publish.deliverableKey] : node.producesDeliverableKeys;
}

/** The deliverable keys each node task may link outputs to, by issue id. */
function producedKeysByIssue(graph: MissionGraph, nodeIssues: ReadonlyMap<string, string>): Map<string, Set<string>> {
  const byIssue = new Map<string, Set<string>>();
  for (const node of graph.nodes) {
    const issueId = nodeIssues.get(node.key);
    if (issueId) byIssue.set(issueId, new Set(linkableKeys(node)));
  }
  return byIssue;
}

/**
 * M5 decision 10: each deliverable of the brief with the outputs its producing
 * tasks linked. An output on a task that does not produce the key is ignored.
 */
export function groupDeliverables(
  brief: MissionBrief,
  graph: MissionGraph,
  nodeIssues: ReadonlyMap<string, string>,
  found: FoundOutputs,
): MissionDeliverableView[] {
  const produced = producedKeysByIssue(graph, nodeIssues);
  const allowed = (issueId: string, key: string) => produced.get(issueId)?.has(key) ?? false;
  return brief.deliverables.map((deliverable) => {
    const outputs: MissionDeliverableOutput[] = [];
    for (const document of found.documents) {
      if (document.key === deliverable.key && allowed(document.issueId, deliverable.key)) {
        outputs.push({ type: "document", issueId: document.issueId, key: document.key, title: document.title });
      }
    }
    for (const product of found.workProducts) {
      if (product.deliverableKey !== deliverable.key || !allowed(product.issueId, deliverable.key)) continue;
      outputs.push(product.attachment
        ? { type: "file", issueId: product.issueId, workProductId: product.id, title: product.title, attachmentId: product.attachment.id,
          filename: product.attachment.filename, contentType: product.attachment.contentType }
        : { type: "link", issueId: product.issueId, workProductId: product.id, title: product.title, url: product.url });
    }
    return { key: deliverable.key, title: deliverable.title, kind: deliverable.kind, required: deliverable.required, outputs };
  });
}

/**
 * M5 decision 9: the reason a task may not link an output to `key`, or null.
 * Only keys that are deliverables of the mission are checked; any other key is
 * an ordinary document key.
 */
export function deliverableKeyRefusal(brief: MissionBrief, graph: MissionGraph, nodeKey: string | null, key: string): string | null {
  if (!brief.deliverables.some((deliverable) => deliverable.key === key)) return null;
  const node = nodeKey ? graph.nodes.find((entry) => entry.key === nodeKey) : undefined;
  if (node && linkableKeys(node).includes(key)) return null;
  return `This task does not produce the deliverable "${key}". Only the tasks the plan names for it can link outputs to it.`;
}

export type ArchiveEntry =
  | { path: string; text: string }
  | { path: string; object: { companyId: string; objectKey: string } };

/** A file name safe inside a zip: no folders, no control characters. */
function safeName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").replace(/^\.+/, "_").trim();
  return cleaned.slice(0, 120) || "file";
}

/**
 * M5 decision 11: the download's layout. Each deliverable is a folder: its
 * documents as `<key>.md`, its files under `files/`, and `manifest.json` at the
 * root lists every deliverable, its outputs and where they are.
 */
export function deliverableArchiveEntries(input: {
  mission: { id: string; title: string };
  deliverables: MissionDeliverableView[];
  documentBodies: ReadonlyMap<string, string>;
  objects: ReadonlyMap<string, { companyId: string; objectKey: string }>;
  generatedAt: Date;
}): ArchiveEntry[] {
  const entries: ArchiveEntry[] = [];
  const manifest = input.deliverables.map((deliverable) => {
    const folder = safeName(deliverable.key);
    const taken = new Set<string>();
    const unique = (name: string) => {
      let candidate = name;
      for (let index = 2; taken.has(candidate); index += 1) candidate = name.replace(/(\.[^.]*)?$/, (ext) => `-${index}${ext ?? ""}`);
      taken.add(candidate);
      return candidate;
    };
    const outputs = deliverable.outputs.map((output) => {
      if (output.type === "document") {
        const body = input.documentBodies.get(`${output.issueId}:${output.key}`);
        if (body === undefined) return { ...output, path: null };
        const path = `${folder}/${unique(`${safeName(output.key)}.md`)}`;
        entries.push({ path, text: body });
        return { ...output, path };
      }
      if (output.type === "file") {
        const object = input.objects.get(output.attachmentId);
        if (!object) return { ...output, path: null };
        const path = `${folder}/files/${unique(safeName(output.filename ?? output.title))}`;
        entries.push({ path, object });
        return { ...output, path };
      }
      return { ...output, path: null };
    });
    return { key: deliverable.key, title: deliverable.title, kind: deliverable.kind, required: deliverable.required, outputs };
  });
  entries.push({ path: "manifest.json", text: `${JSON.stringify({
    version: 1,
    mission: input.mission,
    generatedAt: input.generatedAt.toISOString(),
    deliverables: manifest,
  }, null, 2)}\n` });
  return entries;
}
