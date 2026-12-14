import { z } from "zod";

/**
 * Problem reports (doc/plans/2026-12-14-orqestra-problem-reports.md): a person
 * tells Orqestra's staff that something is wrong, and staff answer once.
 */

export const PROBLEM_REPORT_KINDS = ["broken", "bad_result", "billing", "harmful", "other"] as const;
export type ProblemReportKind = (typeof PROBLEM_REPORT_KINDS)[number];

export const PROBLEM_REPORT_STATUSES = ["new", "in_progress", "closed"] as const;
export type ProblemReportStatus = (typeof PROBLEM_REPORT_STATUSES)[number];

/** The consumer app's routes a report can come from. A pattern, so no ID or search text is sent. */
export const PROBLEM_REPORT_PAGES = [
  "/", "/chat", "/chat/:conversationId", "/work", "/work/:missionId", "/automations", "/automations/:automationId",
  "/discover", "/team", "/settings", "/settings/apps",
] as const;
export type ProblemReportPage = (typeof PROBLEM_REPORT_PAGES)[number];

export const PROBLEM_REPORT_MESSAGE_MIN = 10;
export const PROBLEM_REPORT_MESSAGE_MAX = 4_000;
export const PROBLEM_REPORT_ANSWER_MAX = 2_000;
/** Reports one person may send in any 24 hours, across their workspaces. */
export const PROBLEM_REPORT_DAILY_LIMIT = 10;
/** Closed reports are deleted this long after they were closed. */
export const PROBLEM_REPORT_RETENTION_DAYS = 400;

/** The status changes staff can make. */
export const PROBLEM_REPORT_TRANSITIONS: Record<ProblemReportStatus, readonly ProblemReportStatus[]> = {
  new: ["in_progress", "closed"],
  in_progress: ["closed"],
  closed: ["in_progress"],
};

export const createProblemReportSchema = z.object({
  kind: z.enum(PROBLEM_REPORT_KINDS),
  message: z.string().trim().min(PROBLEM_REPORT_MESSAGE_MIN).max(PROBLEM_REPORT_MESSAGE_MAX),
  /** The request the report is about, in the same workspace. */
  missionId: z.string().uuid().optional(),
  page: z.enum(PROBLEM_REPORT_PAGES).optional(),
}).strict();
export type CreateProblemReport = z.infer<typeof createProblemReportSchema>;

/** A report as the person who sent it sees it. Never who on the staff handled it. */
export interface MyProblemReport {
  id: string;
  kind: ProblemReportKind;
  status: ProblemReportStatus;
  message: string;
  missionId: string | null;
  answer: string | null;
  answeredAt: string | null;
  createdAt: string;
}
/** The newest reports first, at most 100. */
export interface MyProblemReportsResponse { items: MyProblemReport[] }

/* ---------------- Staff (the Admin Console) ---------------- */

export interface AdminProblemReportSummary {
  new: number;
  inProgress: number;
  /** When the oldest report that is not closed was sent. */
  oldestOpenAt: string | null;
}

export const adminProblemReportListQuerySchema = z.object({
  /** `open` is new and in progress. */
  status: z.enum([...PROBLEM_REPORT_STATUSES, "open", "all"]).default("open"),
  kind: z.enum(PROBLEM_REPORT_KINDS).optional(),
  companyId: z.string().uuid().optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();
export type AdminProblemReportListQuery = z.infer<typeof adminProblemReportListQuerySchema>;

/** A report in the list. The message is only on the report's own page. */
export interface AdminProblemReportRow {
  id: string;
  kind: ProblemReportKind;
  status: ProblemReportStatus;
  companyId: string;
  companyName: string;
  reporter: { id: string; name: string | null };
  missionId: string | null;
  answered: boolean;
  createdAt: string;
}
export interface AdminProblemReportPage { items: AdminProblemReportRow[]; nextCursor: string | null }

export interface AdminProblemReportDetail extends AdminProblemReportRow {
  message: string;
  page: string | null;
  appVersion: string;
  answer: string | null;
  answeredAt: string | null;
  closedAt: string | null;
  updatedAt: string;
}

export const updateProblemReportSchema = z.object({
  /** The status the staff member saw. A different stored status is a 409. */
  expectedStatus: z.enum(PROBLEM_REPORT_STATUSES),
  status: z.enum(PROBLEM_REPORT_STATUSES),
  /** Shown to the person who sent the report. Only with `closed`; leave it out to keep an earlier answer. */
  answer: z.string().trim().min(1).max(PROBLEM_REPORT_ANSWER_MAX).optional(),
}).strict()
  .refine((body) => PROBLEM_REPORT_TRANSITIONS[body.expectedStatus].includes(body.status), { message: "This status change is not allowed", path: ["status"] })
  .refine((body) => body.answer === undefined || body.status === "closed", { message: "An answer is sent when the report is closed", path: ["answer"] });
export type UpdateProblemReport = z.infer<typeof updateProblemReportSchema>;
