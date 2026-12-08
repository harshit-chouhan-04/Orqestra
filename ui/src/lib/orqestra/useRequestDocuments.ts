import { useQuery } from "@tanstack/react-query";
import type { MissionView } from "@paperclipai/shared";
import { issuesApi } from "../../api/issues";
import { ApiError } from "../../api/client";
import { queryKeys } from "../queryKeys";
import { parseBriefDocument, parsePlanDocument } from "./documents";

async function readDocument(issueId: string, key: string): Promise<string | null> {
  try {
    const document = await issuesApi.getDocument(issueId, key);
    return document?.body ?? null;
  } catch (error) {
    // The document is written when its step finishes; until then it does not exist.
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/**
 * The brief, plan and report of a request, read from its root task. Each is
 * fetched only once the request says it exists, and refetched when its
 * revision changes.
 */
export function useRequestDocuments(mission: MissionView | undefined) {
  const companyId = mission?.companyId ?? "";
  const issueId = mission?.rootIssueId ?? "";
  const brief = useQuery({
    queryKey: [...queryKeys.missions.document(companyId, issueId, "brief"), mission?.brief?.revisionId ?? null],
    queryFn: () => readDocument(issueId, "brief"),
    enabled: !!mission?.brief,
    staleTime: Infinity,
    select: parseBriefDocument,
  });
  const plan = useQuery({
    queryKey: [...queryKeys.missions.document(companyId, issueId, "plan"), mission?.plan?.revisionId ?? null],
    queryFn: () => readDocument(issueId, "plan"),
    enabled: !!mission?.plan,
    staleTime: Infinity,
    select: parsePlanDocument,
  });
  const report = useQuery({
    queryKey: queryKeys.missions.document(companyId, issueId, "report"),
    queryFn: () => readDocument(issueId, "report"),
    enabled: !!mission?.report,
    staleTime: 60_000,
  });
  return { brief, plan, report };
}
