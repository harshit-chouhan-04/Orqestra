import type { MyWorkspacesResponse, PersonalWorkspaceResponse, WorkspaceSummary } from "@paperclipai/shared";
import { api } from "./client";

export const workspaceApi = {
  /** The signed-in person's own workspace, made on first call. */
  ensure: () => api.post<PersonalWorkspaceResponse>("/me/workspace/ensure", {}),
  /** The personal workspace and every team the person belongs to. */
  list: () => api.get<MyWorkspacesResponse>("/me/workspaces"),
  /** A new team the person owns. */
  createTeam: (name: string) => api.post<WorkspaceSummary>("/me/workspaces/teams", { name }),
};
