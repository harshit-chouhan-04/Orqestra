import type { CompanyCreditsResponse, CreditAdjustment, CreditLedgerPage } from "@paperclipai/shared";
import { api } from "./client";

export const creditsApi = {
  get: (companyId: string) => api.get<CompanyCreditsResponse>(`/companies/${companyId}/credits`),
  ledger: (companyId: string, cursor?: string | null) =>
    api.get<CreditLedgerPage>(`/companies/${companyId}/credits/ledger${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),
  adjust: (companyId: string, body: CreditAdjustment) =>
    api.post<{ balanceMicro: string }>(`/companies/${companyId}/credits/adjustments`, body),
};
