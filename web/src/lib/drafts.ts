/**
 * Drafts kept in this browser before M4, when drafts moved to the server.
 * My Work reads them once, saves each to the server, and removes the ones
 * that saved. Nothing writes here any more.
 */
export interface BrowserDraft {
  id: string;
  prompt: string;
  updatedAt: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

/** The drafts this browser still holds for the workspace, oldest first so they import in order. */
export function readBrowserDrafts(companyId: string): BrowserDraft[] {
  const raw = storage()?.getItem(storageKey(companyId));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is BrowserDraft =>
      !!entry && typeof entry === "object"
      && typeof (entry as BrowserDraft).id === "string" && UUID.test((entry as BrowserDraft).id)
      && typeof (entry as BrowserDraft).prompt === "string" && (entry as BrowserDraft).prompt.trim() !== ""
      && typeof (entry as BrowserDraft).updatedAt === "string")
      .reverse();
  } catch {
    return [];
  }
}

/** Keeps only the drafts that did not reach the server; none left removes the key. */
export function keepBrowserDrafts(companyId: string, drafts: readonly BrowserDraft[]): void {
  try {
    if (drafts.length) storage()?.setItem(storageKey(companyId), JSON.stringify([...drafts].reverse()));
    else storage()?.removeItem(storageKey(companyId));
  } catch {
    // Storage blocked: the import runs again next time.
  }
}
