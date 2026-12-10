import type { TeamMembersResponse, TeamRole } from "@paperclipai/shared";
import { api } from "./client";

/** What the invite link page needs to show. */
export interface InviteSummary {
  companyId: string;
  companyName: string | null;
  invitedByUserName: string | null;
  humanRole: string | null;
  expiresAt: string;
}

export const teamApi = {
  members: (companyId: string) => api.get<TeamMembersResponse>(`/me/workspaces/${companyId}/members`),
  setRole: (companyId: string, memberId: string, role: TeamRole) =>
    api.patch<TeamMembersResponse>(`/me/workspaces/${companyId}/members/${memberId}`, { role }),
  remove: (companyId: string, memberId: string) =>
    api.post<TeamMembersResponse>(`/me/workspaces/${companyId}/members/${memberId}/remove`),
  leave: (companyId: string) => api.post<void>(`/me/workspaces/${companyId}/leave`),
  deleteTeam: (companyId: string) => api.post<void>(`/me/workspaces/${companyId}/delete`),
  /** A link for people only, joining with the given role. */
  createInvite: (companyId: string, role: TeamRole) =>
    api.post<{ token: string; expiresAt: string }>(`/companies/${companyId}/invites`, { allowedJoinTypes: "human", humanRole: role }),
  invite: (token: string) => api.get<InviteSummary>(`/invites/${encodeURIComponent(token)}`),
  accept: (token: string) => api.post<{ companyId: string; status: string }>(`/invites/${encodeURIComponent(token)}/accept`, { requestType: "human" }),
};
