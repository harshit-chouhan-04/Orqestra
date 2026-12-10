import type { AskUserQuestionsAnswer, IssueDocument, IssueThreadInteraction } from "@paperclipai/shared";
import { api } from "./client";

/** The slice of the issue API the request page needs: documents and its open decision. */
export const issuesApi = {
  getDocument: (issueId: string, key: string) =>
    api.get<IssueDocument>(`/issues/${issueId}/documents/${encodeURIComponent(key)}`),
  listInteractions: (issueId: string) => api.get<IssueThreadInteraction[]>(`/issues/${issueId}/interactions`),
  acceptInteraction: (issueId: string, interactionId: string) =>
    api.post<IssueThreadInteraction>(`/issues/${issueId}/interactions/${interactionId}/accept`, {}),
  rejectInteraction: (issueId: string, interactionId: string, reason?: string) =>
    api.post<IssueThreadInteraction>(
      `/issues/${issueId}/interactions/${interactionId}/reject`,
      reason ? { reason } : {},
    ),
  respondToInteraction: (issueId: string, interactionId: string, answers: AskUserQuestionsAnswer[]) =>
    api.post<IssueThreadInteraction>(`/issues/${issueId}/interactions/${interactionId}/respond`, { answers }),
};
