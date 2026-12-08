/**
 * Unsent requests, kept in this browser only. There is no server-side draft,
 * so the UI always says "saved on this device".
 */
export interface RequestDraft {
  id: string;
  prompt: string;
  updatedAt: string;
}

const MAX_DRAFTS = 20;

function storageKey(companyId: string): string {
  return `orqestra:drafts:${companyId}`;
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readDrafts(companyId: string): RequestDraft[] {
  const raw = storage()?.getItem(storageKey(companyId));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is RequestDraft =>
      !!entry && typeof entry === "object"
      && typeof (entry as RequestDraft).id === "string"
      && typeof (entry as RequestDraft).prompt === "string"
      && typeof (entry as RequestDraft).updatedAt === "string");
  } catch {
    return [];
  }
}

function writeDrafts(companyId: string, drafts: RequestDraft[]): void {
  try {
    storage()?.setItem(storageKey(companyId), JSON.stringify(drafts.slice(0, MAX_DRAFTS)));
  } catch {
    // Storage full or blocked: drafts are a convenience, so the request box keeps working.
  }
}

/** Saves or updates a draft; an empty prompt removes it. Newest first. */
export function saveDraft(companyId: string, draft: RequestDraft): RequestDraft[] {
  const rest = readDrafts(companyId).filter((entry) => entry.id !== draft.id);
  const next = draft.prompt.trim() ? [draft, ...rest] : rest;
  writeDrafts(companyId, next);
  return next;
}

export function deleteDraft(companyId: string, id: string): RequestDraft[] {
  const next = readDrafts(companyId).filter((entry) => entry.id !== id);
  writeDrafts(companyId, next);
  return next;
}
