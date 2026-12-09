import type { PersonalWorkspaceResponse } from "@paperclipai/shared";
import { api } from "./client";

export const workspaceApi = {
  /** The signed-in person's own workspace, made on first call. */
  ensure: () => api.post<PersonalWorkspaceResponse>("/me/workspace/ensure", {}),
};
