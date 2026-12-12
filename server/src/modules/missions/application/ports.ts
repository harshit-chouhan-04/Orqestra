import type {
  MissionAttachmentContext,
  MissionNodeKind,
  MissionPendingConfirmation,
  MissionPhase,
  MissionRoleStaffingStatus,
  MissionSettingsOverride,
  MissionSpendingClass,
  MissionStep,
  MissionValidationIssue,
} from "@paperclipai/shared";
import type { TokenPricer } from "../domain/estimator.js";
import type { ModelCandidate, ModelConnection } from "../domain/model-resolver.js";
import type { ObservedRunBilling } from "../domain/spending-class.js";
import type { FoundOutputs } from "../domain/deliverables.js";
import type { StrategistAgentFacts, StrategistBudgetFacts, StrategistProvisioningState } from "../domain/strategist-guards.js";
import type { MissionListState, MissionSettings } from "@paperclipai/shared";

/** A mission row as the use cases see it. */
export interface MissionRecord {
  id: string;
  companyId: string;
  goalId: string;
  projectId: string;
  projectMode: string;
  rootIssueId: string;
  title: string;
  prompt: string;
  constraints: string[];
  phase: string;
  phaseVersion: number;
  phaseEnteredAt: Date;
  stopCode: string | null;
  resumePhase: string | null;
  requirementCodes: string[];
  nextCheckAt: Date | null;
  strategistAgentId: string | null;
  strategistApprovalId: string | null;
  planningBudgetCents: number;
  executionBudgetCapCents: number | null;
  projectBudgetPolicyId: string | null;
  settingsSnapshot: Record<string, unknown>;
  stepSequence: number;
  currentStep: string | null;
  currentStepIssueId: string | null;
  currentStepStartedAt: Date | null;
  currentStepSettledAt: Date | null;
  stepAttempts: number;
  proposalRejections: number;
  planRejections: number;
  clarificationRounds: number;
  overCapReplans: number;
  briefRevisionId: string | null;
  briefSha256: string | null;
  planRevisionId: string | null;
  planSha256: string | null;
  capabilitySnapshot: Record<string, unknown> | null;
  estimate: Record<string, unknown> | null;
  clarificationInteractionId: string | null;
  approvalInteractionId: string | null;
  idempotencyKey: string;
  requestFingerprint: string;
  createdByUserId: string | null;
  approvedAt: Date | null;
  approvedByUserId: string | null;
  cancelledAt: Date | null;
  executionBudgetCents: number | null;
  launchSpendBaselineCents: string | null;
  launchedAt: Date | null;
  launchedByUserId: string | null;
  /** M3: the plan revision the mission runs; null means planRevisionId (launched before M3, or not launched). */
  appliedPlanRevisionId: string | null;
  /** M3: the board's open change request while the plan is revised. */
  changeRequest: string | null;
  replanCount: number;
  /** M4: no new Strategist step starts before this time, while files upload. */
  inputsHeldUntil: Date | null;
  /** M3: the completed mission this one follows up, and this round's number. */
  parentMissionId: string | null;
  round: number;
  /** M6 decision 8: `continue` for a round that carries on an imported mission's plan. */
  roundKind?: string | null;
  /** M3: project spend when a follow-up round was created; its planning spend counts from here. */
  planningSpendBaselineCents: string | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** M2: one role of a launched mission. */
export interface MissionRoleRecord {
  id: string;
  companyId: string;
  missionId: string;
  roleKey: string;
  mode: "reuse" | "hire";
  status: MissionRoleStaffingStatus;
  agentId: string | null;
  hireApprovalId: string | null;
  expectedSpendingClass: MissionSpendingClass | null;
  /** M6 decision 1: the agent's billing as the mission last accepted it. */
  agentBillingFingerprint: string | null;
  /** M6 decision 2: the agent's configuration revision then. */
  agentConfigRevisionId: string | null;
  /** M6 decision 4: catalog skill ids the mission added to its hire. */
  skills: string[];
  failureCode: string | null;
  updatedAt: Date;
}

export type MissionRolePatch = Partial<Pick<MissionRoleRecord, "status" | "agentId" | "hireApprovalId" | "failureCode"
  | "expectedSpendingClass" | "agentBillingFingerprint" | "agentConfigRevisionId" | "skills">>;

/** M6 decision 1: an agent's billing now, and its newest configuration revision. */
export interface AgentBillingNow {
  fingerprint: string;
  spendingClass: MissionSpendingClass;
  latestRevisionId: string | null;
}

/** M2: one node of a launched mission and the state of its task. */
export interface MissionNodeRecord {
  id: string;
  nodeKey: string;
  kind: MissionNodeKind;
  roleKey: string;
  position: number;
  issueId: string | null;
  /** M3: rework rounds this verification node has started. */
  reworkRound: number;
  /** M3: when its latest rework round was requested. */
  reworkRequestedAt: Date | null;
  /** M6 decision 6: a rework round waiting for this started dependent's task to be done. */
  reworkPendingRound?: number | null;
  /** M6: the failed check of that round. */
  reworkPendingCheckKey?: string | null;
  /** M3: the revision that added (or brought back) this node. */
  addedInRevisionId: string | null;
}

export interface MissionNodeState extends MissionNodeRecord {
  title: string | null;
  identifier: string | null;
  status: string | null;
  assigneeAgentId: string | null;
  startedAt: Date | null;
  updatedAt: Date | null;
  /** Blockers of this task that are not done. */
  openBlockers: number;
}

export interface AgentStaffingFacts {
  id: string;
  name: string;
  status: string;
  /** Null when work can be assigned to the agent, else the reason it cannot. */
  unassignableReason: string | null;
  spendingClass: MissionSpendingClass;
  /** M6 decision 5 (S33): `rejected` when the board declined this agent's hire. */
  lifecycleState?: string;
}

export interface MissionHireInput {
  companyId: string;
  missionId: string;
  roleKey: string;
  name: string;
  title: string;
  agentRole: string;
  capabilities: string;
  adapterType: string;
  model: string;
  /** The agent the model was seen on; its credential bindings are copied. */
  sourceAgentId: string | null;
  /** M5: the shared AI connection the role resolved to; the hire binds it and copies no key. */
  connection: ModelConnection | null;
  /** M5 decision 20: catalog skill ids to attach to the hire. */
  skills: readonly string[];
  expectedSpendingClass: MissionSpendingClass;
  instructions: string;
  settings: MissionSettings;
  requestedByUserId: string | null;
}

export type MissionHireResult =
  | { ok: true; agentId: string; approvalId: string | null; pending: boolean }
  | { ok: false; code: "role_model_unset" | "role_spending_class_changed" | "role_hire_failed"; detail: string };

/** M6 decisions 3-4: move a hired agent to another model candidate, and set the skills the mission manages. */
export interface MissionAgentChangeInput {
  companyId: string;
  agentId: string;
  adapterType: string;
  model: string;
  connection: ModelConnection | null;
  sourceAgentId: string | null;
  expectedSpendingClass: MissionSpendingClass;
  addSkills: readonly string[];
  removeSkills: readonly string[];
}

export type MissionAgentChangeResult =
  | { ok: true }
  | { ok: false; code: "mission_role_agent_unavailable" | "mission_role_adapter_change" | "mission_model_unavailable" | "mission_role_change_class"; detail: string };

export type NewMission = Pick<MissionRecord, "id" | "companyId" | "goalId" | "projectId" | "projectMode" | "rootIssueId" | "title"
  | "prompt" | "constraints" | "strategistAgentId" | "strategistApprovalId" | "planningBudgetCents" | "executionBudgetCapCents"
  | "settingsSnapshot" | "idempotencyKey" | "requestFingerprint" | "createdByUserId" | "nextCheckAt">
  & Partial<Pick<MissionRecord, "parentMissionId" | "round" | "planningSpendBaselineCents" | "inputsHeldUntil" | "roundKind" | "phase" | "capabilitySnapshot">>;

export type MissionPatch = Partial<Omit<MissionRecord, "id" | "companyId" | "createdAt" | "phaseVersion" | "updatedAt">>;

export interface ProposalRecord {
  id: string;
  step: string;
  stepSequence: number;
  status: string;
  runId: string;
  payloadSha256: string;
  payload: Record<string, unknown> | null;
  validationIssues: MissionValidationIssue[];
  documentRevisionId: string | null;
  createdAt: Date;
}

export interface NewProposal {
  companyId: string;
  missionId: string;
  step: MissionStep;
  stepSequence: number;
  /** Null for a proposal no run made (an import, or M6's continue round). */
  runId: string | null;
  agentId: string | null;
  status: "accepted" | "rejected";
  payloadSha256: string;
  payload: Record<string, unknown> | null;
  validationIssues: MissionValidationIssue[];
  documentRevisionId: string | null;
}

export interface StrategistSnapshot {
  provisioning: StrategistProvisioningState;
  agent: StrategistAgentFacts | null;
  /** Status of the hire approval the mission requested, if any. */
  approvalStatus: string | null;
  monthlyPolicy: StrategistBudgetFacts | null;
  spendingClass: MissionSpendingClass | null;
}

export interface PlanningSpend {
  /** Exact decimal string of cents. */
  spentCents: string;
  spentWholeCents: number;
  includesUnpricedUsage: boolean;
  accountingPending: boolean;
  hardStop: boolean;
}

export type MissionSpendScope = Pick<MissionRecord, "companyId" | "projectId" | "projectMode" | "rootIssueId">;

export interface StepRunFacts {
  issueStatus: string | null;
  issueUpdatedAt: Date | null;
  activeRun: boolean;
  /** When the most recent run on the step issue that started after the step began finished. */
  lastFinishedAt: Date | null;
}

export interface InteractionFacts {
  id: string;
  status: string;
  targetRevisionId: string | null;
  resolvedByUserId: string | null;
  answers: Array<{ question: string; answer: string }>;
  rejectionReason: string | null;
}

export interface CapabilityAgent {
  agentId: string;
  name: string;
  role: string;
  adapterType: string;
  model: string | null;
  spendingClass: MissionSpendingClass;
}

export interface CapabilitySnapshot {
  takenAt: string;
  agents: CapabilityAgent[];
  models: ModelCandidate[];
  /** M5 decision 12: write tools of enabled Apps connections; absent in snapshots taken before M5. */
  publishTools?: PublishTool[];
  /** M5 decision 20: catalog skills a role may name. */
  catalogSkills?: Array<{ id: string; name: string; description: string }>;
}

export interface PublishTool {
  connectionId: string;
  connectionName: string;
  toolName: string;
  title: string | null;
}

export interface IssueDraft {
  title: string;
  description: string;
  status: "todo" | "backlog" | "blocked";
  blockedByIssueIds?: string[];
  projectId: string;
  goalId: string;
  parentId: string | null;
  assigneeAgentId: string | null;
  originKind: string;
  originId: string;
  createdByUserId: string | null;
  idempotencyKey: string;
}

/** M3: what applying a revision writes to a changed node's task. */
export interface NodeIssueRevision {
  title: string;
  description: string;
  assigneeAgentId: string | null;
  blockedByIssueIds: string[];
  /** Only for a task that is waiting: `blocked` while a blocker is open, else `todo`. */
  status?: "todo" | "blocked";
}

export interface MissionDraftRecord {
  id: string;
  companyId: string;
  userId: string;
  prompt: string;
  parentMissionId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ActivityInput {
  companyId: string;
  actor: { type: "user" | "agent" | "system"; id: string; agentId?: string | null; runId?: string | null };
  action: string;
  /** The logged entity: a mission, or the company for settings changes. */
  entity: { type: "mission" | "mission_draft" | "project" | "company"; id: string };
  issueId?: string | null;
  details?: Record<string, unknown>;
}

export interface ClarificationQuestion {
  id: string;
  prompt: string;
  options: string[];
  defaultAssumption: string | null;
}

/** What a mission digest reads besides the mission row (M4 decision 13). */
export interface MissionDigestFacts {
  /** What the mission spent (see `missionSpend`), as an exact decimal string of cents. */
  missionSpentCents: string;
  budgetPaused: boolean;
  roles: ReadonlyArray<{ status: string }>;
  /** Live (not retired) nodes, with their task's title and status when the task exists. */
  nodes: ReadonlyArray<{ title: string; issueId: string | null; status: string | null }>;
  /** M5: pending confirmations on the mission's node tasks. */
  pendingConfirmations: number;
}

/**
 * Everything the mission use cases need from the database and the rest of the
 * server. Bound either to the root database or to one transaction.
 */
/** M5: a settled run on a mission task that the billing check has not read yet. */
export interface UncheckedRun {
  runId: string;
  agentId: string;
  observed: ObservedRunBilling;
  /** The class the agent's current configuration predicts, for agents with no approved class (the Strategist). */
  agentSpendingClass: MissionSpendingClass | null;
}

/** M5: a run the billing check read. */
export interface MissionRunCheckRecord {
  runId: string;
  agentId: string;
  expectedClass: MissionSpendingClass | null;
  observed: ObservedRunBilling;
  contradicts: boolean;
  acceptedAt: Date | null;
  checkedAt: Date;
}

export interface MissionPorts {
  // Mission rows.
  insertMission(values: NewMission): Promise<MissionRecord>;
  /** M6 decision 8: the round that continues an imported mission, when there is one. */
  continuationOf(missionId: string): Promise<MissionRecord | null>;
  findByIdempotencyKey(companyId: string, key: string): Promise<MissionRecord | null>;
  getMission(companyId: string, id: string): Promise<MissionRecord | null>;
  getMissionById(id: string): Promise<MissionRecord | null>;
  lockMission(id: string): Promise<MissionRecord | null>;
  /**
   * M4: one page of missions, newest first. `afterId` is the last mission of
   * the previous page, in the same company; another company's id gives no rows.
   */
  listMissionPage(companyId: string, query: { state?: MissionListState; q?: string; afterId?: string; limit: number }): Promise<MissionRecord[]>;
  /** M4: a person's drafts, newest first, and the draft operations. Every one is scoped to the company and the author. */
  listDrafts(companyId: string, userId: string): Promise<MissionDraftRecord[]>;
  getDraft(companyId: string, draftId: string): Promise<MissionDraftRecord | null>;
  countDrafts(companyId: string, userId: string): Promise<number>;
  /** Null when the id is taken, in this company or another. */
  insertDraft(values: { id: string; companyId: string; userId: string; prompt: string; parentMissionId: string | null; now: Date }): Promise<MissionDraftRecord | null>;
  updateDraft(companyId: string, userId: string, draftId: string, patch: { prompt: string; parentMissionId: string | null; updatedAt: Date }): Promise<MissionDraftRecord | null>;
  deleteDraft(companyId: string, userId: string, draftId: string): Promise<boolean>;
  /** M4: missions in each list state, with the same title filter. */
  countMissionStates(companyId: string, q?: string): Promise<Record<MissionListState, number>>;
  /** M4: the digest facts of a page of missions, with a fixed number of queries. */
  missionDigestFacts(companyId: string, missions: ReadonlyArray<Pick<MissionRecord, "id" | "projectId" | "projectMode" | "rootIssueId">>): Promise<Map<string, MissionDigestFacts>>;
  countActiveMissions(companyId: string): Promise<number>;
  /** M3: the follow-up rounds of a mission, oldest first. */
  followUps(companyId: string, parentMissionId: string): Promise<MissionRecord[]>;
  compareAndSet(id: string, expectedVersion: number, patch: MissionPatch, now: Date): Promise<MissionRecord | null>;
  insertProposal(values: NewProposal): Promise<{ proposal: ProposalRecord; replayed: boolean }>;
  acceptedProposal(missionId: string, stepSequence: number): Promise<ProposalRecord | null>;
  latestAcceptedProposal(missionId: string, step: MissionStep): Promise<ProposalRecord | null>;
  latestRejectedProposal(missionId: string, stepSequence: number): Promise<ProposalRecord | null>;
  /** M3: the accepted plan or replan proposal that produced this plan document revision. */
  proposalForRevision(missionId: string, revisionId: string): Promise<ProposalRecord | null>;
  companySettings(companyId: string): Promise<{ settings: MissionSettingsOverride; version: number }>;
  putCompanySettings(companyId: string, settings: MissionSettingsOverride, expectedVersion: number, userId: string | null, now: Date): Promise<number | null>;
  dueMissions(now: Date, limit: number): Promise<Array<{ id: string; companyId: string }>>;
  activeMissions(companyId: string | null, limit: number): Promise<Array<{ id: string; companyId: string }>>;
  nextDeadline(): Promise<Date | null>;

  // Company, goal, project and budget.
  missionsEnabled(): Promise<boolean>;
  instanceMissionSettings(): Promise<MissionSettingsOverride>;
  /** Takes the company KEY SHARE lock that company deletion's FOR UPDATE waits on; false when the company is gone. */
  lockCompany(companyId: string): Promise<boolean>;
  createGoal(companyId: string, input: { title: string; description: string }): Promise<{ id: string }>;
  createProject(companyId: string, input: { name: string; description: string; goalId: string }): Promise<{ id: string }>;
  getProject(companyId: string, id: string): Promise<{ id: string; archived: boolean } | null>;
  /**
   * M6 decision 7 (S35): moves the root task and its child tasks (steps and
   * nodes) to another project of the company, dropping each one's old
   * project workspace. Returns how many tasks moved.
   */
  moveMissionTasks(companyId: string, rootIssueId: string, projectId: string): Promise<number>;
  createProjectBudget(companyId: string, projectId: string, amountCents: number, reservationCents: number, actorUserId: string | null): Promise<{ policyId: string | null }>;
  updateProjectBudget(companyId: string, projectId: string, amountCents: number, reservationCents: number, actorUserId: string | null): Promise<void>;
  /** Spend of the whole project. */
  planningSpend(companyId: string, projectId: string, strategistAgentId: string | null): Promise<PlanningSpend>;
  /**
   * M4 decision 7: what this mission spent. A created or continued project holds
   * only the mission's work, so that is project spend. In an attached project it
   * is the spend of the mission's task tree: the root task, its descendants, and
   * any task whose origin is in the tree, recursively.
   */
  missionSpend(mission: MissionSpendScope, strategistAgentId: string | null): Promise<PlanningSpend>;
  /**
   * M5 decision 1: settled runs (accounting done, no late receipt pending) on
   * the mission's root, step and node tasks that no check has read, oldest first.
   */
  uncheckedRuns(mission: Pick<MissionRecord, "id" | "companyId" | "rootIssueId">, limit: number): Promise<UncheckedRun[]>;
  /** M5: record runs as checked; a run already recorded is left as it is. */
  recordRunChecks(companyId: string, missionId: string, rows: Array<Omit<MissionRunCheckRecord, "acceptedAt" | "checkedAt">>, now: Date): Promise<void>;
  /** M5 decision 2: a person resumed; every open contradiction of the mission is accepted. */
  acceptRunChecks(missionId: string, now: Date): Promise<void>;
  /** M5: agents of the mission whose billing contradiction a person accepted. */
  acceptedBillingAgents(missionId: string): Promise<string[]>;
  /** M5: the newest contradiction no person accepted yet, or null. */
  openBillingMismatch(missionId: string): Promise<MissionRunCheckRecord | null>;
  /** M5 decision 13: pending confirmations on the missions' node tasks, oldest first. */
  pendingConfirmations(companyId: string, missionIds: readonly string[]): Promise<Array<MissionPendingConfirmation & { missionId: string }>>;
  /** M4 decision 12: the files on a task, oldest first. */
  issueAttachments(companyId: string, issueId: string): Promise<MissionAttachmentContext[]>;
  /** M4: the project's lifetime hard stop amount, or null when it has none. */
  projectBudgetAmount(companyId: string, projectId: string): Promise<number | null>;
  /**
   * M4 decision 5: sets an attached project's lifetime hard stop to this amount,
   * keeping the rest of its owner's policy.
   */
  setAttachedProjectBudget(companyId: string, projectId: string, amountCents: number, actorUserId: string | null): Promise<void>;
  /** Credits charged for work on the mission project's tasks; null while credits are off. */
  creditsUsed(companyId: string, projectId: string): Promise<bigint | null>;

  // Issues, documents and interactions.
  createIssue(companyId: string, draft: IssueDraft): Promise<{ id: string }>;
  getIssueStatus(companyId: string, id: string): Promise<string | null>;
  /** M3: the body of a document on the root task, or null. */
  rootDocumentBody(companyId: string, issueId: string, key: "report"): Promise<string | null>;
  /** The documents on each issue (key and title only). */
  issueDocuments(companyId: string, issueIds: string[]): Promise<Map<string, Array<{ key: string; title: string | null }>>>;
  /**
   * M5 decision 9: documents keyed by, and work products naming, one of `keys`
   * on the tasks; document bodies only when asked.
   */
  deliverableOutputs(companyId: string, issueIds: string[], keys: string[], options?: { bodies?: boolean }): Promise<FoundOutputs>;
  /** M5: the mission node a task belongs to, if any. */
  missionNodeOfIssue(companyId: string, issueId: string): Promise<{ missionId: string; nodeKey: string } | null>;
  /** M5 decision 11: where the attachments' bytes are stored. */
  attachmentObjects(companyId: string, attachmentIds: string[]): Promise<Map<string, { companyId: string; objectKey: string }>>;
  setIssueStatus(companyId: string, id: string, status: "done" | "cancelled"): Promise<void>;
  wakeAssignee(companyId: string, issueId: string): Promise<void>;
  stepRunFacts(companyId: string, issueId: string, since: Date): Promise<StepRunFacts>;
  upsertRootDocument(companyId: string, issueId: string, key: "brief" | "plan" | "report", title: string, body: string, runId: string | null, agentId: string | null): Promise<{ documentId: string; revisionId: string; revisionNumber: number }>;
  openClarification(companyId: string, rootIssueId: string, input: { idempotencyKey: string; questions: ClarificationQuestion[]; addresseeUserId: string | null }): Promise<{ id: string }>;
  openApproval(companyId: string, rootIssueId: string, input: { idempotencyKey: string; documentId: string; revisionId: string; revisionNumber: number; addresseeUserId: string | null }): Promise<{ id: string }>;
  readInteraction(companyId: string, id: string): Promise<InteractionFacts | null>;
  withdrawInteraction(companyId: string, rootIssueId: string, id: string, reason: string): Promise<void>;
  documentForRevision(companyId: string, issueId: string, key: "plan"): Promise<{ documentId: string; revisionId: string; revisionNumber: number } | null>;

  // Strategist and runs.
  strategist(companyId: string, approvalId: string | null): Promise<StrategistSnapshot>;
  applyStrategistGuards(companyId: string, agentId: string, settings: MissionSettings): Promise<boolean>;
  /** M5 decisions 19-20: installs the catalog skills and adds them to the agent's skills; true when it changed the agent. */
  ensureAgentSkills(companyId: string, agentId: string, catalogSkillIds: readonly string[]): Promise<boolean>;
  provisionStrategist(companyId: string, settings: MissionSettings, requestedByUserId: string | null): Promise<{ agentId: string | null; approvalId: string | null }>;
  /** The issue a live (queued or running) run of `agentId` is working on, or null. */
  liveRunIssue(companyId: string, agentId: string, runId: string): Promise<string | null>;
  assertRunWriteAllowed(companyId: string, agentId: string, runId: string): Promise<void>;
  capabilitySnapshot(companyId: string, excludeAgentId: string | null, now: Date): Promise<CapabilitySnapshot>;
  readonly pricer: TokenPricer;

  // M2: staffing and execution.
  missionRoles(missionId: string): Promise<MissionRoleRecord[]>;
  insertMissionRoles(rows: Array<Pick<MissionRoleRecord, "companyId" | "missionId" | "roleKey" | "mode" | "agentId" | "expectedSpendingClass">>): Promise<void>;
  /** Writes `patch` only while the role is still `fromStatus` (and, when given, last updated at or before `updatedBefore`). */
  updateMissionRole(id: string, fromStatus: MissionRoleStaffingStatus, patch: MissionRolePatch, now: Date, updatedBefore?: Date): Promise<boolean>;
  insertMissionNodes(rows: Array<Pick<MissionNodeRecord, "nodeKey" | "kind" | "roleKey" | "position"> & { companyId: string; missionId: string }>): Promise<void>;
  setNodeIssue(nodeId: string, issueId: string): Promise<void>;
  /** M6 decision 8: hands a done task from an imported mission's node to the node of the round that continues it. */
  moveNodeIssue(fromNodeId: string, toNodeId: string, issueId: string): Promise<void>;
  /** The mission's current nodes; nodes a revision retired are left out. */
  listMissionNodes(companyId: string, missionId: string): Promise<MissionNodeState[]>;
  // M3: revisions.
  /** Inserts the nodes a revision adds; a retired node with the same key comes back as a new node. */
  addRevisionNodes(rows: Array<Pick<MissionNodeRecord, "nodeKey" | "kind" | "roleKey" | "position"> & { companyId: string; missionId: string; addedInRevisionId: string }>): Promise<void>;
  reviseNode(nodeId: string, patch: Pick<MissionNodeRecord, "kind" | "roleKey" | "position">): Promise<void>;
  retireNode(nodeId: string, now: Date): Promise<void>;
  /** Locks the tasks FOR UPDATE (in id order) and returns what decides whether each is frozen. */
  lockNodeIssues(companyId: string, issueIds: string[]): Promise<Array<{ id: string; status: string; startedAt: Date | null }>>;
  updateNodeIssue(companyId: string, issueId: string, revision: NodeIssueRevision): Promise<void>;
  // M3: rework.
  /** Why a check failed: its assignee's latest comment since the check last started, or null. */
  verificationFailureNote(companyId: string, issueId: string): Promise<string | null>;
  /** Sets a `done` task back to `todo` with a system comment. False when the task is not `done`. */
  reopenNodeIssue(companyId: string, issueId: string, comment: string): Promise<boolean>;
  /** M6 decision 6: marks (or, with null, clears) a rework round waiting for a node's task to be done. */
  setNodeReworkPending(nodeId: string, round: number | null, checkNodeKey: string | null): Promise<void>;
  addSystemComment(companyId: string, issueId: string, body: string): Promise<void>;
  /** Moves a node from round `round - 1` to `round`, requested at `now`. False when another pass already did. */
  startReworkRound(nodeId: string, round: number, now: Date): Promise<boolean>;
  agentStaffing(companyId: string, agentId: string): Promise<AgentStaffingFacts | null>;
  /** M6 decision 1: billing fingerprints of these agents of the company; a missing agent is left out. */
  agentBillingNow(companyId: string, agentIds: readonly string[]): Promise<Map<string, AgentBillingNow>>;
  /** M6 decision 2: rolls the agent back to a configuration revision, as the board's rollback does. */
  rollbackAgentConfiguration(companyId: string, agentId: string, revisionId: string, userId: string | null): Promise<{ ok: true } | { ok: false; detail: string }>;
  /** An agent this mission already hired for the role (metadata tag), for crash recovery. */
  findMissionAgent(companyId: string, missionId: string, roleKey: string): Promise<{ id: string; status: string; approvalId: string | null } | null>;
  /** Hires one role's agent; when the company requires approval it is left pending, with no approval yet. */
  hireMissionAgent(input: MissionHireInput): Promise<MissionHireResult>;
  /** M6 decision 3: an agent lifecycle command, so it runs on the root connection. */
  changeMissionAgent(input: MissionAgentChangeInput): Promise<MissionAgentChangeResult>;
  /** M6 decision 3: whether the agent has a queued or running run. */
  agentHasLiveRun(companyId: string, agentId: string): Promise<boolean>;
  /** M4: the open `hire_agents` approval of this mission, with the agents it lists. */
  openTeamHireApproval(companyId: string, missionId: string): Promise<{ id: string; agentIds: string[] } | null>;
  /** M4: one `hire_agents` approval for these pending agents of the mission. */
  requestTeamHire(input: { companyId: string; missionId: string; agentIds: string[]; requestedByUserId: string | null }): Promise<string>;
  approvalStatus(companyId: string, approvalId: string): Promise<string | null>;
  cancelApproval(companyId: string, approvalId: string, reason: string, userId: string | null): Promise<void>;
  /** The mission project is paused by its budget hard stop. */
  projectBudgetPaused(companyId: string, projectId: string): Promise<boolean>;
  /**
   * Credits: whether a run on one of these tasks was refused for credits since
   * `since`, and whether the workspace's balance covers new work now.
   */
  creditsFacts(companyId: string, issueIds: string[], since: Date): Promise<{ refused: boolean; available: boolean }>;

  // Side channels.
  logActivity(input: ActivityInput): Promise<void>;
  /** Wakes the mission worker after the surrounding transaction commits. */
  notify(companyId: string, missionId: string): Promise<void>;
  sha256(text: string): string;
}

export interface MissionUnitOfWork {
  root: MissionPorts;
  /** Runs `fn` in one transaction; activity and notifications publish after commit. */
  transaction<T>(fn: (ports: MissionPorts) => Promise<T>): Promise<T>;
}

export type MissionErrorKind = "not_found" | "conflict" | "invalid" | "forbidden" | "unavailable";

/** A use-case failure the route turns into an HTTP response. */
export class MissionError extends Error {
  constructor(readonly kind: MissionErrorKind, readonly code: string, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = "MissionError";
  }
}

export const isPhase = (value: string, ...phases: MissionPhase[]) => (phases as string[]).includes(value);
