# Orqestra Missions M2: from approved plan to finished work

Status: decisions and Phase 0 amendments approved; implemented on
`orqestra/missions-m2` (see "Implementation notes" at the end). Not yet merged.
Builds on M1 (`doc/plans/2026-12-07-orqestra-missions-m1.md`, branch `orqestra/missions-m1`).

M2 takes a mission whose plan is approved and runs it:
launch → staff the roles → create the tasks → run under the execution budget →
track progress → report. It stays behind `enableMissions`.

M2 adds no new task, approval, execution or budget system. Each step below
names the existing mechanism it uses.

## Locked decisions

1. **Launch is a separate board action.** Approving the plan does not spend
   money. The board starts execution with `POST /companies/:id/missions/:id/launch`
   (`expectedPhaseVersion`, `executionBudgetCents`). Launch is refused when the
   estimate is over the cap, or when it is `partial` and the request does not set
   `acknowledgeUnpricedWork: true`.
2. **`approved` stops being terminal.** New phases follow it:
   `approved → staffing → executing → completed`, with the M1 stops
   (`blocked`, `paused`, `cancelled`, `failed`). `MISSION_TERMINAL_PHASES`
   becomes `completed`, `cancelled`, `failed`. An M1 mission in `approved` waits
   for launch. `decideMission` stays the only transition function.
3. **Staffing reuses the hire path and its approval gate.**
   - `reuse` roles: the reconciler checks that the agent is still assignable
     (`assertAssignableAgent`) and still offers the role's tools.
   - `hire` roles: a new port `hireMissionAgent` builds on `prepareAgentHire`,
     `lifecycle.requestHire` and `approvalService.create({ type: "hire_agent" })`.
     It is modelled on `builtInAgentService.provision`. The board approves each
     hire in the normal Approvals inbox. When the company does not require board
     approval for new agents, the agent is created directly, as today.
   - Idempotency is per mission and role: one row per `(missionId, roleKey)`
     holds the agent id and the approval id. A retry reads that row first.
     **(amended after Phase 0)** The platform has no hire idempotency of its own
     (S6: a repeated hire creates a second agent). The `mission_roles` row is
     claimed in a transaction before the hire. The hired agent carries
     `metadata.missionId` and `metadata.missionRoleKey`, so a retry after a crash
     between the hire and the row update finds the agent instead of hiring again.
   - **(amended after Phase 0)** The hire runs without an HTTP request, so the
     route-only checks do not run. The port must call the service-level checks
     itself: the company runner and adapter selection
     (`resolveNewAgentRunnerForCompany`, `assertSelectableAdapterType`) and the
     environment checks. It assigns no skills in M2. Instructions use
     `agentInstructionsService.materializeManagedBundle` and
     `agentService.update(..., { allowPendingApprovalConfigUpdate: true })` (S6).
4. **A role's agent configuration comes from settings, not from the model.**
   The role's `modelTier` maps to an adapter and model through
   `missionModelPreferences` in the mission settings and M1's
   `resolveModelForRole`. A role with no eligible model blocks staffing with the
   requirement `role_model_unset`.
   **(amended after Phase 0)** A candidate model's spending class comes from the
   credentials of the existing agent it was seen on. A hire that copies only the
   adapter and model changes class in 3 of 4 cases (S9: an API key or Bedrock
   becomes a local subscription login). So:
   - each candidate records its source agent;
   - the hire copies the source agent's credential env bindings, but only
     company `secret_ref` bindings and non-secret flags. A candidate whose
     credentials are a `user_secret_ref` or an inline key is not eligible: a
     person's own secret or a raw key is never copied to another agent;
   - the server predicts the class again from the final hire configuration and
     refuses the hire (`role_spending_class_changed`) if it differs from the
     class shown in the approved estimate. The server renders
   the agent's instructions from the role (responsibilities, capabilities and the
   mission brief). Each hired agent gets a monthly hard-stop budget and the same
   run limits as the Strategist (`timeoutSec`, turn cap, daily cost, concurrency).
5. **Spending classes apply to every hired role.** A role whose predicted class
   is `unpriced` is refused unless the setting `requirePricedModelsForRoles` is
   off (S9 confirms `resolveModelForRole` applies the setting). The class
   predictor from M1 (`domain/spending-class.ts`) is reused. Before launch the
   board sees each role's class. For `subscription` and `unpriced` roles the
   Launch screen states that their cost is not known in advance and that the
   execution budget does not cap them. `end_priced` roles are counted only when
   a run ends, so one run can pass the cap.
6. **Tasks are created by the mission, not by `decomposeAcceptedPlan`.**
   The decomposition service takes at most 25 flat children, and a plan can have
   60 nodes with dependencies. The mission keeps the
   `409 mission_plan_decomposition_managed` guard and creates each node with
   `issueService.create`:
   - a direct child of the root task, in the mission project;
   - `originKind: "mission_node"`, a deterministic `idempotencyKey`
     (`mission:<id>:node:<key>`);
   - one assignee: the agent staffed for the node's role;
   - `blockedByIssueIds` from `dependsOn` and `verifiesNodeKeys`, in topological
     order, so every blocker exists first;
   - status `blocked` when the node has blockers, otherwise `todo`;
   - the node's description, acceptance criteria and deliverables in the
     description.
   Tasks are created only after every role is staffed, because tasks cannot be
   assigned to an agent that is still `pending_approval` (S6:
   `assertAssignableAgent` returns 409 `pending_approval`).
   **(amended after Phase 0)** Node tasks are ordinary visible tasks, not hidden
   like the root task. The dependency backstop only wakes visible `blocked`
   tasks with an agent assignee (S7).
7. **The mission never runs work itself.** It does not check out a task or set
   `in_progress`. Agents check out tasks atomically, as today. The mission wakes
   assignees with `queueIssueAssignmentWakeup`. Blocked dependents are woken by
   the existing dependency path and the `resolved-dependencies` backstop (S7).
   A dependent whose blocker is `cancelled` is never woken, so the reconciler
   must catch that case (decision 10).
8. **Verification nodes are ordinary tasks.** A verification node is assigned to
   the verifier role and is blocked by the nodes it verifies. If the verifier
   cannot accept the work, it marks its task `blocked` with a comment, and the
   mission stops as `blocked` (`verification_failed`) for a person. Automatic
   rework loops are not in M2.
9. **The execution budget reuses the project hard stop.** Launch raises the
   mission project's lifetime hard stop from the planning budget to
   planning spend + `executionBudgetCents`, with the per-run reservation. The
   project scope sums every agent's spend on the project. When the stop is
   reached, the existing enforcement pauses the project and cancels its runs.
   The mission reads `projects.pauseReason = "budget"` and moves to `paused`
   (`execution_budget_reached`). The board resumes through the existing budget
   incident (`raise_budget_and_resume`).
   **(amended after Phase 0)** S8 shows that raising the policy directly with
   `upsertPolicy` also clears a hard-stop pause. Launch uses that path, because
   launch is itself the board's decision. A resume during execution goes only
   through the budget incident, so the decision is recorded there. Every node
   task must carry the mission `projectId`: the block applies per project
   (`getInvocationBlock(..., { projectId })`), and agents keep their status.
10. **Progress is computed by the reconciler.** A new port `listMissionNodes`
    reads node tasks by mission. The missions queue already wakes on issue and
    agent changes (`COMPANY_QUEUES` in `issue-recovery-notifications.ts`). Rules:
    - every node `done` → `completed`;
    - a node `cancelled` by a person → `blocked` (`node_cancelled`);
    - a verification node `blocked` → `blocked` (`verification_failed`);
    - no node changes for `stallTimeoutHours` → `blocked` (`stalled`).
11. **Completion writes a report.** On `completed` the server renders a `report`
    document on the root task: deliverables, links to the tasks and documents
    that produced them, the verification results, and the execution spend. It
    then marks the root task `done`.
12. **Cancel stops the work, not the agents.** Cancelling cancels the open node
    tasks and withdraws open hire approvals. Hired agents stay, idle; agents run
    only when work wakes them.

## New storage

| Table | Purpose |
| --- | --- |
| `mission_roles` | One row per `(mission_id, role_key)`: mode, agent id, hire approval id, staffing status. |
| `mission_nodes` | One row per `(mission_id, node_key)`: issue id, kind, role key. Lets the reconciler read progress in one query. |

Both are company-scoped and join to `missions`. The `missions` row gains
`execution_budget_cents`, `launched_at` and `completed_at`.

## New narrow ports

| Port | Built on |
| --- | --- |
| `hireMissionAgent` | `prepareAgentHire`, `lifecycle.requestHire`, `approvalService.create` |
| `createNodeIssue` (with blockers) | `issueService.create` with `blockedByIssueIds` |
| `listMissionNodes` | `mission_nodes` joined to `issues` |
| `projectBudgetState` | `projects.pauseReason`, budget incidents |

The existing ports for project budgets, wakeups, interactions and activity are
reused as they are.

## Phase 0 results

Evidence: `server/src/__tests__/missions-m2-spikes.test.ts` (15 tests, embedded
Postgres). The tests add no mission behavior and change no production code.

| Spike | Result | Evidence | Limits |
| --- | --- | --- | --- |
| S6 hire without a request | **Pass, with an amendment.** `createAgentLifecycle(db).requestHire` + `approvalService.create({ type: "hire_agent", payload.agentId })` + `approvalService.approve` hire an agent with no HTTP request. The agent is not assignable until approved. Without required approval the agent is assignable at once and no approval is created. | `requestHire` (`services/agent-lifecycle.ts`, `modules/agent-lifecycle/index.ts:127`), `approvalService.approve` (`services/approvals.ts:204`), `assertAssignableAgent` (`services/agent-assignability.ts:104`), `agentInstructionsService.materializeManagedBundle` | No hire idempotency (a repeated hire makes a second agent), so decision 3 adds the claimed row and metadata tag. Route-only checks must be called by the port. Not tested: that the approval wakes the missions queue, and a monthly budget set through the approval payload. |
| S7 dependency wakeups | **Pass.** `blockedByIssueIds` on create stores one `blocks` edge, and a cycle is refused. A service-level `done` sends hints to `resolved-dependencies` and `missions`. `listWakeableBlockedDependents` returns the dependent, and the backstop queues a wake with reason `issue_blockers_resolved` for its assignee. | `issueService.create`/`update` (`services/issues.ts`), `syncBlockedByIssueIds` (`services/issues.ts:7661`), `reconcileResolvedDependencyWakeBackstop` (`services/recovery/service.ts:6277`) | A cancelled blocker never wakes its dependent (decision 10 covers it). Only visible `blocked` tasks with an agent assignee are woken (decision 6). The route path that wakes at once was not run; backstop latency was not measured. |
| S8 project hard stop across agents | **Pass.** One lifetime project policy sums two agents' spend (60 + 60 > 100), pauses the project, blocks both agents on that project only, and sends one project-scoped cancellation. Agents keep their status. `raise_budget_and_resume` resumes. A direct `upsertPolicy` raise also clears the pause. | `budgetService.evaluateCostEvent`, `flushBudgetEvaluationWork`, `deliverBudgetEnforcement`, `getInvocationBlock`, `resolveIncident`, `upsertPolicy` (`services/budgets.ts`) | Only priced spend counts: subscription runs report no cost and never reach the stop; `end_priced` runs count at run end. Decision 9 records which raise path to use. |
| S9 hired role spending class | **Finding, amended.** `resolveModelForRole` follows tier preferences and `requirePricedModelsForRoles`. A candidate's class comes from its source agent's credentials. Copying the credential bindings keeps the class in all 4 cases; copying only the adapter and model changes it in 3 of 4. | `predictSpendingClass`, `readEnvPresence` (`modules/missions/domain/spending-class.ts`), `resolveModelForRole` (`domain/model-resolver.ts:43`), `capabilitySnapshot` (`adapters/platform.ts`) | Decision 4 now copies only company secret references and re-checks the class. Not tested: `secretService.normalizeAdapterConfigForPersistence` accepting the copied references at hire time. |

## UI

The mission page gains:
- a **Launch** action on an approved plan, with the execution budget and the
  estimate's exclusions shown before the board confirms;
- a **Team** section: each role, its agent, and a link to a pending hire approval;
- a **Progress** section: each node task with its status and assignee;
- **Execution spend** against the execution budget;
- the **Report** link when the mission is completed.

## Board decisions (approved)

1. Launch is an explicit board action.
2. One `hire_agent` approval per hired agent.
3. Failed verification stops the mission for human review.
4. Hired agents stay idle after the mission ends.
5. Unpriced roles follow `requirePricedModelsForRoles`, with clear warnings
   about unknown cost and what the budget does not cap.

## Not in M2

Re-planning after launch, automatic rework loops, adding or removing roles
during execution, a batch hire approval type, deliverable publishing outside
Paperclip, and the skills-catalog `mission-planning` skill.

## Implementation notes

Found or decided while building M2. Each is covered by
`server/src/__tests__/missions-m2.test.ts` unless noted.

- **The hire must pass `runner: "legacy"`.** `prepareAgentHire` resolves the runner
  again, and with no runner it moved the hire to the native `paperclip_runner`.
  The class check had approved a `claude_local` configuration, and M1's
  predictor treats `paperclip_runner` as `unpriced`. The hire now keeps the
  checked harness, as the Strategist does. The test failed before the fix.
- **Copied secret references are accepted** by the hire path
  (`normalizeAdapterConfigForPersistence`), and the class stays priced. This
  closes the S9 open item.
- **The monthly budget set through the hire approval works.** Approving a
  `hire_agent` approval whose payload has `budgetMonthlyCents` creates the
  agent's monthly policy. This closes the S6 open item.
- **A role claim compares "updated before a cutoff", not timestamp equality.**
  Postgres keeps microseconds that JS dates drop.
- **Launch is refused for attach-mode missions** (`mission_launch_attached_project`).
  An attached project's budget belongs to its owner, and decision 9 would raise it.
- **A verification failure** is a verification task in `blocked` that was started
  (`startedAt` set) and whose inputs are all `done`. A blocked task that is still
  waiting for its inputs is not a failure.
- **An execution budget pause ends on its own.** When the project is no longer
  paused by its budget, the mission returns to `executing`. The mission's Resume
  refuses `execution_budget_reached`.
- **New settings:** `roleMonthlyBudgetCents` (default 5,000),
  `executionRunReservationCents` (150) and `stallTimeoutHours` (72).
- **Still not covered:** that a hire-approval decision wakes the missions queue
  at once (staffing also re-checks every 15 minutes); the route path that wakes
  a dependent at once; a live run with real agents.
