# Orqestra Missions M6: a team that can change, work that keeps going

Status: decisions approved by the board on 2026-12-12, all six as
recommended (see "Board decisions (approved)" at the end). Phase 0 spikes
done on 2026-12-12 (see "Phase 0 results"); they amend decisions 1, 2, 5, 6,
7 and 8, and "New storage". Builds on M1–M5. M5 merged as
harshit-chouhan-04/Orqestra#16. Slices 2–8 built on 2026-12-12; see "Implementation notes"
for where they depart from the decisions.

M5 connected a mission to the platform around it. M6 makes a running mission
easier to steer when something changes:

1. **Agents that change after hire.** The mission notices when someone edits
   a hired agent, and the board can change a role's model, AI connection or
   skills from the mission without stopping the work.
2. **Part of a team.** One team approval can approve some new agents and
   decline others. The mission re-plans around the declined roles.
3. **Rework that reaches later work.** A failed check can send back the work
   it covers and the later work that already used it, in place of stopping.
4. **Moving a mission.** A stopped mission can move to another project of
   the same company, with its tasks.
5. **Continuing an imported mission.** A mission that arrived in an import
   while it was running can continue where it stopped, as a new round that
   needs no new plan.

M6 stays behind `enableMissions`, and the Orqestra pages behind
`enableOrqestraHome`. Each decision names the existing mechanism it uses.

## Before Phase 0

Run one mission end to end with a real model on the M5 code. This run is
still open from M4 and M5: no mission has passed planning outside tests. It
needs the test key. Record the result in "Implementation notes" of the M5
plan. Decisions 1 and 6 depend on what a real run does when an agent changes
and when a check fails.

## What exists today

| Item | Today | Gap |
| --- | --- | --- |
| Edits to a hired agent | A hire stores `mission_roles.expectedSpendingClass`. The M5 billing check compares each settled run with it. Agent edits (`agentService.update`) do not look at missions. `agentConfigurationRevision` (`lib/agent-configuration-revision.ts`) gives each configuration a revision. | An edit that changes the model or connection is seen only after a run bills differently, as `run_billing_unexpected`. An edit in the same spending class is not seen at all. |
| Changing a role | Re-plans keep staffed roles: rule `F2` (`domain/revision.ts`) refuses a change to a staffed role's kind or staffing. | The board cannot move a role to another model, connection or skill set from the mission. |
| Team approval | M4: one `hire_agents` approval for every new agent (`modules/agent-lifecycle/adapters/approvals.ts`). Approving activates every agent. Declining fails every role with `role_hire_rejected`. | A board that wants four of five hires must decline all five and ask for changes. |
| Rework | M3: `planRework` (`domain/state-machine.ts`) sends a failed check's covered nodes back for a round. If a started, non-verification node depends on covered work, the mission stops with `rework_used_downstream`. | Common case: the check runs late, so later work has often started. Every such failure needs a person. |
| Project | `missions.projectId` is set at create. M4 attaches to an existing project and adds to its lifetime hard stop (`application/launch.ts`). | A mission cannot move to another project. |
| Imported mission | M5: an unfinished mission imports as `cancelled` with stop code `imported`. Its nodes keep their tasks. Roles whose agent was not imported are `failed`. A follow-up round can start from it. | A follow-up round asks the Strategist for a new brief and plan. The imported plan, and the tasks already done, are not reused as they are. |

## Locked decisions

### A. Agents that change after hire

1. **The mission sees an edit to a hired agent.** Each staffed role stores
   the agent's configuration revision when it becomes `ready`
   (`mission_roles.agentConfigRevision`). Each reconcile pass compares it
   with the agent's current revision. When it differs, the reconciler
   predicts the spending class again with the same predictor a hire uses.
   - The same class: the role stores the new fingerprint and the activity
     log records the edit. The work goes on.
   - (Amended by S31.) The role compares a billing fingerprint, not the
     whole configuration revision: a rename changes the revision too.
   - Another class: the mission stops with `role_spending_class_changed`
     (an M2 code), naming the role, the old class and the new one. Running
     runs finish, as with `run_billing_unexpected` (M5 decision 2).
2. **The board accepts or undoes the change.** On that stop, the mission
   page offers two actions:
   - **Accept** sets the role's expected class to the new one, estimates
     the unfinished nodes again, and resumes. When the new class is
     `live_priced` or `unpriced`, Accept needs budget permission, as Launch
     does.
   - **Undo** restores the agent's previous configuration through the
     existing configuration revisions, then resumes. (Amended by S32: Undo
     rolls back to the revision the role stored when it became ready, and is
     offered only when that revision can be rolled back.)
3. **The board can change a role from the mission.** A new command,
   `POST …/missions/:id/roles/:roleKey/change`, takes a model candidate from
   a fresh capability snapshot, and the role's catalog skills. It is
   allowed while the mission is `executing`, `blocked` or `paused`, and only
   when no run of the role's agent is live (`409` otherwise). It writes the
   agent through `agentService.update` with a configuration revision
   (source `"missions"`), with the same code a hire uses for the AI
   connection binding and for skills. It then updates the role's expected
   class and revision, estimates the unfinished nodes again, and logs the
   change. If the new estimate needs more budget than is left, the change
   asks for the larger budget in the same request.
4. **A mission changes only what it made.**
   - A reused agent (`staffing.mode = "reuse"`) is not changed by a mission:
     it does other work too. Decision 1 still sees edits made to it.
   - A role change removes only catalog skills that the mission added. The
     role stores them (`mission_roles.skills`); skills the agent had before
     stay.

### B. Part of a team

5. **One team approval decides each agent.** A `hire_agents` decision may
   carry `decisions: { [agentId]: "approved" | "declined" }`. Without it, the
   decision applies to every agent, as in M4. Agent lifecycle activates the
   approved agents and leaves the declined ones inactive, in one
   transaction. The board Approvals page and the consumer app's team card
   get a control per agent.
   - The mission then re-plans: it opens a revision with a system change
     request that names the declined roles ("The board declined these
     roles; staff their work another way"). The revision counts against
     the replan limit.
   - A declined role is not staffed for rule `F2`. Today a role counts as
     staffed when it has an agent (`application/proposals.ts`), and a
     declined hire keeps its inactive agent. M6 leaves out roles that
     failed with `role_hire_rejected`, so the Strategist can reuse another
     agent, merge the work into another role, or drop it.
   - When every agent is declined, the mission stops with
     `role_hire_rejected`, as in M4.
   - (Amended by S33.) A role whose agent was declined fails with
     `role_hire_rejected` even when the approval as a whole is approved.

### C. Work that keeps going

6. **Rework reaches the work that used it.** When a failed check's covered
   work has started dependents, the rework round also sends back every
   started, non-verification node that depends on the covered work, directly
   or transitively. It is one round, with the same round limit.
   - A dependent with a live run is sent back after that run ends.
   - The mission still stops with `rework_used_downstream` when a dependent
     is a `publish` node that is done: the deliverable already left
     Orqestra.
   - Each node sent back gets a comment that names the failed check and the
     covered node that changed.
   - (Amended by S34.) A started dependent that is not done is sent back when
     its task reaches `done`.
7. **A stopped mission can move to another project.** A new command,
   `POST …/missions/:id/move`, takes a project of the same company that is
   not archived and that the person can open. It is allowed while the
   mission is `blocked` or `paused`, or before launch.
   - In one transaction it moves the root, step and node tasks
     (`issues.projectId`), sets `missions.projectId`, and sets
     `projectMode` to `attached`. The source project is not archived or
     changed. (Amended by S35: each task drops its old project workspace.)
   - The mission's own execution budget and its spend stay with the
     mission. On resume, M4 decision 5 adds what is left of it to the new
     project's hard stop, as it does at launch.
   - The activity log records the move on the mission and on both projects.
8. **An imported mission continues as a new round with its own plan.** A
   new command, `POST …/missions/:id/continue`, is allowed only on a
   mission with stop code `imported`. It makes a round whose plan is the
   imported plan without the nodes that are done, and it skips the
   Strategist.
   - The round takes a fresh capability snapshot and resolves each role
     again: a role whose agent came with the import reuses it, and any
     other role hires.
   - (Amended by S36.) The round keeps the whole imported plan. Its done
     nodes link to the imported mission's done tasks and get no new task,
     so a dependency on done work is met. Without them the plan would fail
     rules `G3`, `G7` and `G8`.
   - The plan is validated, estimated and approved as any plan is, then
     launched with a new execution budget.
   - The imported mission stays `cancelled`; terminal phases stay terminal.
     Its open node tasks are cancelled, each with a comment that links the
     new task in the new round.

## New storage

- `mission_roles.agent_billing_fingerprint` (text, nullable) and
  `mission_roles.agent_config_revision_id` (uuid, nullable) for decisions
  1–2 (amended by S31 and S32).
- `mission_nodes.rework_pending_round` (integer, nullable) for decision 6
  (amended by S34).
- `mission_roles.skills` (jsonb, the catalog ids the mission added) for
  decision 4.
- `missions.round_kind` (`follow_up` or `continue`, default `follow_up`)
  for decision 8.
- No change to `approvals`: per-agent decisions go in the decision request
  and the approval's stored decision.

## Phase 0 spikes

Each spike is a test in `server/src/__tests__/missions-m6-spikes.test.ts`
with embedded Postgres. A failed spike changes the decision before any code.

| Spike | Question | Decision at risk |
| --- | --- | --- |
| S31 edit detection | Does `agentConfigurationRevision` change on a model, connection and skill edit, and stay the same on an edit that does not touch configuration (name, title)? Does the next run use the new configuration? | 1–3 |
| S32 undo | Does `POST /agents/:id/config-revisions/:revisionId/rollback` restore the AI connection binding and the skills, and not only the adapter configuration? | 2 |
| S33 part of a team | Can `hire_agents` activate some agents and leave the others inactive, with budgets set only for the approved ones, in one transaction? Does a re-plan that drops a declined role leave its inactive agent unused? | 5 |
| S34 rework with a live run | Can a node with a live run be sent back after the run ends, without a second run starting on the old task in between? | 6 |
| S35 moving tasks | Can mission tasks move to another project when the source project has an execution workspace, the target is private, or a task has a live run? What do budgets, workspaces and project activity show after the move? | 7 |
| S36 continue | Does the plan validator accept an imported plan without its done nodes (rules `G*` and `W*`), and does a launched `continue` round create tasks only for the unfinished nodes? | 8 |

## Phase 0 results

The spikes are in `server/src/__tests__/missions-m6-spikes.test.ts`; all
seven tests pass on the M5 code.

- **S31, what a configuration revision covers: holds, with an amendment to
  decision 1.** A model, connection or skill edit changes
  `agentConfigurationRevision`, but so does a rename: the revision hashes the
  name, title, budget and metadata too. Comparing whole revisions would stop
  a mission on a rename. Amendment: a role stores a billing fingerprint, a
  hash of what the spending-class predictor reads (adapter type, model,
  `runtimeConfig.aiConnection`, `runtimeConfig.platformInference`) and the
  desired skills. Decision 1 compares fingerprints. An edit that keeps the
  fingerprint is not a mission event.
- **S32, rollback: holds, with an amendment to decision 2.**
  `rollbackConfigRevision` restores the model, the skills and the AI
  connection binding of an earlier revision. It refuses a revision that holds
  redacted secrets, or whose runtime configuration does not parse
  (`agentRuntimeConfigSchema`); an update accepts such a configuration, but a
  rollback does not. Amendment: a role stores the agent's configuration
  revision id when it becomes ready, and Undo rolls back to it. Undo is
  offered only when that revision can be rolled back; otherwise the page
  offers Accept and Ask for changes.
- **S33, part of a team: holds, with an amendment to decision 5.**
  `decideTeam` already handles each listed agent in a loop, so a decision per
  agent fits there. But a declined agent of an approved team leaves its role
  `awaiting_approval` for ever: the approval says approved, the agent row
  exists, and `settleApproval` waits for it to become assignable.
  Amendment: `settleApproval` reads the agent's lifecycle state. A role whose
  agent is `rejected` fails with `role_hire_rejected`, whatever the
  approval's status.
- **S34, rework and started work: holds, with an amendment to decision 6.**
  `reopenNodeIssue` reopens only a `done` task; a task in progress is left as
  it is. `mission_nodes.reworkRequestedAt` is taken: it marks the check at
  each round, and it decides whether a node has started. Amendment: a
  started dependent that is not done gets `rework_pending_round`. When its
  task reaches `done`, the reconciler reopens it for that round, with the
  comment of decision 6.
- **S35, moving a task: holds, with an amendment to decision 7.** Updating a
  task's `projectId` moves it to another project of the company, a private
  one too. A task pinned to the old project's workspace keeps no workspace:
  the update clears `projectWorkspaceId`. Amendment: a move clears each
  task's project workspace, and the next run picks one in the new project by
  the usual rules. Slice 6 adds a test for a task with an execution
  workspace, which this spike did not cover.
- **S36, an imported plan without its done nodes: fails as written; decision
  8 is amended.** The imported plan passes the validator whole. Without its
  done nodes it fails: `G3` (a check verifies a node that is gone), `G7`
  (roles own no node) and `G8` (nobody produces a required deliverable).
  Amendment: a `continue` round keeps the whole imported plan, so it
  validates as it is. Its done nodes link to the imported mission's done
  tasks (same company) and get no new task. Launch creates tasks only for
  the unfinished nodes, so a dependency on done work is already met.

## Implementation notes

- **Slice 2, edit detection, Accept and Undo.** Deviations from decisions
  1–2:
  - A new stop code, `role_agent_changed`, pauses the mission. The M2 code
    `role_spending_class_changed` stays a staffing failure that blocks a
    hire; reusing it would mix a block and a pause.
  - The fingerprint is canonical JSON with the predicted class in it, not a
    hash, so the class the mission accepted can be read back. A role's first
    fingerprint is recorded on the first pass after it is ready, so missions
    launched before M6 get one too.
  - Accept is Resume on that stop, as M5's billing check does. It needs
    budget permission for any class other than `subscription`, so
    `end_priced` counts as priced. It does not estimate the unfinished nodes
    again; slice 3 adds a new estimate for every role change.
  - Undo rolls back on the root connection, before the mission's
    transaction: an agent lifecycle command refuses to run inside it.
- **Slice 3, change a role.** Deviations from decisions 3-4:
  - A change stays inside the agent's harness. Moving to another adapter
    would replace the agent, which slice 4's replace-the-role path owns.
  - The budget check refuses with `mission_budget_raise_needed`. It does
    not offer to raise the budget in the same step; the board raises it
    first, then changes the role.
  - A change while the mission is paused for `role_agent_changed` also
    clears that pause once nothing else is left to accept.
  - Migration 0544 adds `mission_roles.skills`. Hires before M6 have an
    empty list, so a change never removes their skills.
- **Slice 4, part of a team.** Deviations from decision 5:
  - A new rule `F3` refuses a revision that keeps a declined role's key.
    Without it, a revision could keep the key, and the failed role row
    would block staffing again.
  - "Every agent declined" counts hired roles only: a mission whose reused
    roles remain, but whose hires were all declined, stops as in M4.
  - With no replan left, a partly declined team stops with
    `role_hire_rejected` instead of revising.
- **Slice 5, rework that reaches later work.** Deviations from decision 6:
  - Migration 0545 adds `rework_pending_check_key` next to
    `rework_pending_round`, so the comment can name the failed check when
    the node is sent back later.
  - A done node counts as started even when its task was never checked
    out.
  - M3's integration test "stops instead of reworking work that later work
    already used" moved to the M6 suite with the new behavior.
- **Slice 6, move a mission.** Deviations from decision 7:
  - The new project's hard stop is raised at the move, not at resume. A
    move then needs budget permission for a launched mission, and the
    budget is ready whichever way the mission goes on.
  - A task's execution workspace is kept; only the project workspace is
    dropped. The test for a task with an execution workspace, planned
    here, is not written yet: the fixtures have no execution workspace.
  - Only the board page offers Move; the Orqestra app does not.
- **Slice 7, continue an imported mission.** Deviations from decision 8:
  - A task belongs to one mission node (`mission_nodes_issue_uq`), so a
    done imported task moves to the round's node; the imported node keeps
    no task. The imported mission is history, and the work goes on in the
    round.
  - The round sorts the imported nodes into dependency order before it
    validates them: an import need not keep the order, and rule `G4`
    checks it.
  - A role whose nodes are all done is still staffed.
  - The plan validation and estimate that a plan proposal runs moved to
    `checkPlan` in `application/proposals.ts`, which both use.
  - Only the board page offers Continue.
- **Slice 8, docs and e2e.** `doc/MISSIONS.md` has an M6 section and an
  updated "Not built yet". `tests/e2e/missions-team-move.spec.ts` covers a
  part-of-team approval and a move on the board pages, with stubbed mission
  and approval views, as the M4 team spec does.

## Slices

Each slice is a commit with its tests, red first.

1. **Phase 0 spikes**, and amendments to this plan.
2. **Edit detection, Accept and Undo** (decisions 1–2). Smallest, and it
   closes a gap from M5's billing check.
3. **Change a role from the mission** (decisions 3–4): command, both UIs,
   new estimate.
4. **Part of a team** (decision 5): agent lifecycle, the re-plan, both UIs.
5. **Rework that reaches later work** (decision 6).
6. **Move a mission** (decision 7): command, project picker in both UIs.
7. **Continue an imported mission** (decision 8).
8. **Docs and e2e:** `doc/MISSIONS.md`, and one e2e test for a part-of-team
   approval and a move.

## Not in M6

- From M4: editing or replacing a file after planning starts, files with a
  change request in the UIs, a file control on the admin Missions page, and
  drafts shared between people (see board decision 6).
- Publishing without a person's confirmation.
- Moving a mission while its work runs, or to another company.
- A mission changing an agent it reused.
- Generic plan decomposition outside missions.

## Board decisions (approved)

1. **An edit to a hired agent in another spending class:** stop the mission
   and ask to Accept or Undo (decisions 1–2, recommended), or only warn on
   the mission page and keep running until the billing check sees it.
2. **Role changes from the mission:** allow them for hired roles when no run
   is live (decisions 3–4, recommended), or only through a change request
   that the Strategist re-plans.
3. **Declined roles:** re-plan around them (decision 5, recommended), or stop
   and let the board ask for changes.
4. **Rework that reaches later work:** send the later work back too
   (decision 6, recommended), or keep the stop and add a "Rework anyway"
   action to it.
5. **Imported missions:** continue as a new round on the imported plan
   (decision 8, recommended), or keep follow-up rounds only.
6. **Inputs:** leave the M4 input items for a later milestone (recommended),
   or add files after planning starts to M6 as slice 8, with docs and e2e
   moving to slice 9.
