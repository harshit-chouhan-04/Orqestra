import type { CreateMission, MissionListPage, MissionListQuery, MissionSettingsView, MissionView, UpdateMissionSettings, ChangeMissionRole, MissionRoleOptions } from "@paperclipai/shared";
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
  /** M4: a mission stopped at its own budget in a shared project continues with a larger execution budget. */
  resumeWithBudget: (companyId: string, missionId: string, expectedPhaseVersion: number, executionBudgetCents: number) =>
    api.post<MissionView>(`${base(companyId)}/${missionId}/resume`, { expectedPhaseVersion, executionBudgetCents }),
  /** M6: continue a mission imported while it ran; returns the new round. */
  continueImported: (companyId: string, missionId: string) =>
    api.post<MissionView>(`${base(companyId)}/${missionId}/continue`, {}),
  /** M6: move a stopped mission to another project. */
  move: (companyId: string, missionId: string, expectedPhaseVersion: number, projectId: string) =>
    api.post<MissionView>(`${base(companyId)}/${missionId}/move`, { expectedPhaseVersion, projectId }),
  /** M6: what a role can change to. */
  roleOptions: (companyId: string, missionId: string, roleKey: string) =>
    api.get<MissionRoleOptions>(`${base(companyId)}/${missionId}/roles/${encodeURIComponent(roleKey)}/options`),
  /** M6: move a hired role to another model, and set its mission skills. */
  changeRole: (companyId: string, missionId: string, roleKey: string, body: ChangeMissionRole) =>
    api.post<MissionView>(`${base(companyId)}/${missionId}/roles/${encodeURIComponent(roleKey)}/change`, body),
  /** M6: put back the agent whose edit paused the mission. */
  undoAgentChange: (companyId: string, missionId: string, expectedPhaseVersion: number, roleKey: string) =>
    api.post<MissionView>(`${base(companyId)}/${missionId}/agent-changes/undo`, { expectedPhaseVersion, roleKey }),
  /** M3: ask a launched mission for changes; the Strategist revises its plan. */
  requestChanges: (companyId: string, missionId: string, expectedPhaseVersion: number, text: string) =>
    api.post<MissionView>(`${base(companyId)}/${missionId}/changes`, { expectedPhaseVersion, text }),
  settings: (companyId: string) => api.get<MissionSettingsView>(`/companies/${companyId}/mission-settings`),
  updateSettings: (companyId: string, body: UpdateMissionSettings) =>
    api.put<MissionSettingsView>(`/companies/${companyId}/mission-settings`, body),
};
