import type { CompanyCreditsResponse, CreditLedgerPage, WorkspaceModelKeyResponse } from "@paperclipai/shared";
import { api } from "./client";

export const creditsApi = {
  get: (companyId: string) => api.get<CompanyCreditsResponse>(`/companies/${companyId}/credits`),
  ledger: (companyId: string, cursor?: string | null) =>
    api.get<CreditLedgerPage>(`/companies/${companyId}/credits/ledger${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),
  modelKey: (companyId: string) => api.get<WorkspaceModelKeyResponse>(`/companies/${companyId}/model-key`),
  /** The key becomes a shared OpenRouter connection; agents on Orqestra's key use it from their next run. */
  addModelKey: (companyId: string, apiKey: string) => api.post<{ connectionId: string; grantId: string }>(`/companies/${companyId}/ai-connections`, {
    provider: "openrouter", method: "api_key", name: "My OpenRouter key", ownership: "shared", apiKey, agentIds: [], allAgents: true,
  }),
  removeModelKey: (connectionId: string) => api.delete<unknown>(`/tool-connections/${connectionId}`),
};
