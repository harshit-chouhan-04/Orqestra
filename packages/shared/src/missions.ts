import { z } from "zod";

/**
 * Orqestra Missions. M1: prompt -> brief -> workforce proposal -> task graph
 * -> cost estimate -> approved plan. M2: launch -> staff the roles -> create
 * the tasks -> run under the execution budget -> report. These contracts are shared by the server mission module, the
 * Strategist's proposal endpoints and the board UI.
 *
 * Every schema that validates model output is `.strict()` and bounded, so a
 * proposal is either fully valid or rejected with a structured error.
 */

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export const MISSION_PHASES = [
  "initializing",
  "awaiting_strategist",
  "understanding",
  "clarifying",
  "planning",
  "awaiting_approval",
  "approved",
  "staffing",
  "executing",
  // M3: the Strategist revises the plan of a launched mission after a change request.
  "replanning",
  "completed",
  "blocked",
  "paused",
  "cancelled",
  "failed",
] as const;
export type MissionPhase = (typeof MISSION_PHASES)[number];

export const MISSION_TERMINAL_PHASES = ["completed", "cancelled", "failed"] as const satisfies readonly MissionPhase[];
export type MissionTerminalPhase = (typeof MISSION_TERMINAL_PHASES)[number];

/** Phases a blocked or paused mission may return to. */
export const MISSION_RESUME_PHASES = [
  "awaiting_strategist",
  "understanding",
  "planning",
  "awaiting_approval",
  "staffing",
  "executing",
  "replanning",
] as const satisfies readonly MissionPhase[];
export type MissionResumePhase = (typeof MISSION_RESUME_PHASES)[number];

export function isMissionTerminalPhase(phase: string): phase is MissionTerminalPhase {
  return (MISSION_TERMINAL_PHASES as readonly string[]).includes(phase);
}

/** The info string of the fenced JSON block that carries a mission document's machine-readable data. */
export const MISSION_DATA_FENCE = "mission-data";

/** The built-in agent key of the missions planner. */
export const MISSION_STRATEGIST_BUILT_IN_KEY = "strategist";
/** M5 decision 19: the catalog skill that holds the Strategist's step protocol. */
export const MISSION_PLANNING_SKILL_ID = "paperclipai:bundled:paperclip-operations:mission-planning";

/**
 * Built-in agents that stay hidden until their experimental flag is on (an
 * agent that already exists is always shown, so it can be managed).
 */
export const FEATURE_GATED_BUILT_IN_AGENT_KEYS: Readonly<Record<string, "enableMissions">> = {
  [MISSION_STRATEGIST_BUILT_IN_KEY]: "enableMissions",
};

/** `replan` (M3) revises the plan of a launched mission; it records a plan proposal. */
export const MISSION_STEPS = ["brief", "plan", "replan"] as const;
export type MissionStep = (typeof MISSION_STEPS)[number];

/** Why the Strategist cannot run a step yet. Each maps to one UI action. */
export const MISSION_REQUIREMENT_CODES = [
  "strategist_not_provisioned",
  "strategist_requires_admin",
  "strategist_pending_approval",
  "strategist_rejected",
  "strategist_needs_setup",
  "strategist_preparing",
  "strategist_model_unpriced",
  "strategist_budget_missing",
  "strategist_limits_missing",
  "strategist_runtime_unsupported",
  "strategist_paused",
  "strategist_terminated",
] as const;
export type MissionRequirementCode = (typeof MISSION_REQUIREMENT_CODES)[number];

export const MISSION_STOP_CODES = [
  "root_cancelled",
  "user_cancelled",
  "strategist_rejected",
  "strategist_setup_stalled",
  "clarification_rounds_exceeded",
  "clarification_unanswered",
  "step_attempts_exhausted",
  "brief_invalid",
  "plan_invalid",
  "estimate_over_cap",
  "plan_rejection_limit",
  "planning_budget_exhausted",
  "budget_hard_stop",
  "project_archived",
  // M2: staffing and execution.
  "role_model_unset",
  "role_spending_class_changed",
  "role_hire_rejected",
  "role_agent_unavailable",
  "role_hire_failed",
  "execution_budget_reached",
  // Credits (Orqestra step 2): a run was refused because the workspace is out of credits.
  "credits_exhausted",
  "node_cancelled",
  "verification_failed",
  "stalled",
  // M3: rework after a failed check.
  "rework_limit_reached",
  "rework_used_downstream",
  // M3: a stale revision would go back to replanning, but the mission used its revisions.
  "replan_limit",
  // M4: an attached mission spent its own execution budget; the shared project's stop still has room.
  "mission_budget_reached",
  // M5: a run was billed in a way its approved spending class did not predict.
  "run_billing_unexpected",
  // M5 decision 17: the mission came from a company bundle while it was still running; it is history.
  "imported",
  // M6 decision 1: someone edited a staffed role's agent so it is billed in another class.
  "role_agent_changed",
] as const;
export type MissionStopCode = (typeof MISSION_STOP_CODES)[number];

// ---------------------------------------------------------------------------
// Spending classes (how a Strategist run's spend can be bounded)
// ---------------------------------------------------------------------------

/**
 * - `live_priced`: usage is priced while the run streams; a hard stop cancels it.
 * - `end_priced`: usage is priced only when the run ends; only the timeout
 *   bounds one run, the hard stop applies from the next admission.
 * - `subscription`: billed by a subscription login; no metered spend.
 * - `unpriced`: metered usage the budget system cannot price.
 */
export const MISSION_SPENDING_CLASSES = ["live_priced", "end_priced", "subscription", "unpriced"] as const;
export type MissionSpendingClass = (typeof MISSION_SPENDING_CLASSES)[number];

export const MISSION_ALLOWED_STRATEGIST_SPENDING_CLASSES: readonly MissionSpendingClass[] = [
  "live_priced",
  "end_priced",
  "subscription",
];

// ---------------------------------------------------------------------------
// Brief
// ---------------------------------------------------------------------------

export const MISSION_WORK_TYPES = [
  "software", "research", "marketing", "content", "data", "finance", "product", "operations", "mixed",
] as const;
export type MissionWorkType = (typeof MISSION_WORK_TYPES)[number];

export const MISSION_COMPLEXITY_TIERS = ["S", "M", "L", "XL"] as const;
export type MissionComplexityTier = (typeof MISSION_COMPLEXITY_TIERS)[number];

export const MISSION_DELIVERABLE_KINDS = [
  "code_repository", "pull_request", "deployed_app", "document", "report", "spreadsheet",
  "presentation", "dataset", "media", "other",
] as const;
export const MISSION_CONSTRAINT_KINDS = ["deadline", "budget", "technology", "compliance", "scope", "style", "other"] as const;
export const MISSION_VERIFICATION_METHODS = ["automated_check", "independent_review", "human_review"] as const;
export type MissionVerificationMethod = (typeof MISSION_VERIFICATION_METHODS)[number];

const missionKeySchema = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "Use a short lowercase key (a-z, 0-9, _ or -)");
const shortText = (max: number) => z.string().trim().min(1).max(max);

export const missionDeliverableSchema = z.object({
  key: missionKeySchema,
  title: shortText(200),
  kind: z.enum(MISSION_DELIVERABLE_KINDS),
  description: shortText(2000),
  required: z.boolean(),
}).strict();

export const missionRequirementSchema = z.object({
  key: missionKeySchema,
  text: shortText(1000),
  priority: z.enum(["must", "should", "could"]),
  source: z.enum(["stated", "inferred"]),
}).strict();

export const missionConstraintSchema = z.object({
  key: missionKeySchema,
  kind: z.enum(MISSION_CONSTRAINT_KINDS),
  text: shortText(1000),
}).strict();

export const missionAcceptanceCriterionSchema = z.object({
  key: missionKeySchema,
  text: shortText(1000),
  deliverableKeys: z.array(missionKeySchema).min(1).max(10),
  verification: z.enum(MISSION_VERIFICATION_METHODS),
  method: shortText(1000),
}).strict();

export const missionAmbiguitySchema = z.object({
  key: missionKeySchema,
  question: shortText(500),
  blocking: z.boolean(),
  options: z.array(shortText(200)).min(2).max(6).optional(),
  defaultAssumption: shortText(1000).optional(),
}).strict();

export const missionBriefSchema = z.object({
  version: z.literal(1),
  objective: z.string().trim().min(10).max(2000),
  outcomeSummary: shortText(4000),
  workType: z.enum(MISSION_WORK_TYPES),
  secondaryWorkTypes: z.array(z.enum(MISSION_WORK_TYPES)).max(3).default([]),
  complexityTier: z.enum(MISSION_COMPLEXITY_TIERS),
  complexityRationale: shortText(2000),
  deliverables: z.array(missionDeliverableSchema).min(1).max(20),
  requirements: z.array(missionRequirementSchema).max(60).default([]),
  constraints: z.array(missionConstraintSchema).max(30).default([]),
  acceptanceCriteria: z.array(missionAcceptanceCriterionSchema).min(1).max(40),
  assumptions: z.array(shortText(1000)).max(20).default([]),
  ambiguities: z.array(missionAmbiguitySchema).max(10).default([]),
  outOfScope: z.array(shortText(1000)).max(20).default([]),
}).strict();
export type MissionBrief = z.infer<typeof missionBriefSchema>;

// ---------------------------------------------------------------------------
// Workforce proposal
// ---------------------------------------------------------------------------

export const MISSION_ROLE_KINDS = ["lead", "producer", "verifier", "coordinator"] as const;
export type MissionRoleKind = (typeof MISSION_ROLE_KINDS)[number];
export const MISSION_MODEL_TIERS = ["frontier", "strong", "fast"] as const;
export type MissionModelTier = (typeof MISSION_MODEL_TIERS)[number];
export const MISSION_TOOL_REQUIREMENTS = ["web_research", "code_execution", "browser", "file_generation", "git"] as const;
export type MissionToolRequirement = (typeof MISSION_TOOL_REQUIREMENTS)[number];

export const missionRoleStaffingSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("reuse"), agentId: z.string().uuid(), rationale: shortText(1000) }).strict(),
  z.object({ mode: z.literal("hire"), rationale: shortText(1000) }).strict(),
]);

export const missionRoleSchema = z.object({
  roleKey: missionKeySchema,
  title: shortText(120),
  kind: z.enum(MISSION_ROLE_KINDS),
  responsibilities: z.array(shortText(500)).min(1).max(10),
  capabilities: z.array(shortText(120)).min(1).max(15),
  modelTier: z.enum(MISSION_MODEL_TIERS),
  requiresTools: z.array(z.enum(MISSION_TOOL_REQUIREMENTS)).max(5).default([]),
  reportsToRoleKey: missionKeySchema.nullable(),
  staffing: missionRoleStaffingSchema,
  /** M5 decision 20: catalog skill ids the hire gets attached (from the snapshot's `catalogSkills`). */
  skills: z.array(z.string().trim().min(1).max(200)).max(5).default([]),
}).strict();
export type MissionRole = z.infer<typeof missionRoleSchema>;

export const missionWorkforceProposalSchema = z.object({
  version: z.literal(1),
  roles: z.array(missionRoleSchema).min(1).max(13),
}).strict();
export type MissionWorkforceProposal = z.infer<typeof missionWorkforceProposalSchema>;

// ---------------------------------------------------------------------------
// Task graph
// ---------------------------------------------------------------------------

export const MISSION_NODE_KINDS = ["production", "verification", "coordination", "publish"] as const;
export type MissionNodeKind = (typeof MISSION_NODE_KINDS)[number];
export const MISSION_EFFORT_SIZES = ["XS", "S", "M", "L", "XL"] as const;
export type MissionEffortSize = (typeof MISSION_EFFORT_SIZES)[number];

export const missionGraphNodeSchema = z.object({
  key: missionKeySchema,
  title: shortText(200),
  description: shortText(4000),
  kind: z.enum(MISSION_NODE_KINDS),
  ownerRoleKey: missionKeySchema,
  workstream: missionKeySchema,
  dependsOn: z.array(missionKeySchema).max(10).default([]),
  producesDeliverableKeys: z.array(missionKeySchema).max(5).default([]),
  verifiesNodeKeys: z.array(missionKeySchema).max(10).default([]),
  acceptanceCriteriaKeys: z.array(missionKeySchema).max(10).default([]),
  effort: z.enum(MISSION_EFFORT_SIZES),
  /**
   * M5 decision 12: a publish node sends one deliverable through a write tool
   * of an Apps connection. A person confirms each call (decision 13).
   */
  publish: z.object({
    connectionId: z.string().uuid(),
    toolName: shortText(200),
    deliverableKey: missionKeySchema,
  }).strict().optional(),
}).strict();
export type MissionGraphNode = z.infer<typeof missionGraphNodeSchema>;

export const missionGraphSchema = z.object({
  version: z.literal(1),
  nodes: z.array(missionGraphNodeSchema).min(1).max(60),
}).strict();
export type MissionGraph = z.infer<typeof missionGraphSchema>;

/** One deterministic rule failure, addressed by a JSON path into the proposal. */
export interface MissionValidationIssue {
  code: string;
  path: string;
  message: string;
}

// ---------------------------------------------------------------------------
// Settings (code defaults < instance < company; request override <= max)
// ---------------------------------------------------------------------------

export const missionModelPreferenceSchema = z.object({
  adapterType: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(200),
}).strict();
export type MissionModelPreference = z.infer<typeof missionModelPreferenceSchema>;

const modelPreferenceListSchema = z.array(missionModelPreferenceSchema).max(20);
export const missionModelPreferencesSchema = z.object({
  frontier: modelPreferenceListSchema.optional(),
  strong: modelPreferenceListSchema.optional(),
  fast: modelPreferenceListSchema.optional(),
}).strict();
export type MissionModelPreferences = z.infer<typeof missionModelPreferencesSchema>;

const cents = (max: number) => z.number().int().min(0).max(max);

/** Every key optional: what an instance or company overrides. */
export const missionSettingsOverrideSchema = z.object({
  planningBudgetDefaultCents: cents(1_000_000).optional(),
  planningBudgetMaxCents: cents(1_000_000).optional(),
  strategistMonthlyBudgetCents: cents(10_000_000).optional(),
  strategistRunReservationCents: cents(1_000_000).optional(),
  strategistMaxDailyCostCents: cents(10_000_000).optional(),
  strategistRunTimeoutSec: z.number().int().min(60).max(7_200).optional(),
  strategistMaxTurnsPerRun: z.number().int().min(1).max(500).optional(),
  strategistMaxConcurrentRuns: z.number().int().min(1).max(10).optional(),
  strategistSetupTimeoutHours: z.number().int().min(1).max(24 * 60).optional(),
  maxActiveMissionsPerCompany: z.number().int().min(1).max(1_000).optional(),
  roleMonthlyBudgetCents: cents(10_000_000).optional(),
  executionRunReservationCents: cents(1_000_000).optional(),
  stallTimeoutHours: z.number().int().min(1).max(24 * 60).optional(),
  maxReworkRounds: z.number().int().min(0).max(10).optional(),
  maxReplans: z.number().int().min(0).max(20).optional(),
  requirePricedModelsForRoles: z.boolean().optional(),
  modelPreferences: missionModelPreferencesSchema.optional(),
}).strict();
export type MissionSettingsOverride = z.infer<typeof missionSettingsOverrideSchema>;

export interface MissionSettings {
  planningBudgetDefaultCents: number;
  planningBudgetMaxCents: number;
  strategistMonthlyBudgetCents: number;
  strategistRunReservationCents: number;
  strategistMaxDailyCostCents: number;
  strategistRunTimeoutSec: number;
  strategistMaxTurnsPerRun: number;
  strategistMaxConcurrentRuns: number;
  strategistSetupTimeoutHours: number;
  maxActiveMissionsPerCompany: number;
  /** Monthly hard stop on each agent a mission hires. */
  roleMonthlyBudgetCents: number;
  /** Per-run reservation on the mission project once it executes. */
  executionRunReservationCents: number;
  /** No node task changes for this long stops the mission as `stalled`. */
  stallTimeoutHours: number;
  /** Times a failed check sends its work back before the mission stops; 0 turns rework off. */
  maxReworkRounds: number;
  /** Plan revisions (change requests and stale applies) a launched mission may have; 0 turns change requests off. */
  maxReplans: number;
  requirePricedModelsForRoles: boolean;
  modelPreferences: Required<{ [K in MissionModelTier]: MissionModelPreference[] }>;
}
export type MissionSettingKey = keyof MissionSettings;

export const MISSION_SETTINGS_DEFAULTS: MissionSettings = {
  planningBudgetDefaultCents: 300,
  planningBudgetMaxCents: 2_000,
  strategistMonthlyBudgetCents: 2_000,
  strategistRunReservationCents: 150,
  strategistMaxDailyCostCents: 1_000,
  strategistRunTimeoutSec: 900,
  strategistMaxTurnsPerRun: 40,
  strategistMaxConcurrentRuns: 2,
  strategistSetupTimeoutHours: 168,
  maxActiveMissionsPerCompany: 10,
  roleMonthlyBudgetCents: 5_000,
  executionRunReservationCents: 150,
  stallTimeoutHours: 72,
  maxReworkRounds: 2,
  maxReplans: 3,
  requirePricedModelsForRoles: false,
  modelPreferences: { frontier: [], strong: [], fast: [] },
};

export type MissionSettingSource = "code" | "instance" | "company";

export interface MissionSettingsView {
  effective: MissionSettings;
  sources: Record<MissionSettingKey, MissionSettingSource>;
  company: { settings: MissionSettingsOverride; version: number };
  instance: MissionSettingsOverride;
}

export const updateMissionSettingsSchema = z.object({
  settings: missionSettingsOverrideSchema,
  expectedVersion: z.number().int().min(0),
}).strict();
export type UpdateMissionSettings = z.infer<typeof updateMissionSettingsSchema>;

// ---------------------------------------------------------------------------
// API inputs
// ---------------------------------------------------------------------------

export const MISSION_PROMPT_MAX_LENGTH = 20_000;

export const createMissionSchema = z.object({
  prompt: z.string().trim().min(10).max(MISSION_PROMPT_MAX_LENGTH),
  idempotencyKey: z.string().trim().min(8).max(200),
  /** Where the work goes. Left out for a follow-up round, which continues its parent's project. */
  project: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("create"), name: z.string().trim().min(1).max(200).optional() }).strict(),
    z.object({ mode: z.literal("attach"), projectId: z.string().uuid() }).strict(),
  ]).optional(),
  /** M3: a follow-up round of a completed mission, in the same project. */
  parentMissionId: z.string().uuid().optional(),
  /** M4: the sender's draft this request was written in; it is deleted with the create. */
  draftId: z.string().uuid().optional(),
  /**
   * M4 decision 11: files follow on the root task. Planning waits for the
   * `inputs-ready` command, or MISSION_INPUTS_HOLD_MS at most.
   */
  attachmentsPending: z.boolean().optional(),
  planningBudgetCents: cents(1_000_000).optional(),
  executionBudgetCapCents: cents(100_000_000).optional(),
  constraints: z.array(shortText(1000)).max(20).optional(),
}).strict().refine((body) => (body.project === undefined) !== (body.parentMissionId === undefined), {
  message: "Give either a project or a parentMissionId",
  path: ["project"],
});
export type CreateMission = z.infer<typeof createMissionSchema>;

/** M4: how many unsent drafts one person keeps in one company. */
export const MISSION_DRAFT_LIMIT = 50;

/** M4: an unsent request, private to the person who wrote it. */
export interface MissionDraft {
  id: string;
  prompt: string;
  /** Set when the draft is a follow-up round of this mission. */
  parentMissionId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** M4: autosave of one draft. The id comes from the client, so a retried save changes nothing. */
export const saveMissionDraftSchema = z.object({
  prompt: z.string().trim().min(1).max(MISSION_PROMPT_MAX_LENGTH),
  parentMissionId: z.string().uuid().nullable().optional(),
}).strict();
export type SaveMissionDraft = z.infer<typeof saveMissionDraftSchema>;

export const missionBriefProposalSchema = z.object({
  stepSequence: z.number().int().min(1),
  brief: z.unknown(),
}).strict();

/**
 * M5 decisions 15-18: a mission in a company bundle, as history. Agents, tasks,
 * projects and earlier rounds are named by the bundle's slugs; approvals,
 * interactions, runs and budget policies are not carried.
 */
export const portableMissionSchema = z.object({
  slug: z.string().min(1).max(200),
  title: z.string().min(1).max(500),
  prompt: z.string().max(100_000),
  constraints: z.array(z.string()).max(100).default([]),
  phase: z.enum(MISSION_PHASES),
  stopCode: z.string().max(100).nullable().default(null),
  round: z.number().int().min(1).default(1),
  parentSlug: z.string().max(200).nullable().default(null),
  goalTitle: z.string().max(500).nullable().default(null),
  projectSlug: z.string().max(200).nullable(),
  rootTaskSlug: z.string().min(1).max(200),
  planningBudgetCents: z.number().int().min(0),
  executionBudgetCents: z.number().int().min(0).nullable().default(null),
  settings: z.record(z.string(), z.unknown()).default({}),
  estimate: z.record(z.string(), z.unknown()).nullable().default(null),
  brief: missionBriefSchema.nullable().default(null),
  plan: z.object({
    workforce: missionWorkforceProposalSchema,
    graph: missionGraphSchema,
    narrativeMarkdown: z.string().max(20_000).default(""),
  }).nullable().default(null),
  roles: z.array(z.object({ roleKey: missionKeySchema, mode: z.string().max(50), agentSlug: z.string().max(200).nullable() })).max(50).default([]),
  nodes: z.array(z.object({
    nodeKey: missionKeySchema, kind: z.string().max(50), roleKey: missionKeySchema, position: z.number().int().min(0),
    taskSlug: z.string().max(200).nullable(), retired: z.boolean().default(false),
  })).max(200).default([]),
  createdAt: z.string().datetime(),
  launchedAt: z.string().datetime().nullable().default(null),
});
export type PortableMission = z.infer<typeof portableMissionSchema>;

export const missionPlanProposalSchema = z.object({
  stepSequence: z.number().int().min(1),
  workforce: z.unknown(),
  graph: z.unknown(),
  narrativeMarkdown: z.string().max(20_000).default(""),
}).strict();

export const missionPhaseCommandSchema = z.object({
  expectedPhaseVersion: z.number().int().min(0),
}).strict();

/** M6 decision 8: carries on a mission imported while it ran, as a new round with its plan. No fields. */
export const continueMissionSchema = z.object({}).strict();

/** M6 decision 7: moves a stopped mission, or one not launched yet, to another project of the company. */
export const moveMissionSchema = z.object({
  expectedPhaseVersion: z.number().int().min(0),
  projectId: z.string().uuid(),
}).strict();
export type MoveMission = z.infer<typeof moveMissionSchema>;

/** M6 decision 3: moves a hired role's agent to another model candidate, and sets its mission skills. */
export const changeMissionRoleSchema = z.object({
  expectedPhaseVersion: z.number().int().min(0),
  adapterType: z.string().trim().min(1).max(100),
  model: z.string().trim().min(1).max(200),
  /** The shared AI connection of the candidate, when it runs on one. */
  connectionId: z.string().uuid().nullable().default(null),
  skills: z.array(z.string().trim().min(1).max(200)).max(5).default([]),
}).strict();
export type ChangeMissionRole = z.infer<typeof changeMissionRoleSchema>;

/** M6 decision 2: puts back the agent of a role whose edit paused the mission. */
export const undoMissionAgentChangeSchema = z.object({
  expectedPhaseVersion: z.number().int().min(0),
  roleKey: missionKeySchema,
}).strict();
export type UndoMissionAgentChange = z.infer<typeof undoMissionAgentChangeSchema>;

export const resumeMissionSchema = z.object({
  expectedPhaseVersion: z.number().int().min(0),
  planningBudgetCents: cents(1_000_000).optional(),
  /** M4: a mission stopped at its own budget resumes with a larger execution budget. */
  executionBudgetCents: cents(100_000_000).optional(),
}).strict();

/** Starts execution of an approved plan (M2). Approving a plan never spends money; launching does. */
export const launchMissionSchema = z.object({
  expectedPhaseVersion: z.number().int().min(0),
  executionBudgetCents: cents(100_000_000).refine((value) => value > 0, "The execution budget must be more than zero"),
  /** Required when the estimate is `partial`: some roles' cost is not known in advance. */
  acknowledgeUnpricedWork: z.boolean().default(false),
}).strict();
export type LaunchMission = z.infer<typeof launchMissionSchema>;

/** M3: the board asks a launched mission for changes; the Strategist revises the plan. */
export const MISSION_CHANGE_REQUEST_MAX_LENGTH = 5_000;
export const missionChangeRequestSchema = z.object({
  expectedPhaseVersion: z.number().int().min(0),
  text: z.string().trim().min(1).max(MISSION_CHANGE_REQUEST_MAX_LENGTH),
  /** M4: files for the change follow on the root task; the revision waits for them as a new request does. */
  attachmentsPending: z.boolean().optional(),
}).strict();

/** M4 decision 11: the longest a request waits for its files before planning starts anyway. */
export const MISSION_INPUTS_HOLD_MS = 30 * 60_000;
export type MissionChangeRequest = z.infer<typeof missionChangeRequestSchema>;

export const cancelMissionSchema = z.object({
  expectedPhaseVersion: z.number().int().min(0),
  reason: z.string().trim().max(1000).optional(),
}).strict();

// ---------------------------------------------------------------------------
// Estimates and views
// ---------------------------------------------------------------------------

export const MISSION_ESTIMATE_COMPLETENESS = ["complete", "partial", "unavailable"] as const;
export type MissionEstimateCompleteness = (typeof MISSION_ESTIMATE_COMPLETENESS)[number];

export const MISSION_ESTIMATE_EXCLUSION_REASONS = ["unpriced", "subscription", "no_eligible_model"] as const;
export type MissionEstimateExclusionReason = (typeof MISSION_ESTIMATE_EXCLUSION_REASONS)[number];

export interface MissionCentsRange {
  lowCents: number;
  expectedCents: number;
  highCents: number;
}

export interface MissionEstimate {
  currency: "USD";
  estimatorVersion: string;
  completeness: MissionEstimateCompleteness;
  pricedNodeCount: number;
  totalNodeCount: number;
  /** Priced nodes only. Never a total unless `completeness` is `complete`. */
  pricedPortion: MissionCentsRange | null;
  exclusions: Array<{ roleKey: string; reason: MissionEstimateExclusionReason; nodeKeys: string[]; model: string | null }>;
  /** Present when the plan was checked against an execution cap. */
  capCheck: { capCents: number; withinCap: boolean; pricedPortionOnly: boolean } | null;
}

export interface MissionPlanningSpend {
  currency: "USD";
  budgetCents: number;
  /** Exact ledger value as a decimal string of cents. */
  spentCents: string;
  includesUnpricedUsage: boolean;
  accountingPending: boolean;
  /** Attach mode: the cap is checked before each step, not enforced mid-run. */
  softCap: boolean;
}

export interface MissionResolvedModel {
  adapterType: string;
  model: string;
  spendingClass: MissionSpendingClass;
  /** M5: the company AI connection the role runs on; absent when it runs on a server key. */
  connection?: { connectionId: string; name: string; provider: string } | null;
}

export interface MissionPlanRoleView {
  roleKey: string;
  title: string;
  kind: MissionRoleKind;
  staffing: "reuse" | "hire";
  agentId: string | null;
  modelTier: MissionModelTier;
  resolvedModel: MissionResolvedModel | null;
  unresolvedReason: string | null;
  nodeCount: number;
}

export interface MissionRequirementView {
  code: MissionRequirementCode;
  approvalId?: string | null;
  agentId?: string | null;
}

export interface MissionSummary {
  id: string;
  companyId: string;
  title: string;
  /** M3: the mission this one is a follow-up round of. */
  parentMissionId: string | null;
  /** M3: 1 for a new mission, the parent's round + 1 for a follow-up. */
  round: number;
  phase: MissionPhase;
  phaseVersion: number;
  rootIssueId: string;
  projectId: string;
  createdAt: string;
  updatedAt: string;
  /** M4: what a list row needs to show status, progress and spend without the full view. */
  digest: MissionDigest;
}

/**
 * M4 decision 13: the inputs a request's status, progress and cost need, built
 * by one server function for both the list and the full view, so a card and
 * its page cannot disagree. Wording stays in the clients.
 */
export interface MissionDigest {
  /** The kind of the interaction waiting on a person, if any. */
  openInteraction: string | null;
  /** A launched mission's plan revision is up for review or apply (M3). */
  revision: boolean;
  /** Approved changes of a launched mission wait to be applied (M3). */
  revisionPending: boolean;
  stopCode: MissionStopCode | null;
  requirementCodes: MissionRequirementCode[];
  terminal: boolean;
  launched: boolean;
  budgetPaused: boolean;
  team: { total: number; ready: number; awaitingApproval: number };
  /** Live steps; `withTask` of them have a task. `activeTitle` names the step when exactly one is active. */
  steps: { total: number; withTask: number; done: number; active: number; blocked: number; activeTitle: string | null };
  /** Planning plus work spend, as an exact decimal string of cents. */
  spentCents: string;
  /** M5: confirmations a person owes on the mission's tasks, such as a publish. */
  pendingConfirmations: number;
}

/** M5 decision 13 (S24): a confirmation an agent asked for on one of the mission's tasks. */
export interface MissionPendingConfirmation {
  interactionId: string;
  issueId: string;
  /** The plan node of the task, or null for the root or a step task. */
  nodeKey: string | null;
  prompt: string | null;
  createdAt: string;
}

/** M4 decision 15: list filters. Active is every unfinished phase. */
export const MISSION_LIST_STATES = ["active", "completed", "stopped"] as const;
export type MissionListState = (typeof MISSION_LIST_STATES)[number];

export const missionListQuerySchema = z.object({
  state: z.enum(MISSION_LIST_STATES).optional(),
  q: z.string().trim().min(1).max(200).optional(),
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict();
export type MissionListQuery = z.infer<typeof missionListQuerySchema>;

export interface MissionListPage {
  /** Newest first. */
  items: MissionSummary[];
  /** Pass as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
  /** Missions in each state, with the same title filter, across all pages. */
  counts: Record<MissionListState, number>;
}

export const MISSION_ROLE_STAFFING_STATUSES = ["pending", "hiring", "awaiting_approval", "ready", "failed"] as const;
export type MissionRoleStaffingStatus = (typeof MISSION_ROLE_STAFFING_STATUSES)[number];

export interface MissionTeamRoleView {
  roleKey: string;
  title: string;
  mode: "reuse" | "hire";
  status: MissionRoleStaffingStatus;
  agentId: string | null;
  agentName: string | null;
  hireApprovalId: string | null;
  spendingClass: MissionSpendingClass | null;
  failureCode: MissionStopCode | null;
  /** M6 decision 4: catalog skill ids the mission added to this role's hire. */
  skills: string[];
  /** M6 decision 3: the board can change this role's model or skills from the mission now. */
  canChange: boolean;
}

/** M6 decision 3: what a role can change to, from a fresh capability snapshot. */
export interface MissionRoleOptions {
  roleKey: string;
  canChange: boolean;
  /** Why it cannot change now, when it cannot. */
  reason: string | null;
  current: { adapterType: string | null; model: string | null; spendingClass: MissionSpendingClass | null; skills: string[] };
  models: Array<{ adapterType: string; model: string; spendingClass: MissionSpendingClass; connection: { connectionId: string; name: string; provider: string } | null }>;
  catalogSkills: Array<{ id: string; name: string; description: string }>;
}

export interface MissionNodeView {
  nodeKey: string;
  title: string;
  kind: MissionNodeKind;
  roleKey: string;
  issueId: string | null;
  identifier: string | null;
  status: string | null;
  assigneeAgentId: string | null;
  /** M3: times a failed check sent this step back; 0 when it was never redone. */
  reworkRound: number;
}

/** M3 decision 8: what an approved or proposed revision changes in the running plan. */
export interface MissionRevisionView {
  /** Steps that stay as they are. */
  keptCount: number;
  changed: Array<{ nodeKey: string; title: string }>;
  added: Array<{ nodeKey: string; title: string }>;
  removed: Array<{ nodeKey: string; title: string }>;
  newRoles: Array<{ roleKey: string; title: string }>;
  droppedRoles: Array<{ roleKey: string; title: string }>;
  /**
   * The revised plan's estimate minus the running plan's, per bound. Null when
   * either estimate is not complete. A bound can be negative.
   */
  extraCents: MissionCentsRange | null;
}

export interface MissionExecutionView {
  budgetCents: number;
  /** Exact ledger value of the mission project's spend after launch, as a decimal string of cents. */
  spentCents: string;
  includesUnpricedUsage: boolean;
  accountingPending: boolean;
  /** The project is paused by its hard stop. */
  budgetPaused: boolean;
  launchedAt: string;
  completedAt: string | null;
}

export interface MissionView extends MissionSummary {
  prompt: string;
  /**
   * Credits charged for this request's work (usage on Orqestra's key and own-key
   * fees), as micro-credits. Null while credits are off.
   */
  creditsUsedMicro: string | null;
  goalId: string;
  /** `continued` (M3): a follow-up round in the project its parent created. */
  projectMode: "created" | "attached" | "continued";
  /** M3: every round of this request, oldest first (this one included). */
  rounds: Array<{ id: string; round: number; phase: MissionPhase; title: string }>;
  resumePhase: MissionResumePhase | null;
  stop: { code: MissionStopCode; detail: Record<string, unknown> | null } | null;
  requirements: MissionRequirementView[];
  strategist: { agentId: string | null; status: string | null; spendingClass: MissionSpendingClass | null };
  step: { name: MissionStep | null; sequence: number; attempts: number; issueId: string | null };
  brief: { revisionId: string; workType: MissionWorkType; complexityTier: MissionComplexityTier } | null;
  plan: {
    revisionId: string;
    roles: MissionPlanRoleView[];
    newHireCount: number;
    nodeCount: number;
    criticalPathEffort: number;
    maxParallel: number;
  } | null;
  estimate: MissionEstimate | null;
  planning: MissionPlanningSpend;
  executionBudgetCapCents: number | null;
  openInteraction: { id: string; kind: string } | null;
  currency: "USD";
  approvedAt: string | null;
  terminalAt: string | null;
  /** M2: present once the mission is launched. */
  team: MissionTeamRoleView[];
  nodes: MissionNodeView[];
  execution: MissionExecutionView | null;
  /** The `report` document on the root task, once the mission completed. */
  report: { documentKey: "report"; issueId: string } | null;
  /** Why Launch is not available, or null when it is. */
  launchBlockers: string[];
  /** M3: the open change request, while the plan is being revised. */
  changeRequest: string | null;
  /** M3: plan revisions so far, and the limit. */
  replans: { count: number; max: number };
  /** M3: an approved revision waits to be applied with Launch. */
  revisionPending: boolean;
  /** M3: the change request action is available. */
  canRequestChanges: boolean;
  /** M3: the rework limit per step. */
  rework: { max: number };
  /** M3: the difference a revision makes, while it waits for approval or to be applied. */
  revision: MissionRevisionView | null;
  /** M4: planning waits for files until this time (ISO), or null. */
  inputsHeldUntil: string | null;
  /** M5: the run whose billing paused the mission, while a person has not resumed it. */
  billingMismatch: MissionBillingMismatch | null;
  /** M6 decision 1: edits that paused the mission, while it is paused for them. */
  agentChanges: MissionAgentChange[];
  /** M5: confirmations a person owes on the mission's tasks, oldest first. */
  pendingConfirmations: MissionPendingConfirmation[];
  /** M5: each deliverable of the brief and the outputs its producing tasks linked; null before launch. */
  deliverables: MissionDeliverableView[] | null;
}

export type MissionDeliverableKind = (typeof MISSION_DELIVERABLE_KINDS)[number];

/**
 * M5 decision 9: an output a producing task linked to a deliverable: a document
 * whose key is the deliverable key, or a work product whose metadata names it
 * (a file when it names an attachment, otherwise a link).
 */
export type MissionDeliverableOutput =
  | { type: "document"; issueId: string; key: string; title: string | null }
  | { type: "link"; issueId: string; workProductId: string; title: string; url: string | null }
  | { type: "file"; issueId: string; workProductId: string; title: string; attachmentId: string; filename: string | null; contentType: string | null };

export interface MissionDeliverableView {
  key: string;
  title: string;
  kind: MissionDeliverableKind;
  required: boolean;
  outputs: MissionDeliverableOutput[];
}

/** M6 decision 1: an edit to a staffed role's agent that changed how it is billed. */
export interface MissionAgentChange {
  roleKey: string;
  agentId: string;
  /** The class the mission had accepted, or null when it cannot tell. */
  fromClass: MissionSpendingClass | null;
  toClass: MissionSpendingClass;
  /** M6 decisions 2 and 4: only an agent the mission hired, with a revision to go back to. */
  canUndo: boolean;
}

/** M5: what a run's cost events showed, against the class its estimate approved. */
export interface MissionBillingMismatch {
  runId: string;
  agentId: string;
  /** The mission role the agent fills, or null for the Strategist. */
  roleKey: string | null;
  expectedClass: MissionSpendingClass;
  observed: { unpricedMeteredEvents: number; pricedMeteredEvents: number; subscriptionEvents: number };
  checkedAt: string;
}

export interface MissionContext {
  missionId: string;
  step: MissionStep;
  stepSequence: number;
  prompt: string;
  constraints: string[];
  brief: MissionBrief | null;
  clarificationAnswers: Array<{ question: string; answer: string }>;
  rejectionReasons: string[];
  previousErrors: MissionValidationIssue[];
  executionBudgetCapCents: number | null;
  capabilitySnapshot: unknown;
  /** M3: present on a `replan` step. */
  revision: MissionRevisionContext | null;
  /** M3 decision 16: present for a follow-up round. */
  parent: MissionParentContext | null;
  /** M4 decision 12: files on the root task, oldest first. Read each from `contentPath` with the run token. */
  attachments: MissionAttachmentContext[];
}

export interface MissionAttachmentContext {
  id: string;
  name: string;
  contentType: string;
  byteSize: number;
  contentPath: string;
}

/** M3 decision 16: what the earlier round produced, for a follow-up round to build on. */
export interface MissionParentContext {
  missionId: string;
  round: number;
  prompt: string;
  brief: MissionBrief | null;
  plan: { workforce: MissionWorkforceProposal; graph: MissionGraph } | null;
  /** The parent's `report` document, in markdown. */
  report: string | null;
  /** Documents on the parent's tasks; read them through the issue documents API. */
  documents: Array<{ nodeKey: string; issueId: string; identifier: string | null; key: string; title: string | null }>;
  /** Agents the parent hired or reused; a plan may `reuse` them (they are in the capability snapshot). */
  agents: Array<{ roleKey: string; agentId: string }>;
}

/** M3 decision 6: what the Strategist sees when it revises a running plan. */
export interface MissionRevisionContext {
  changeRequest: string;
  /** The plan the mission runs now. */
  currentPlan: { workforce: MissionWorkforceProposal; graph: MissionGraph };
  /** Every current node, and whether a revision must keep it unchanged. */
  nodes: Array<{
    nodeKey: string;
    status: string | null;
    /** Its task is done or was started: the revision keeps this node unchanged. */
    frozen: boolean;
    reworkRound: number;
  }>;
  /** Roles already staffed: a revision keeps their kind and staffing. */
  staffedRoleKeys: string[];
  execution: { budgetCents: number; spentCents: string };
}

/**
 * M3: the execution budget Launch suggests when it applies a revision: the
 * current budget plus the revision's extra estimate (high bound), when known.
 * The budget is a total for the mission, spend so far included.
 */
/** M5 decision 11: the API path of a mission's results download. */
export function missionDeliverablesDownloadPath(mission: Pick<MissionView, "companyId" | "id">): string {
  return `/api/companies/${mission.companyId}/missions/${mission.id}/deliverables.zip`;
}

/** M5: where a deliverable output opens: a link's URL, a file's download, or null for a document. */
export function missionDeliverableOutputHref(output: MissionDeliverableOutput): string | null {
  if (output.type === "link") return output.url;
  if (output.type === "file") return `/api/attachments/${output.attachmentId}/content?download=true`;
  return null;
}

/** M5 decision 8: where a role's model runs, as the board reads it. */
export function missionModelSourceLabel(resolved: Pick<MissionResolvedModel, "connection">): string {
  return resolved.connection ? `your ${resolved.connection.name} connection` : "server key";
}

export function suggestedRevisionBudgetCents(mission: Pick<MissionView, "execution" | "revision">): number {
  const current = mission.execution?.budgetCents ?? 0;
  const extra = mission.revision?.extraCents?.highCents ?? 0;
  return current + Math.max(0, extra);
}
