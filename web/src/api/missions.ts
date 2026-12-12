import type { CreateMission, MissionDraft, MissionListPage, MissionListQuery, MissionSettingsView, MissionView, SaveMissionDraft, UpdateMissionSettings } from "@paperclipai/shared";
import { api } from "./client";

const base = (companyId: string) => `/companies/${companyId}/missions`;

/** The list query as a query string, leaving out what is not set. */
function listQuery(query: MissionListQuery): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== "") params.set(key, String(value));
  const text = params.toString();
  return text ? `?${text}` : "";
}

export const missionsApi = {
  /** A page of missions, newest first, each with its status digest (M4). */
  list: (companyId: string, query: MissionListQuery = {}) => api.get<MissionListPage>(`${base(companyId)}${listQuery(query)}`),
  get: (companyId: string, missionId: string) => api.get<MissionView>(`${base(companyId)}/${missionId}`),
  create: (companyId: string, body: CreateMission) => api.post<MissionView>(base(companyId), body),
  cancel: (companyId: string, missionId: string, expectedPhaseVersion: number) =>
    api.post<MissionView>(`${base(companyId)}/${missionId}/cancel`, { expectedPhaseVersion }),
  retry: (companyId: string, missionId: string, expectedPhaseVersion: number) =>
    api.post<MissionView>(`${base(companyId)}/${missionId}/retry`, { expectedPhaseVersion }),
  launch: (companyId: string, missionId: string, body: { expectedPhaseVersion: number; executionBudgetCents: number; acknowledgeUnpricedWork: boolean }) =>
    api.post<MissionView>(`${base(companyId)}/${missionId}/launch`, body),
  resume: (companyId: string, missionId: string, expectedPhaseVersion: number, planningBudgetCents?: number) =>
    api.post<MissionView>(`${base(companyId)}/${missionId}/resume`, {
      expectedPhaseVersion,
      ...(planningBudgetCents !== undefined ? { planningBudgetCents } : {}),
    }),
  /** M4: adds a file to a request's root task; planning waits for inputsReady. */
  uploadFile: (companyId: string, rootIssueId: string, file: File) => {
    const form = new FormData();
    form.append("issueLevel", "true");
    form.append("file", file);
    return api.post<{ id: string }>(`/companies/${companyId}/issues/${rootIssueId}/attachments`, form);
  },
  /** M4: the request's files are uploaded (or left out); planning may start. */
  inputsReady: (companyId: string, missionId: string) => api.post<MissionView>(`${base(companyId)}/${missionId}/inputs-ready`),
  /** M4: a mission stopped at its own budget in a shared project continues with a larger execution budget. */
  resumeWithBudget: (companyId: string, missionId: string, expectedPhaseVersion: number, executionBudgetCents: number) =>
    api.post<MissionView>(`${base(companyId)}/${missionId}/resume`, { expectedPhaseVersion, executionBudgetCents }),
  /** M3: ask a launched mission for changes; the Strategist revises its plan. */
  requestChanges: (companyId: string, missionId: string, expectedPhaseVersion: number, text: string) =>
    api.post<MissionView>(`${base(companyId)}/${missionId}/changes`, { expectedPhaseVersion, text }),
  /** M4: the signed-in person's unsent requests, newest first. */
  drafts: (companyId: string) => api.get<MissionDraft[]>(`/companies/${companyId}/mission-drafts`),
  /** M4: creates or updates a draft by the id the page made. */
  saveDraft: (companyId: string, draftId: string, body: SaveMissionDraft) =>
    api.put<MissionDraft>(`/companies/${companyId}/mission-drafts/${draftId}`, body),
  deleteDraft: (companyId: string, draftId: string) => api.delete<void>(`/companies/${companyId}/mission-drafts/${draftId}`),
  settings: (companyId: string) => api.get<MissionSettingsView>(`/companies/${companyId}/mission-settings`),
  updateSettings: (companyId: string, body: UpdateMissionSettings) =>
    api.put<MissionSettingsView>(`/companies/${companyId}/mission-settings`, body),
};
