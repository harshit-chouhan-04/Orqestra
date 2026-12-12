# Orqestra Missions M3: iterate on results

Status: decisions approved by the board on 2026-12-08. Phase 0 spikes done on
2026-12-11 on branch `orqestra/missions-m3` (see "Phase 0 results"). Slices 2
(rework), 3 (change requests and revisions), 4 (follow-up rounds), 5
(Strategist protocol), 6 (UI) and 7 (docs and e2e) are built; see
"Implementation notes".
Builds on M1 (`doc/plans/2026-12-07-orqestra-missions-m1.md`) and M2
(`doc/plans/2026-12-08-orqestra-missions-m2.md`), both merged to `master`.

M2 runs an approved plan once. When the work is not right, the mission stops
and a person must start again. M3 lets a mission change course after launch:

1. **Rework.** A failed check sends the work back to its maker, a limited
   number of times, before it stops for a person.
2. **Change a running or stopped mission.** The board asks for changes. The
   Strategist proposes a plan revision. The board approves it and applies it.
   Finished work stays. New roles are staffed. Removed work is retired.
3. **Follow-up rounds.** A completed mission can get a linked follow-up in the
   same project, with the same team and the earlier results as input.

M3 stays behind `enableMissions`. The Orqestra pages show it behind
`enableOrqestraHome`. M3 adds no new task, approval, execution or budget
system. Each decision names the existing mechanism it uses.

## Before Phase 0

Run one mission end to end with a real model: plan, launch, staff, execute,
report. No mission has passed planning outside tests. M3 changes the execution
path, so its baseline must be known to work first. Record the result in
"Implementation notes" of the M2 plan.

## Locked decisions

### Rework

1. **A failed check reopens the work it checked.** Today a verification task in
   `blocked` (started, all inputs `done`) stops the mission with
   `verification_failed`. In M3 the reconciler first tries a rework round:
   - it reads the verifier's reason: the latest comment by the verification
     task's assignee after the task was started (port `verificationFailureNote`);
   - it sets each node the check covers (`verifiesNodeKeys`) back to `todo`,
     with a comment that quotes the reason and names the round;
   - it adds a comment on the verification task: "Recheck after rework, round N".
   The verification task stays `blocked`. Its blockers are open again, so the
   existing rule does not see a failure (`blockersOpen` is true). When the
   reworked nodes are `done`, the existing dependency path wakes the verifier
   (M2 S7). No new task is created. The history stays on the original tasks.
2. **Rework is limited.** A new setting `maxReworkRounds` (default 2) counts
   rounds per verification node (`mission_nodes.rework_round`). When the limit
   is reached the mission stops as today, with the new code
   `rework_limit_reached`. The value 0 turns rework off and gives M2 behavior.
3. **Rework does not touch used work.** A round is refused, and the mission
   stops for a person, when a non-verification node that depends on a reworked
   node has started. Its work used the old output. A person decides.
4. **Rework spends from the execution budget.** The reworked tasks run in the
   mission project, so the project hard stop covers them (M2 decision 9). No
   new budget.

### Change a running or stopped mission

5. **A change request starts a re-plan.** New board action
   `POST /companies/:id/missions/:id/changes` (`text`, `expectedPhaseVersion`).
   It applies in `executing`, `blocked` and `paused`. The mission moves to a new
   phase `replanning` and starts a Strategist step `replan`. Running work is not
   stopped: agents keep working while the Strategist plans.
6. **The Strategist sees what exists.** The step context gains a `revision`
   block: the change request, the current plan, every node with its status and
   whether it is frozen, rework notes, and execution spend so far.
7. **Frozen nodes stay as they are.** A node is frozen when its task is `done`
   or was started. The plan validator gets the frozen keys. A revision must keep
   each frozen node unchanged (same key, kind, role, dependencies, title and
   description). It may change or remove open nodes that did not start, add
   nodes, add roles, and stop using roles.
8. **The revision goes through the existing approval.** `replanning` ends like
   `planning`: a plan proposal, the estimate, and the same `awaiting_approval`
   interaction (decideApproval). The approval screen shows the difference: kept,
   changed, new and removed steps, new roles, and the extra estimate.
   A new limit `maxReplans` (default 3) counts revisions per mission
   (`replan_limit`).
9. **Approving does not spend. Applying does.** An accepted revision moves the
   mission to `approved` with `launchedAt` already set. The board applies it with
   the existing launch action. For a launched mission, launch means "apply
   the revision": `executionBudgetCents` is the new total, and launch raises the
   project hard stop through `upsertPolicy`, as in M2.
10. **Apply is checked again.** At apply time the reconciler computes the frozen
    set again. If a node that the revision changed or removed started in the
    meantime, apply is refused (`mission_revision_stale`) and the mission goes
    back to `replanning`. This counts against `maxReplans`.
11. **Apply changes the graph in one pass.**
    - Removed open nodes: the mission cancels their tasks and marks the rows
      `retired_at`. `decideExecuting` ignores retired rows, so they do not
      trigger `node_cancelled`.
    - Changed open nodes: the task gets the new title, description, assignee
      and blockers through `issueService.update`.
    - New nodes: created as in M2, with the revision id on the row.
    - New roles: claimed and staffed with the M2 hire path. The mission is in
      `staffing` until every new role is `ready`. The kept nodes keep running.
    - Roles no longer used: their agents get no new tasks and stay idle
      (M2 decision 12).
12. **Each revision is a document revision.** The `plan` document on the root
    task gets a new revision. `planRevisionId` points at it. `approvedPlan`
    reads the current one, as today.

### Follow-up rounds

13. **A completed mission stays completed.** `completed` stays terminal. The
    board asks for changes on a completed mission by creating a follow-up:
    `POST /companies/:id/missions` with `parentMissionId`.
14. **A follow-up continues the parent's project.** It uses the parent's goal
    and project, with the new project mode `continued`. Launch accepts
    `continued`, because a mission created that project and its budget. Rule:
    the parent is `completed`, it is in the same company, and it has no other
    open follow-up.
15. **The follow-up has its own budgets.** Create raises the project's lifetime
    hard stop by the follow-up's planning budget and records
    `planning_spend_baseline_cents`. Planning spend is project spend since that
    baseline. Execution spend already uses `launch_spend_baseline_cents` (M2).
16. **The Strategist starts from the earlier results.** The step context gains
    a `parent` block: the parent's brief, final plan, report and the documents
    its tasks produced. The parent's hired agents are in the capability
    snapshot, so the plan can `reuse` them. A reused agent keeps its history.
17. **Rounds belong together.** `round` is 1 for a new mission and parent + 1
    for a follow-up. The API returns `parentMissionId`, `round` and the ids of
    the other rounds, so the UI shows one request with several rounds.

## State machine changes

- New phase `replanning`. It behaves like `planning` (step, retries, budget
  check, over-cap rule), with the step `replan`. It is a resume phase.
- New stop codes: `rework_limit_reached`, `rework_used_downstream`,
  `replan_limit`, `revision_stale` (as an event code, not a stop).
- New effects: `start_rework` (with node keys and round), `apply_revision`,
  `retire_nodes`.
- `decideExecuting`: a failed check returns `start_rework` while rounds remain
  and no downstream node started. Otherwise it stops as listed above.
- `approved` with `launchedAt` set means "revision approved, waiting to apply".
- `decideMission` stays the only transition function.

## New storage

| Change | Purpose |
| --- | --- |
| `missions.parent_mission_id`, `missions.round` | Follow-up rounds. Company-scoped foreign key to `missions`. |
| `missions.change_request`, `missions.replan_count` | The open change request and the revision counter. |
| `missions.planning_spend_baseline_cents` | Planning spend of a follow-up round. |
| `mission_nodes.rework_round` | Rework rounds per verification node. |
| `mission_nodes.retired_at`, `mission_nodes.added_in_revision_id` | Nodes removed or added by a revision. |
| `project_mode` value `continued` | A follow-up in the parent's project. |

All columns are nullable or have defaults. Every migration declares itself
online-compatible (`-- paperclip:migration-compat`), and `pnpm check:migrations`
runs before the PR.

## New narrow ports

| Port | Built on |
| --- | --- |
| `verificationFailureNote` | issue comments by the task assignee after `startedAt` |
| `reopenNodeIssue` (with comment) | `issueService.update` (`status: "todo"`) and the comment service |
| `updateNodeIssue` | `issueService.update` with `blockedByIssueIds` |
| `retireNode` | `mission_nodes.retired_at` and `issueService.update` (`cancelled`) |
| `raiseProjectBudget` | `upsertPolicy` (exists from M2 launch) |

## Phase 0 spikes

Each spike is a test in `server/src/__tests__/missions-m3-spikes.test.ts` with
embedded Postgres. A failed spike changes the decision before any code.

| Spike | Question | Decision at risk |
| --- | --- | --- |
| S10 reopen a done task | Can the service set a `done` task to `todo`? Does the assignee get a wake? Does a blocked dependent stay blocked, and get woken again when the task is `done` again? | 1 (else: create a new rework task and add it as a blocker of the check) |
| S11 the verifier's reason | Can the reason be read reliably as the assignee's latest comment after the task started? | 1 |
| S12 change blockers on an open task | Does `issueService.update` with `blockedByIssueIds` replace the edges, refuse cycles, and keep the dependency wake? | 11 |
| S13 a second budget on one project | Does a second raise of the lifetime project policy pause and resume correctly, and does a spend baseline give per-round spend? | 15 |
| S14 frozen nodes under load | While a revision is planned, can a node start between the validator and apply? Measure that the apply check (decision 10) catches it. | 10 |

## Phase 0 results

All five spikes pass (`server/src/__tests__/missions-m3-spikes.test.ts`). No
decision changes. One decision gets a stricter rule.

- **S10 holds decision 1.** `issueService.update` sets a `done` task back to
  `todo` and clears `completedAt`. It keeps `startedAt`. The mission's existing
  wake path (`queueIssueAssignmentWakeup`) sets no idempotency key, so each
  round wakes the assignee. While the work is open, the check stays `blocked`
  and is not woken. When the work is `done` again, the check is wakeable again,
  and the dependency backstop wakes it in each round.
- **S11 holds decision 1.** The port `verificationFailureNote` reads the
  latest comment by the check's assignee with `origin = comment`, not deleted,
  created at or after the check's `startedAt`. It ignores older notes and other
  authors. Each checkout sets `startedAt` again, so a later round reads its own
  reason.
- **S12 holds decision 11.** `issueService.update` with `blockedByIssueIds`
  replaces the edges and refuses a cycle. The task then wakes for its new
  blockers only, and only when all of them are `done`. Title, description,
  assignee and blockers change in one update.
- **S13 holds decision 15.** A second and a third raise of the project's
  lifetime hard stop (`upsertPolicy`) each resume the project, and the project
  stops again at the new cap. The baseline is `computeObservedSpend(...).totalExact`
  at create time. Round spend is the observed spend minus the baseline.
- **S14 makes decision 10 stricter.** A node that is checked out after the
  revision was planned has `startedAt` set, so the frozen set computed again
  sees it. A check before the apply transaction is not enough: a checkout can
  start between the check and the write. **Apply locks the issues of every node
  that the revision changes or removes (`SELECT … FOR UPDATE`) inside its
  transaction, and computes the frozen set again under that lock.** A checkout
  that arrives during apply waits for the lock, then gets a 409 when apply
  retired the node.

Open items:

- The backstop was tested with a fake `enqueueWakeup`. Its de-duplication
  against wake requests stored by a real heartbeat is not covered; slice 2
  covers it with the heartbeat's own queue.
- The live end-to-end run ("Before Phase 0") is still to do. It needs a model
  key. It runs before slice 2 changes the execution path.

## Implementation notes

Found or decided while building M3. Each is covered by
`server/src/__tests__/missions-m3.test.ts` unless noted.

- **Slice 2: a check fails again only after its agent picked it up again.**
  When the reworked work is `done`, the check is still `blocked`, with its old
  `startedAt` and its inputs closed. The M2 rule saw that as a new failure and
  started the next round before the verifier rechecked. Each round now records
  `mission_nodes.rework_requested_at`, and a check counts as started only when
  its `startedAt` is later. Checkout sets `startedAt` again (S11), so a real
  recheck that fails still starts the next round. The test failed before the
  fix.
- **Slice 2: existing missions get rework.** `maxReworkRounds` is read from the
  mission's settings snapshot, so a mission created before M3 gets the code
  default (2). The M2 tests set it to 0 to keep testing the M2 stop.
- **Slice 2: the reopened tasks' agents are woken after commit,** as M2 wakes
  new node tasks. A crash between the commit and the wake leaves a reopened
  task without a wake, the same gap M2 has for new tasks; the stall timeout
  then stops the mission for a person.

- **Slice 3: the running plan has its own column (amends decision 12).** A
  revision proposal replaces `plan_revision_id`, but the mission keeps running
  the old plan until the revision is applied. `missions.applied_plan_revision_id`
  records the running plan. Launch sets it, and a change request pins it for a
  mission launched before M3. Execution, staffing, tasks and the report read the
  running plan; Launch and the approval read the newest revision.
- **Slice 3: no planning budget once launched (amends decision 8).**
  `planningSpend` is the project's whole spend, so after launch it includes the
  work, and the planning-budget check would pause every revision at once.
  `replanning` skips it. The Strategist's revision runs spend from the
  execution budget under the project hard stop, like rework (decision 4).
  Resume refuses `planningBudgetCents` on a launched mission, because the
  project hard stop holds the execution budget.
- **Slice 3: the Strategist is not gated in `replanning`.** A launched mission
  does not recheck the Strategist's setup. If it cannot run, the step times out
  and the mission stops as `step_attempts_exhausted`.
- **Slice 3: dropped roles are left alone.** Staffing no longer fails a role row
  that the running plan does not list. Execution facts count only the running
  plan's roles.
- **Slice 3: tasks of revised nodes.** A node that a revision adds back after
  removing it gets a new task; the task's idempotency key includes the revision
  (`added_in_revision_id`). A changed task that waits for a new node is set to
  `blocked` at apply and gets the new task as a blocker when it is created. A
  changed task whose role is new gets its agent once staffing finishes.
- **Slice 3: the stale check and the counter.** A stale apply goes back to
  `replanning` with `replan_count` + 1, keeping the change request. At the limit
  it stops as `replan_limit` (resume phase `replanning`).
- **Slice 4: `project` or `parentMissionId`.** Create takes exactly one of
  them. A follow-up of a mission in an attached project is `attached` too, so
  Launch still refuses it; only a project a mission created can be continued.
- **Slice 4: the hard stop at create.** Create sets the project hard stop to
  the project's spend so far plus the planning budget, not "the current limit
  plus the budget": headroom left over from the parent's execution budget is
  not carried into the new round. Resume raises it to the baseline plus the new
  planning budget.
- **Slice 4: planning spend in the view.** A round's planning spend is project
  spend from its baseline up to its launch. This also fixes M2's view, which
  kept counting execution spend as planning spend after launch.
- **Slice 4: rounds list.** `rounds` is the round's own ancestry, then its
  latest follow-ups. A cancelled follow-up drops out of the list once a newer
  follow-up of the same parent exists, unless it is the round being viewed.
- **Decided in slice 6: credits per request.** `creditsUsedMicro` counts
  credits for the whole project, so every round shows the request's total. The
  request page labels it "across all rounds" once there is more than one round.
- **Decided in slice 6: no way back to the old plan in M3.** A mission whose
  revision keeps being rejected stops as `plan_rejection_limit`; Retry revises
  again and Cancel ends it. Dropping the change request and returning to the
  old plan is listed under "Not in M3".
- **Slice 6: the extra cost.** A replan proposal stores the running plan's
  estimate on its own estimate (`running`), so the view can show the revised
  plan's estimate minus the running plan's (`revision.extraCents`) without a new
  column. It is null unless both estimates are complete. Launch suggests the
  current budget plus the extra high bound (`suggestedRevisionBudgetCents`).
- **Slice 7: the e2e stubs the mission.** An e2e server cannot produce a
  launched mission (that needs the Strategist's runs and a staffed team), and
  its database is private to the server. `tests/e2e/missions-changes.spec.ts`
  uses a real company and page and stubs the mission endpoints with a mission
  stopped after its rework rounds; it checks the browser journey and the
  request body. The server side is covered by `missions-m3.test.ts`.
- **Slice 6: rework in the view.** A check's rework round is stored on the
  check node. The view also gives it to the steps the check verifies, because
  that is the work a person sees being redone.

## Slices

Each slice is a commit with its tests. Tests go in
`server/src/__tests__/missions-m3.test.ts` and
`server/src/modules/missions/missions-domain.test.ts`.

1. **Phase 0 spikes**, and amendments to this plan.
2. **Rework loop:** decisions 1–4, the setting, the state machine rule, the
   ports. Red-green tests: a failed check reopens the work, the recheck passes,
   the limit stops the mission, downstream work blocks rework.
3. **Change requests and revisions:** decisions 5–12, the `replanning` phase,
   the validator's frozen rule, apply. Tests: kept, changed, removed and new
   nodes; a new role is hired; a stale apply goes back to `replanning`.
4. **Follow-up rounds:** decisions 13–17, the project mode, the budgets.
   Tests: launch of a `continued` mission, per-round spend, reuse of the
   parent's agents.
5. **Strategist protocol:** the `replan` step and the `revision` and `parent`
   context in `doc/MISSIONS.md` and the Strategist instructions.
6. **UI:**
   - Missions page: a Changes action, the revision difference on approval,
     rework rounds in Progress, and links between rounds.
   - Orqestra: "Ask for changes" becomes a change request while work runs or
     is stopped, and a follow-up round when it is done (it sends
     `parentMissionId`, not constraint text). The request page shows rounds,
     "Being fixed after a check (round 1 of 2)", and the plan difference with
     the extra cost before Start work.
   - Shared types, validators and API clients are updated in the same slice.
7. **Docs and e2e:** `doc/MISSIONS.md`, and one e2e test for a change request
   on a stopped mission.

## Not in M3

- Rework of work whose downstream tasks have started (stops for a person).
- Stopping running work during a re-plan.
- Changing a hired agent's model or adapter.
- Dropping a change request to go back to the old plan (decided in slice 6).
- A batch hire approval, mission export, publishing outside Paperclip,
  attachments, model choice through AI connection bindings, and a billing
  check after a run. See the proposed M4 and M5 below.

## Later phases (proposal only)

- **M4: fewer clicks, better inputs.** One approval for several hires,
  launching into an existing project, attachments on a request, a status
  summary in the list API, drafts stored on the server.
- **M5: outside Paperclip.** Publishing deliverables, mission export, model
  choice through AI connection bindings, a billing check after a run, and the
  `mission-planning` skill.

## Board decisions (approved)

1. Rework reopens the original task (decision 1), or creates a new rework task.
2. `maxReworkRounds` default 2, and 0 turns rework off.
3. Change requests are allowed while work runs, and the work keeps running
   (decision 5), or only when the mission is stopped.
4. A completed mission gets a linked follow-up round (decisions 13–17), and
   `completed` stays terminal.
5. Extra budget is set when the revision is applied, not when it is approved
   (decision 9).
