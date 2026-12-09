import type { Approval } from "@paperclipai/shared";
import { api } from "./client";

export const approvalsApi = {
  approve: (id: string, decisionNote?: string) => api.post<Approval>(`/approvals/${id}/approve`, { decisionNote }),
  reject: (id: string, decisionNote?: string) => api.post<Approval>(`/approvals/${id}/reject`, { decisionNote }),
};
