import { sql } from "drizzle-orm";
import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { goals } from "./goals.js";
import { issues } from "./issues.js";
import { projects } from "./projects.js";

/**
 * One mission: a prompt carried through brief, workforce proposal, task graph
 * and estimate to an approved plan. Work items, documents, interactions, runs
 * and budgets stay in their own tables; this row holds only the lifecycle and
 * pointers to them. Interaction, revision, approval and run ids are validated
 * in the owning company by the service.
 */
export const missions = pgTable(
  "missions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    goalId: uuid("goal_id").notNull().references(() => goals.id),
    projectId: uuid("project_id").notNull(),
    /** `created`: the project has a lifetime hard stop; `attached`: the cap is checked before each step. */
    projectMode: text("project_mode").notNull().default("created"),
    rootIssueId: uuid("root_issue_id").notNull(),
    title: text("title").notNull(),
    prompt: text("prompt").notNull(),
    constraints: jsonb("constraints").$type<string[]>().notNull().default([]),

    phase: text("phase").notNull().default("initializing"),
    phaseVersion: integer("phase_version").notNull().default(0),
    phaseEnteredAt: timestamp("phase_entered_at", { withTimezone: true }).notNull().defaultNow(),
    stopCode: text("stop_code"),
    resumePhase: text("resume_phase"),
    requirementCodes: jsonb("requirement_codes").$type<string[]>().notNull().default([]),
    nextCheckAt: timestamp("next_check_at", { withTimezone: true }),

    strategistAgentId: uuid("strategist_agent_id"),
    strategistApprovalId: uuid("strategist_approval_id"),

    planningBudgetCents: integer("planning_budget_cents").notNull(),
    executionBudgetCapCents: integer("execution_budget_cap_cents"),
    projectBudgetPolicyId: uuid("project_budget_policy_id"),
    settingsSnapshot: jsonb("settings_snapshot").$type<Record<string, unknown>>().notNull(),

    stepSequence: integer("step_sequence").notNull().default(0),
    currentStep: text("current_step"),
    currentStepIssueId: uuid("current_step_issue_id"),
    currentStepStartedAt: timestamp("current_step_started_at", { withTimezone: true }),
    currentStepSettledAt: timestamp("current_step_settled_at", { withTimezone: true }),
    stepAttempts: integer("step_attempts").notNull().default(0),
    proposalRejections: integer("proposal_rejections").notNull().default(0),
    planRejections: integer("plan_rejections").notNull().default(0),
    clarificationRounds: integer("clarification_rounds").notNull().default(0),
    overCapReplans: integer("over_cap_replans").notNull().default(0),

    briefRevisionId: uuid("brief_revision_id"),
    briefSha256: text("brief_sha256"),
    planRevisionId: uuid("plan_revision_id"),
    planSha256: text("plan_sha256"),
    capabilitySnapshot: jsonb("capability_snapshot").$type<Record<string, unknown>>(),
    estimate: jsonb("estimate").$type<Record<string, unknown>>(),
    clarificationInteractionId: uuid("clarification_interaction_id"),
    approvalInteractionId: uuid("approval_interaction_id"),

    idempotencyKey: text("idempotency_key").notNull(),
    requestFingerprint: text("request_fingerprint").notNull(),
    createdByUserId: text("created_by_user_id"),
    createdByAgentId: uuid("created_by_agent_id"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    approvedByUserId: text("approved_by_user_id"),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    /** M2: the execution budget the board set at launch, on top of planning spend. */
    executionBudgetCents: integer("execution_budget_cents"),
    /** M2: project spend when the mission launched, so execution spend excludes planning. */
    launchSpendBaselineCents: text("launch_spend_baseline_cents"),
    launchedAt: timestamp("launched_at", { withTimezone: true }),
    launchedByUserId: text("launched_by_user_id"),
    /** M3: the plan revision the mission runs; a newer approved revision waits for Launch to apply it. Null means planRevisionId (M2 rows). */
    appliedPlanRevisionId: uuid("applied_plan_revision_id"),
    /** M3: the completed mission this one is a follow-up round of (same company and project). */
    parentMissionId: uuid("parent_mission_id"),
    /** M3: 1 for a new mission, parent + 1 for a follow-up round. */
    round: integer("round").notNull().default(1),
    /** M6 decision 8: `continue` for a round that carries on an imported mission's plan; null otherwise. */
    roundKind: text("round_kind"),
    /** M3: project spend when a follow-up round was created; its planning spend counts from here. */
    planningSpendBaselineCents: text("planning_spend_baseline_cents"),
    /** M3: the board's open change request while the plan is revised. */
    changeRequest: text("change_request"),
    /** M3: plan revisions so far (change requests and stale applies). */
    replanCount: integer("replan_count").notNull().default(0),
    /**
     * M4 decision 11: no new Strategist step starts before this time, while the
     * person uploads the request's files. Cleared by the inputs_ready command.
     */
    inputsHeldUntil: timestamp("inputs_held_until", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIdUq: unique("missions_company_id_uq").on(table.companyId, table.id),
    companyIdempotencyUq: uniqueIndex("missions_company_idempotency_uq").on(table.companyId, table.idempotencyKey),
    rootIssueUq: uniqueIndex("missions_root_issue_uq").on(table.rootIssueId),
    companyPhaseIdx: index("missions_company_phase_idx").on(table.companyId, table.phase, table.createdAt),
    dueIdx: index("missions_next_check_idx").on(table.nextCheckAt)
      .where(sql`${table.nextCheckAt} is not null and ${table.phase} not in ('completed', 'cancelled', 'failed')`),
    stepIssueIdx: index("missions_current_step_issue_idx").on(table.currentStepIssueId)
      .where(sql`${table.currentStepIssueId} is not null`),
    parentIdx: index("missions_parent_mission_idx").on(table.companyId, table.parentMissionId)
      .where(sql`${table.parentMissionId} is not null`),
    parentCompanyFk: foreignKey({
      columns: [table.companyId, table.parentMissionId],
      foreignColumns: [table.companyId, table.id],
      name: "missions_parent_company_fk",
    }),
    projectCompanyFk: foreignKey({
      columns: [table.companyId, table.projectId],
      foreignColumns: [projects.companyId, projects.id],
      name: "missions_project_company_fk",
    }),
    rootIssueCompanyFk: foreignKey({
      columns: [table.companyId, table.rootIssueId],
      foreignColumns: [issues.companyId, issues.id],
      name: "missions_root_issue_company_fk",
    }),
    stepIssueCompanyFk: foreignKey({
      columns: [table.companyId, table.currentStepIssueId],
      foreignColumns: [issues.companyId, issues.id],
      name: "missions_step_issue_company_fk",
    }),
    strategistCompanyFk: foreignKey({
      columns: [table.companyId, table.strategistAgentId],
      foreignColumns: [agents.companyId, agents.id],
      name: "missions_strategist_company_fk",
    }),
  }),
);

/**
 * Every brief or plan proposal a Strategist run submitted, accepted or not.
 * Rejected proposals keep their validation issues so the next attempt (and a
 * person) can see why. At most one accepted proposal per step sequence.
 */
export const missionProposals = pgTable(
  "mission_proposals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    missionId: uuid("mission_id").notNull(),
    step: text("step").notNull(),
    stepSequence: integer("step_sequence").notNull(),
    /** The run that submitted it; null for a proposal imported with a mission (M5 decision 17). */
    runId: uuid("run_id"),
    agentId: uuid("agent_id"),
    status: text("status").notNull(),
    payloadSha256: text("payload_sha256").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>(),
    validationIssues: jsonb("validation_issues").$type<Array<{ code: string; path: string; message: string }>>().notNull().default([]),
    documentRevisionId: uuid("document_revision_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    missionCompanyFk: foreignKey({
      columns: [table.companyId, table.missionId],
      foreignColumns: [missions.companyId, missions.id],
      name: "mission_proposals_mission_company_fk",
    }),
    missionCreatedIdx: index("mission_proposals_mission_created_idx").on(table.missionId, table.createdAt),
    acceptedPerStepUq: uniqueIndex("mission_proposals_accepted_step_uq")
      .on(table.missionId, table.stepSequence)
      .where(sql`${table.status} = 'accepted'`),
    runPayloadUq: uniqueIndex("mission_proposals_run_payload_uq").on(table.missionId, table.runId, table.payloadSha256),
  }),
);

/**
 * M2: one row per role of a launched mission. Claimed before a hire, so a
 * retried reconcile pass never hires the same role twice; the hired agent also
 * carries `metadata.missionId` and `metadata.missionRoleKey` for crash recovery.
 */
export const missionRoles = pgTable(
  "mission_roles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    missionId: uuid("mission_id").notNull(),
    roleKey: text("role_key").notNull(),
    mode: text("mode").notNull(),
    /** pending | hiring | awaiting_approval | ready | failed */
    status: text("status").notNull().default("pending"),
    agentId: uuid("agent_id"),
    hireApprovalId: uuid("hire_approval_id"),
    /** The spending class shown in the approved estimate. */
    expectedSpendingClass: text("expected_spending_class"),
    /**
     * M6 decision 1: what the agent's billing looked like when the mission last
     * accepted it (adapter, model, AI connection, Orqestra's key, skills and the
     * predicted class), as canonical JSON. An edit that changes it is a mission event.
     */
    agentBillingFingerprint: text("agent_billing_fingerprint"),
    /** M6 decision 2: the agent's configuration revision at that time; Undo rolls back to it. */
    agentConfigRevisionId: uuid("agent_config_revision_id"),
    /** M6 decision 4: catalog skill ids the mission added to its hire; a role change removes only these. */
    skills: jsonb("skills").$type<string[]>().notNull().default([]),
    failureCode: text("failure_code"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    missionRoleUq: uniqueIndex("mission_roles_mission_role_uq").on(table.missionId, table.roleKey),
    missionCompanyFk: foreignKey({
      columns: [table.companyId, table.missionId],
      foreignColumns: [missions.companyId, missions.id],
      name: "mission_roles_mission_company_fk",
    }),
    agentCompanyFk: foreignKey({
      columns: [table.companyId, table.agentId],
      foreignColumns: [agents.companyId, agents.id],
      name: "mission_roles_agent_company_fk",
    }),
  }),
);

/**
 * M2: one row per task-graph node of a launched mission, pointing at the
 * ordinary task created for it. The reconciler reads progress through it.
 */
export const missionNodes = pgTable(
  "mission_nodes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    missionId: uuid("mission_id").notNull(),
    nodeKey: text("node_key").notNull(),
    kind: text("kind").notNull(),
    roleKey: text("role_key").notNull(),
    /** Topological position: blockers always have a lower position. */
    position: integer("position").notNull(),
    issueId: uuid("issue_id"),
    /** M3: rework rounds a failed check has started (verification nodes only). */
    reworkRound: integer("rework_round").notNull().default(0),
    /** M3: when the latest rework round was requested; the check failed again only if it started after this. */
    reworkRequestedAt: timestamp("rework_requested_at", { withTimezone: true }),
    /**
     * M6 decision 6 (S34): a started dependent of reworked work whose task was
     * not done yet; it is sent back for this round once its task is done.
     */
    reworkPendingRound: integer("rework_pending_round"),
    /** M6: the failed check of that round, named in the comment. */
    reworkPendingCheckKey: text("rework_pending_check_key"),
    /** M3: a revision removed this node; its task was cancelled and the mission no longer follows it. */
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    /** M3: the plan revision that added (or brought back) this node; part of its task's idempotency key. */
    addedInRevisionId: uuid("added_in_revision_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    missionNodeUq: uniqueIndex("mission_nodes_mission_node_uq").on(table.missionId, table.nodeKey),
    issueUq: uniqueIndex("mission_nodes_issue_uq").on(table.issueId).where(sql`${table.issueId} is not null`),
    missionCompanyFk: foreignKey({
      columns: [table.companyId, table.missionId],
      foreignColumns: [missions.companyId, missions.id],
      name: "mission_nodes_mission_company_fk",
    }),
    issueCompanyFk: foreignKey({
      columns: [table.companyId, table.issueId],
      foreignColumns: [issues.companyId, issues.id],
      name: "mission_nodes_issue_company_fk",
    }),
  }),
);

/**
 * M4: a request a person started typing but has not sent. Private to its
 * author: every read and write is scoped to the company and the user. The id
 * is made by the client, so autosave is an idempotent upsert.
 */
export const missionDrafts = pgTable(
  "mission_drafts",
  {
    id: uuid("id").primaryKey(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    userId: text("user_id").notNull(),
    prompt: text("prompt").notNull(),
    /** A draft of a follow-up round (M3) of this mission. */
    parentMissionId: uuid("parent_mission_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    authorIdx: index("mission_drafts_author_idx").on(table.companyId, table.userId, table.updatedAt),
    parentCompanyFk: foreignKey({
      columns: [table.companyId, table.parentMissionId],
      foreignColumns: [missions.companyId, missions.id],
      name: "mission_drafts_parent_company_fk",
    }),
  }),
);

/**
 * M5: one row per settled run of a mission that the billing check read. A
 * run is checked once. A contradiction pauses the mission; resuming accepts
 * it, and the agent's later runs no longer pause the mission.
 */
export const missionRunChecks = pgTable(
  "mission_run_checks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    missionId: uuid("mission_id").notNull(),
    runId: uuid("run_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    /** The class the estimate approved for the agent, or null when the mission has none for it. */
    expectedClass: text("expected_class"),
    /** Counts of the run's cost events: unpricedMeteredEvents, pricedMeteredEvents, subscriptionEvents. */
    observed: jsonb("observed").$type<{ unpricedMeteredEvents: number; pricedMeteredEvents: number; subscriptionEvents: number }>().notNull(),
    contradicts: boolean("contradicts").notNull(),
    /** A person resumed the mission after this contradiction. */
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    runUq: uniqueIndex("mission_run_checks_run_uq").on(table.missionId, table.runId),
    missionIdx: index("mission_run_checks_mission_idx").on(table.companyId, table.missionId, table.checkedAt),
    missionCompanyFk: foreignKey({
      columns: [table.companyId, table.missionId],
      foreignColumns: [missions.companyId, missions.id],
      name: "mission_run_checks_mission_company_fk",
    }),
  }),
);
