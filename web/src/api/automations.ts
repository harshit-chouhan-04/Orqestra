import type { AutomationDraftApp, DesignerAutomationDetail, DesignerAutomationView } from "@paperclipai/shared";
import { api, ApiError } from "./client";

const base = (companyId: string) => `/companies/${companyId}/automations`;

/** Automations made from chat drafts (doc/plans/2026-12-11-orqestra-saas-automations.md). */
export const automationsApi = {
  tryDraft: (companyId: string, conversationId: string, messageId: string) =>
    api.post<DesignerAutomationView>(`/companies/${companyId}/chat/conversations/${conversationId}/drafts/${messageId}/try`),
  approveDraft: (companyId: string, conversationId: string, messageId: string) =>
    api.post<DesignerAutomationView>(`/companies/${companyId}/chat/conversations/${conversationId}/drafts/${messageId}/approve`),
  list: (companyId: string) => api.get<DesignerAutomationView[]>(base(companyId)),
  get: (companyId: string, automationId: string) => api.get<DesignerAutomationDetail>(`${base(companyId)}/${automationId}`),
  run: (companyId: string, automationId: string) => api.post<DesignerAutomationView>(`${base(companyId)}/${automationId}/run`),
  pause: (companyId: string, automationId: string) => api.post<DesignerAutomationView>(`${base(companyId)}/${automationId}/pause`),
  resume: (companyId: string, automationId: string) => api.post<DesignerAutomationView>(`${base(companyId)}/${automationId}/resume`),
  remove: (companyId: string, automationId: string) => api.delete<DesignerAutomationView>(`${base(companyId)}/${automationId}`),
};

/** The refusal code, which the server sends in `details`. */
function refusal(error: unknown): { code: string | null; missingApps: AutomationDraftApp[] } {
  if (!(error instanceof ApiError)) return { code: null, missingApps: [] };
  const details = (error.body as { details?: { code?: unknown; missingApps?: unknown } } | null)?.details;
  const code = error.code ?? (typeof details?.code === "string" ? details.code : null);
  return { code, missingApps: Array.isArray(details?.missingApps) ? details.missingApps as AutomationDraftApp[] : [] };
}

export function appNames(apps: AutomationDraftApp[]): string {
  const names = apps.map((app) => app.name);
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** A refused automation action, said plainly. */
export function automationErrorText(error: unknown): string {
  const { code, missingApps } = refusal(error);
  if (code === "apps_not_connected") {
    return missingApps.length
      ? `Connect ${appNames(missingApps)} first. Connecting apps is coming soon.`
      : "Connect the apps it needs first. Connecting apps is coming soon.";
  }
  if (code === "automations_unavailable") return "Automations can't run here yet. Add your own OpenRouter key in Settings, or ask your administrator to set up credits.";
  if (code === "draft_replaced") return "A newer draft replaced this one. Use the newest draft.";
  if (code === "not_approved") return "Approve this automation first.";
  if (error instanceof ApiError && error.status === 403) return "Only the person who set it up, or a team owner or admin, can change it.";
  if (error instanceof ApiError && error.status === 0) return error.message;
  return "That didn't work. Try again.";
}
