import type { Approval } from "@paperclipai/shared";
import { api } from "./client";

export const approvalsApi = {
  approve: (id: string, decisionNote?: string, decisions?: Record<string, "approved" | "declined">) =>
    api.post<Approval>(`/approvals/${id}/approve`, { decisionNote, ...(decisions ? { decisions } : {}) }),
  reject: (id: string, decisionNote?: string) => api.post<Approval>(`/approvals/${id}/reject`, { decisionNote }),
};
