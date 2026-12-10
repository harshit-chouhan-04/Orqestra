import type { Agent } from "@paperclipai/shared";
import { api } from "./client";

export const agentsApi = {
  list: (companyId: string) => api.get<Agent[]>(`/companies/${companyId}/agents`),
};
