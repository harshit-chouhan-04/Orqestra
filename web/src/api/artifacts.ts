import type { CompanyArtifact, CompanyArtifactsResponse } from "@paperclipai/shared";
import { api } from "./client";

export const artifactsApi = {
  list: async (companyId: string, params: { projectId: string; limit: number }): Promise<CompanyArtifactsResponse> => {
    const search = new URLSearchParams({ projectId: params.projectId, limit: String(params.limit) });
    const raw = await api.get<CompanyArtifactsResponse | CompanyArtifact[]>(`/companies/${companyId}/artifacts?${search}`);
    return Array.isArray(raw) ? { artifacts: raw, nextCursor: null } : { ...raw, artifacts: raw.artifacts ?? [] };
  },
};
