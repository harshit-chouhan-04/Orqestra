import type { CreateProblemReport, MyProblemReport, MyProblemReportsResponse } from "@paperclipai/shared";
import { api } from "./client";

export const problemReportsApi = {
  create: (companyId: string, body: CreateProblemReport) => api.post<MyProblemReport>(`/companies/${companyId}/problem-reports`, body),
  mine: (companyId: string) => api.get<MyProblemReportsResponse>(`/companies/${companyId}/problem-reports/mine`),
};
