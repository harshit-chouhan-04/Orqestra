import type { ProjectDiscoveryPage } from "@paperclipai/shared";
import { api } from "./client";

export const projectsApi = {
  /** M4: the projects a request can do its work in, a page of short summaries the signed-in person may read. */
  summaries: (companyId: string) => api.get<ProjectDiscoveryPage>(`/companies/${companyId}/projects?view=summary`),
};
