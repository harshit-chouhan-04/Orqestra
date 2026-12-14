import { matchPath } from "react-router-dom";
import { PROBLEM_REPORT_PAGES, type ProblemReportKind, type ProblemReportPage, type ProblemReportStatus } from "@paperclipai/shared";

export const PROBLEM_KIND_LABEL: Record<ProblemReportKind, string> = {
  broken: "Something isn't working",
  bad_result: "A result is wrong or poor",
  billing: "Credits or payment",
  harmful: "Harmful or unsafe content",
  other: "Something else",
};

export const PROBLEM_STATUS_LABEL: Record<ProblemReportStatus, string> = {
  new: "Sent",
  in_progress: "Being looked at",
  closed: "Closed",
};

/** Which page a report comes from, as a pattern: `/work/:missionId`, never the address with its ID. */
export function reportPage(pathname: string): ProblemReportPage | undefined {
  return PROBLEM_REPORT_PAGES.find((page) => matchPath({ path: page, end: true }, pathname));
}

/** The request open on this page, if any. */
export function openRequestId(pathname: string): string | null {
  return matchPath({ path: "/work/:missionId", end: true }, pathname)?.params.missionId ?? null;
}
