import type { CreateMission, MissionSettingsView, MissionSummary, MissionView, UpdateMissionSettings } from "@paperclipai/shared";
import { api } from "./client";

const base = (companyId: string) => `/companies/${companyId}/missions`;

export const missionsApi = {
  list: (companyId: string) => api.get<MissionSummary[]>(base(companyId)),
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
  /** M3: ask a launched mission for changes; the Strategist revises its plan. */
  requestChanges: (companyId: string, missionId: string, expectedPhaseVersion: number, text: string) =>
    api.post<MissionView>(`${base(companyId)}/${missionId}/changes`, { expectedPhaseVersion, text }),
  settings: (companyId: string) => api.get<MissionSettingsView>(`/companies/${companyId}/mission-settings`),
  updateSettings: (companyId: string, body: UpdateMissionSettings) =>
    api.put<MissionSettingsView>(`/companies/${companyId}/mission-settings`, body),
};
