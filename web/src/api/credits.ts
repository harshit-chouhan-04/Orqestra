import type { CompanyCreditsResponse, CreditLedgerPage } from "@paperclipai/shared";
import { api } from "./client";

export const creditsApi = {
  get: (companyId: string) => api.get<CompanyCreditsResponse>(`/companies/${companyId}/credits`),
  ledger: (companyId: string, cursor?: string | null) =>
    api.get<CreditLedgerPage>(`/companies/${companyId}/credits/ledger${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),
};
