import type { ConsumerAppView, ConsumerAppsView, ConsumerConnectApp, ConsumerConnectResult } from "@paperclipai/shared";
import { api, ApiError } from "./client";

const base = (companyId: string) => `/companies/${companyId}/apps`;

/** Apps the workspace connects (doc/plans/2026-12-11-orqestra-saas-app-connections.md). */
export const appsApi = {
  list: (companyId: string) => api.get<ConsumerAppsView>(base(companyId)),
  connect: (companyId: string, slug: string, body: ConsumerConnectApp = {}) =>
    api.post<ConsumerConnectResult>(`${base(companyId)}/${encodeURIComponent(slug)}/connect`, body),
  remove: (companyId: string, slug: string) => api.delete<ConsumerAppView>(`${base(companyId)}/${encodeURIComponent(slug)}`),
};

/** Why connecting or removing an app didn't work, said plainly. */
export function appErrorText(error: unknown, appName: string): string {
  if (error instanceof PopupBlockedError) return "Your browser blocked the sign-in window. Allow pop-ups for Orqestra, then try again.";
  if (!(error instanceof ApiError)) return "That didn't work. Try again.";
  const details = (error.body as { details?: { code?: unknown } } | null)?.details;
  const code = error.code ?? (typeof details?.code === "string" ? details.code : null);
  if (code === "app_not_available") return `${appName} isn't available on this Orqestra yet.`;
  if (code === "app_already_connected") return `${appName} is already connected.`;
  if (code === "app_fields_missing") return error.message;
  if (error.status === 403) return "Only a team owner or admin can connect or remove apps.";
  if (error.status === 422) return `${appName} refused the details: ${error.message}`;
  if (error.status === 0) return error.message;
  return "That didn't work. Try again.";
}

export class PopupBlockedError extends Error {
  constructor() {
    super("The sign-in window was blocked");
    this.name = "PopupBlockedError";
  }
}

export type SignInOutcome = "connected" | "declined" | "failed" | "closed";

/**
 * Signs in to an app in a popup. The window opens straight from the click (so
 * browsers allow it), then goes to the provider once `start` returns its
 * address. Settles when the callback posts its outcome or the window closes.
 * The message only says to look again: what is connected is read from the API.
 */
export async function signInWithPopup(start: () => Promise<string>, win: Window = window): Promise<SignInOutcome> {
  const popup = win.open("", "orqestra-connect-app", "popup,width=520,height=720");
  if (!popup) throw new PopupBlockedError();
  let url: string;
  try {
    url = await start();
  } catch (error) {
    popup.close();
    throw error;
  }
  popup.location.href = url;
  return new Promise((resolve) => {
    const finish = (outcome: SignInOutcome) => {
      win.clearInterval(timer);
      win.removeEventListener("message", onMessage);
      resolve(outcome);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.source !== popup) return;
      const data = event.data as { type?: unknown; outcome?: unknown } | null;
      if (data?.type !== "paperclip.connection-intent.oauth") return;
      finish(data.outcome === "connected" || data.outcome === "declined" ? data.outcome : "failed");
    };
    const timer = win.setInterval(() => { if (popup.closed) finish("closed"); }, 500);
    win.addEventListener("message", onMessage);
  });
}
