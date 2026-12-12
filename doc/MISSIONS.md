# Missions

A mission turns one prompt into a plan the board approves (M1), runs it (M2),
and changes course after launch (M3):

prompt → brief → capability snapshot → workforce proposal → validated task graph → cost estimate → approval
→ launch → staffing → tasks → execution → report.

In M3 a failed check sends its work back for rework, the board can ask a
running or stopped mission for changes (the Strategist revises the plan, the
board approves and applies it), and a completed mission can get follow-up
rounds in the same project.

M4 removes friction around a mission: one approval hires the whole new team, a
mission can work inside a project that already exists (with its own budget
there), a request can carry files the Strategist reads, the list shows each
request's status, progress and spend from one call, and drafts live on the
server.

M5 connects a mission to the rest of the platform: a role can run on a shared
AI connection, each run is checked against how its estimate said it would be
billed, deliverables link to the outputs that fill them and download as one
zip, a plan can publish a deliverable through an Apps connection after a
person confirms, missions travel with a company export, and the Strategist and
hired roles get catalog skills.

Approving a plan spends nothing. Work starts only when the board launches the
mission with an execution budget. Missions are an experimental feature behind
`enableMissions` (Instance settings → Experimental). The code and its tests are
the source of truth; see `doc/plans/2026-12-07-orqestra-missions-m1.md` and
`doc/plans/2026-12-08-orqestra-missions-m2.md` and
`doc/plans/2026-12-08-orqestra-missions-m3.md` and
`doc/plans/2026-12-11-orqestra-missions-m4.md` and
`doc/plans/2026-12-12-orqestra-missions-m5.md` for the decisions behind it.

## Where it lives

| Piece | Location |
| --- | --- |
| Module (domain, application, adapters) | `server/src/modules/missions/` |
| HTTP routes | `server/src/routes/missions.ts` |
| Tables | `missions`, `mission_proposals`, `mission_roles`, `mission_nodes`, `company_mission_settings` (`packages/db/src/schema/`) |
| Shared contracts and validators | `packages/shared/src/missions.ts` |
| Strategist built-in agent | `server/src/built-ins/agents/strategist/AGENTS.md`, definition in `services/built-in-agents.ts` |
| Board UI | `ui/src/pages/Missions.tsx` |

The domain layer is pure: the caller passes the clock, and it has no database or
service imports. `node scripts/check-module-boundaries.mjs` enforces the layering.

## What it reuses

A mission adds no parallel task, approval, or execution system:

- **Goal, project and root task.** Creating a mission creates a goal, a project
  (or attaches to an existing one), and a root task with origin `mission_root`.
- **Step tasks.** Each Strategist step is an ordinary task (`mission_step`) assigned
  to the Strategist and woken through the normal assignment wakeup. The step task's
  description carries the mission id and the JSON schemas for the answer.
- **Documents.** An accepted brief and plan are written as the root task's `brief`
  and `plan` documents.
- **Interactions.** Clarifying questions are an `ask_user_questions` interaction,
  and plan approval is a `request_confirmation` that targets the `plan` document
  revision. Both live on the root task.
- **Budgets.** In created-project mode, the planning budget is a lifetime hard stop
  on the mission's project, with a per-run reservation. In attach mode the cap is
  checked before each step but not enforced mid-run (a soft cap). An attached
  mission counts only its own spend (M4): cost events on its task tree, which is
  the root task, its descendants, and any task whose `originIssueId` is in the
  tree. Created and continued projects count all project spend.
- **Hiring.** A launched mission hires each `hire` role through the normal
  lifecycle (`requestHire`). When the organization requires approval, the
  agents stay pending and the staffing pass asks once for all of them with one
  `hire_agents` approval (M4), which every hired role waits on. Approving it
  activates every listed agent of the company with its monthly limit; rejecting
  it declines them all, and the mission stops with `role_hire_rejected`. Like
  `hire_agent`, it cannot be withdrawn from the inbox, only decided. Other hire
  flows keep `hire_agent`. `hire_agents` is made only by the server, so it is
  not in `APPROVAL_TYPES` and the create-approval route refuses it.
- **Tasks and dependencies.** Each plan node becomes an ordinary visible task
  (`mission_node`) under the root task, assigned to its role's agent, with the
  node's dependencies as `blocks` relations. Agents check tasks out as usual; the
  dependency wakeup and its backstop wake blocked tasks when their blockers are done.
- **Activity and live updates.** Mutations log activity with entity type `mission`.
  The UI invalidates mission queries on those events.
- **Delivery work.** The reconciler runs on the `missions` delivery queue, woken by
  hints, by each mission's `next_check_at` deadline, and by company recovery sweeps.

## Lifecycle

`initializing → awaiting_strategist → understanding → (clarifying) → planning →
awaiting_approval → approved → staffing → executing → completed`, with
`blocked`, `paused`, `cancelled` and `failed` as stops. `completed`,
`cancelled` and `failed` are terminal; an approved mission waits for Launch. `decideMission` in `domain/state-machine.ts` holds every transition.
`application/reconcile.ts` applies a decision under a row lock with a
compare-and-set on `phase_version`. A pass that would change nothing writes nothing.

The Strategist runs a step only when every guard holds:

- it is provisioned, approved and ready (a newly hired agent waits as
  `strategist_preparing` while the lifecycle driver prepares it);
- it has a monthly budget with a hard stop;
- it has run limits (timeout, turn cap, daily cost, concurrency);
- its spending class can be bounded. `unpriced` models are refused. An
  OpenCode agent on an `openrouter/<id>` model counts as `end_priced` while
  OpenRouter's price list has the model (see [model-pricing.md](model-pricing.md)).

## Execution (M2)

**Launch** (`POST /companies/:id/missions/:id/launch`, board, budget permission):
`expectedPhaseVersion`, `executionBudgetCents`, and `acknowledgeUnpricedWork`,
which is required when the estimate is not `complete`. Launch is refused over
the mission's execution cap. Launch records one `mission_roles` row per role
and one `mission_nodes` row per node (in dependency order). For a project the
mission created, it raises the project's lifetime hard stop to planning spend
plus the execution budget, with the `executionRunReservationCents` reservation.
For an attached project (M4) it adds to the owner's hard stop instead: the new
amount is max(current amount, project spend) + the execution budget, and the
owner's other policy settings stay. The change is logged as
`mission.project_budget_raised` on the project.

**Staffing.** A `reuse` role is ready when its agent can take work. A `hire`
role is claimed (`pending → hiring`) before the hire. The hired agent carries
`metadata.missionId` and `metadata.missionRoleKey`, so a retry after a crash
adopts it instead of hiring twice. The hire's configuration comes from settings,
never from the model:
- the adapter and model the plan resolved, on the legacy runner;
- the source agent's company secret references and non-secret flags (a person's
  own secret or an inline key is never copied, and such a source is refused);
- the Strategist's run limits, and a `roleMonthlyBudgetCents` monthly hard stop.

The spending class is predicted again from the final configuration. A hire whose
class differs from the approved estimate stops the mission as
`role_spending_class_changed`. Tasks are created only once every role is ready.

An agent on Orqestra's own key (`runtimeConfig.platformInference`) is
`live_priced`: the platform proxy records and prices each call. A hire from such
an agent keeps the key and copies no credential.

**AI connections (M5).** A company AI connection is a model candidate when it
is shared (the organization's grant), installed for every agent of the company,
active and healthy, and its provider has a harness (Anthropic runs on
`claude_local`). It offers the models agents of that harness already use, or the
harness's default model. A connection that lists agents is skipped: it refuses
an agent hired after it. For the same model, the connection replaces the
candidate from an agent's own key, because the board can see and revoke it. Its
class comes from the connection's method, and so does the class of an existing
agent bound to a connection. A role resolved to a connection is hired with
`runtimeConfig.aiConnection` set to a `shared` binding and no copied key. If
the connection is no longer open to every agent at hire time, the role fails
with `role_model_unset`. Both UIs name the source of each role's model: "your
Team Claude connection" or "server key".

**Billing check (M5).** After each run on a mission task settles (its accounting
wrote the cost, and no late receipt is owed), the reconciler compares the run's
cost events with the class the estimate approved for the agent's role. The
Strategist has no approved class, so its current configuration's class stands
in. Unpriced metered usage contradicts every class but `unpriced`; priced metered
usage contradicts `subscription`. A contradiction pauses a running mission as
`run_billing_unexpected` and logs `mission.run_billing_unexpected` with the run
and the counts. Each run is checked once (`mission_run_checks`). Resume accepts
the contradiction, so that agent's later runs no longer pause the mission.

**Progress.** The reconciler reads the node tasks:
- every task `done` → `completed`: a `report` document on the root task, and the
  root task `done`;
- the project paused by its hard stop → `paused` (`execution_budget_reached`). The
  board raises the budget from the project's budget incident, and the mission
  continues on its own. The mission's Resume refuses this stop;
- an attached mission whose own spend reached its execution budget → `paused`
  (`mission_budget_reached`, M4). The shared project keeps running other work.
  Resume needs a larger `executionBudgetCents` than the budget and the spend,
  and adds the raise to the project's hard stop. Runs under way finish, so the
  overrun is at most one run per active task;
- a task cancelled or missing → `blocked` (`node_cancelled`);
- a verification task the verifier blocked after its inputs were done is a failed
  check. **Rework (M3):** the reconciler reads the verifier's reason (its latest
  comment since the check started), sets each task the check covers
  (`verifiesNodeKeys`) back to `todo` with a comment that quotes the reason and
  the round, notes "Recheck after rework, round N of M" on the check, and wakes
  the reopened tasks' agents. The check stays `blocked` while its inputs are
  open; the dependency path wakes it again when they are done. The mission stops
  instead (`blocked`):
  - `rework_limit_reached` when the check already used `maxReworkRounds`
    (default 2) rounds;
  - `rework_used_downstream` when a later non-verification task that depends on
    the checked work has started: it used the old output, so a person decides;
  - `verification_failed` when `maxReworkRounds` is 0 (the M2 behavior), or the
    check covers no task.

  Reworked tasks run in the mission project, so the execution budget's hard stop
  covers them;
- no task change for `stallTimeoutHours` → `blocked` (`stalled`).

**Deliverables (M5).** A node task's description says how to hand in each
deliverable it produces: a document whose key is the deliverable key, or a work
product with `metadata.deliverableKey` (and `metadata.attachmentId` for a file
attached to the same task). The issue routes refuse, with 422
`mission_deliverable_key_refused`, a document key or a work product that names a
deliverable of the mission that the task's plan node does not produce. Only node
tasks (`origin_kind` `mission_node`) are checked; other keys are ordinary.

After launch the view's `deliverables` lists each deliverable with the outputs
its producing tasks linked: documents, links and files. An output on a task that
does not produce the key is ignored. The report lists them the same way, and a
required deliverable with no output as "missing". `GET
/companies/:companyId/missions/:missionId/deliverables.zip` downloads the
results: a folder per deliverable with its documents as Markdown and its files
under `files/`, and `manifest.json` at the root. It uses the same company access
as the mission view and adds no storage.

**Publish steps (M5).** A plan can add a `publish` node that sends one
deliverable through a write tool of an Apps connection: `publish` names the
connection, the tool and the deliverable key. The capability snapshot lists the
candidates as `publishTools`: active write tools of enabled, active connections
whose purpose is `tool`. Rule `G16` refuses a publish node whose tool is not in
that list, whose deliverable no node before it produces, or that produces a
deliverable itself, and a `publish` field on any other kind of node. The publish
task's description names the tool and the deliverable, says a person confirms
the call through the tool gateway's existing gated action, and asks for a work
product with the published URL and the deliverable key, which is how the place
it went shows among the deliverable's outputs. A revision keeps a started
publish node's target (rule `F1`).

The view's `pendingConfirmations` lists the `request_confirmation` interactions
still pending on the mission's node tasks, and the list digest counts them. The
consumer app shows each one with Approve and decline on the request page and
marks the request "Needs you"; the board page links each to its task.

**Export and import (M5).** Company export (bundle schema version 8) exports
mission root, step and node tasks as ordinary tasks, with their documents. Each
mission whose root task is exported goes in `missions/<slug>.json`, indexed by
the `missions` section of `.paperclip.yaml`: title, prompt, phase, settings,
brief, plan, estimate, roles (agents by slug), nodes (tasks by slug), round and
parent round, and the goal's title. Approvals, interactions, runs, budget
policies and the capability snapshot stay behind. Import creates each mission as
history after the tasks: a finished mission keeps its ending, any other arrives
`cancelled` with the stop code `imported`. Its brief and plan become accepted
proposals with no run, bound to the imported plan document, and it gets a new
goal with the old goal's title. It runs nothing; a person continues it with a
follow-up round, which an imported mission allows. Imported tasks lose their
mission origin, so they are ordinary tasks. A bundle at version 7 or lower warns
that it predates mission transfer.

Retry restarts from the stop's phase. In staffing, it hires or checks the failed
roles again. **Cancel** cancels the open tasks and withdraws open hire approvals.
Hired agents stay and are idle; they run only when work wakes them.

## A team that can change (M6)

M6 makes a running mission easier to steer when its team or its work
changes. The plan is `doc/plans/2026-12-12-orqestra-missions-m6.md`.

**Edits to a staffed agent (M6).** Once a mission launches, each ready
role records its agent's billing fingerprint: adapter, model, AI connection,
Orqestra's key, skills and the predicted spending class
(`mission_roles.agent_billing_fingerprint`), and the agent's configuration
revision then. A rename or a budget edit does not change the fingerprint. An
edit that changes it but keeps the class is recorded and logged
(`mission.role_agent_edited`). An edit into another class pauses the mission
with `role_agent_changed`, and the mission view lists each change in
`agentChanges`. Resume accepts the edit: the role takes the new class as
expected, and a class other than `subscription` needs budget permission.
`POST …/missions/:id/agent-changes/undo` with a `roleKey` rolls a hired
agent back to the recorded revision and resumes once no other edit holds
the mission. A mission does not undo an edit to an agent it reused. The
board page offers Undo; the Orqestra pages offer only Resume.

**Changing a role (M6).** While a launched mission runs, is blocked or is
paused, the board can move a role the mission hired to another model of the
same harness, and pick the catalog skills the mission adds
(`GET …/roles/:roleKey/options`, `POST …/roles/:roleKey/change`). The model
list comes from a fresh capability snapshot. The change is refused while the
agent has a queued or running run, for an agent the mission reused, and when
the unfinished work, estimated on the new model, needs more than the
execution budget has left (`mission_budget_raise_needed`). A model billed per
use needs budget permission. The mission records the new class as accepted,
so the change does not pause it. Skills the mission added and the change
drops are removed (`mission_roles.skills`); skills the agent had of its own
stay.

**Part of a team (M6).** Approving a `hire_agents` approval may carry
`decisions: { [agentId]: "approved" | "declined" }`. Agents it declines are
rejected, and get no budget; the rest are activated, all in one
transaction. A decision per agent on any other approval is refused (422).
The board's approval page and the Orqestra team card give each agent a
tick. A role whose agent was declined fails with `role_hire_rejected`, even
though the approval says approved. When at least one hired role is left,
the mission revises its plan with a system change request that names the
declined roles, counted against the replan limit. A declined role is not
staffed for rule `F2`, and rule `F3` refuses a revision that keeps its key.
When every hired role was declined, or no replan is left, the mission stops
with `role_hire_rejected`, as in M4.

**Rework that reaches later work (M6).** A failed check's rework round
also sends back every non-verification node that used the covered work,
directly or through other nodes, once that node started. A done one
reopens at once with a comment that names the check and the covered work.
One not done yet is marked (`mission_nodes.rework_pending_round`) and
reopens when its task reaches `done`, before the mission can complete
(`mission.rework_reached_dependent`). The mission still stops with
`rework_used_downstream` when such a node is a publish node that is done:
the deliverable already left Orqestra.

**Moving a mission (M6).** `POST …/missions/:id/move` with a `projectId`
moves a blocked or paused mission, or one not launched yet while no step
runs, to another project of the company that is not archived and that the
person can open. Its root task and the root's child tasks (steps and
nodes) move, and each drops its old project workspace. The mission becomes
`attached` in the new project, and the source project is left as it is.
Spend is then counted on the mission's own task tree, with the baselines
shifted so what it spent so far is unchanged. A launched mission's unspent
execution budget is added to the new project's hard stop, as at launch, so
the move needs budget permission. The activity log records the move on the
mission (`mission.moved`) and on both projects (`mission.moved_out`,
`mission.moved_in`). The board page offers Move on a stopped mission.

**Continuing an imported mission (M6).** `POST …/missions/:id/continue`
carries on a mission that arrived in an import while it ran (cancelled,
`imported`) as a new round (`missions.round_kind = continue`). The round
takes the whole imported plan, restaffed from a fresh capability snapshot:
a role whose agent came with the import reuses it, any other role hires.
The Strategist is skipped: the plan is validated and estimated, and the
round waits for the board's approval, then launches with a new execution
budget. At launch, each node whose imported task is done takes that task
over and gets no new one. Once the round has its tasks, the imported
mission's open node tasks are cancelled, each with a comment that names its
new task. The imported mission stays cancelled. Asking again returns the
same round. The board page offers Continue on an imported mission.

## Change requests (M3)

`POST /companies/:id/missions/:id/changes` (`text`, `expectedPhaseVersion`) asks a
launched mission for changes while it is `executing`, `blocked` or `paused`. The
mission moves to `replanning`, and the Strategist runs a `replan` step. The work
keeps running meanwhile. Each request counts against `maxReplans` (default 3; 0
turns change requests off). Past it, the request is refused with
`409 mission_replan_limit`.

- **Frozen nodes.** A node whose task is `done` or was started is frozen. A
  revision keeps it unchanged: same key, kind, role, dependencies, checked nodes,
  title and description (validator rule `F1`). A role that is already staffed
  keeps its kind and staffing (`F2`). A revision may change or remove open nodes
  that did not start, add nodes and roles, and drop roles that own no work.
- **Approval.** A recorded revision goes through the same approval as a plan. A
  rejected revision is revised again in `replanning`. An approved revision moves
  the mission to `approved` with `revisionPending: true`. Approving spends
  nothing and changes no task.
- **Apply.** Launch applies the approved revision. `executionBudgetCents` is the
  new execution total, and the project hard stop becomes the spend before the
  first launch plus that total. Apply locks the tasks of changed and removed
  nodes. If one of them started after the revision was planned, nothing is
  applied: the launch returns `409 mission_revision_stale` and the mission goes
  back to `replanning` (one more revision). With no revisions left, it stops as
  `replan_limit`. Otherwise, in one pass:
  - removed nodes: open tasks are cancelled, and the node row is retired
    (`retired_at`), so the mission no longer follows it;
  - changed nodes: the task gets the new title, description, assignee and
    blockers;
  - new nodes: rows are added; their tasks are created like M2 tasks once every
    role is ready;
  - new roles: staffed through the M2 hire path (`staffing`). Kept tasks keep
    running. Roles the revision dropped keep their agents, idle.
- **Running plan.** `missions.applied_plan_revision_id` is the plan the mission
  runs; `plan_revision_id` is the newest approved or proposed revision.
- **Spend.** A launched mission is not held to the planning budget. The
  Strategist's revision runs work in the mission project, so they spend from the
  execution budget, under the project hard stop. Resume refuses to change the
  planning budget of a launched mission.

## Follow-up rounds (M3)

A completed mission stays `completed`. To build on its results, the board
creates a follow-up round: `POST /companies/:id/missions` with `parentMissionId`
instead of `project`. The parent must be `completed`, in the same company, with
no other follow-up still open (`409 mission_parent_not_completed`,
`mission_followup_open`).

- **Project.** The round uses the parent's goal and project, with project mode
  `continued` (or `attached` when the parent's project was attached). Launch
  accepts `continued`, because an earlier round created that project.
- **Budgets.** Create raises the project hard stop to the project's spend so far
  plus this round's planning budget, and records
  `planning_spend_baseline_cents`. The round's planning spend is project spend
  from that baseline up to its launch; its execution spend counts from its own
  launch, as in M2.
- **Strategist.** The step context gains `parent`: the parent's prompt, brief,
  final plan, report, the documents on its tasks, and the agents it staffed.
  Those agents are in the capability snapshot, so the plan can `reuse` them; a
  reused agent keeps its history.
- **Rounds.** `round` is 1 for a new mission and the parent's + 1 for a
  follow-up. The API returns `parentMissionId`, `round`, and `rounds`: every
  round of the request, oldest first.

## Board pages for M3

- **Missions page.** A launched mission that is executing, blocked or paused
  has "Ask for changes". While a revision waits for approval or to be applied,
  "What the revision changes" lists changed, new and removed steps, new roles
  and the extra estimate; Launch reads "Apply revision". Progress shows a step's
  rework round, and a request with follow-ups lists its rounds.
- **Orqestra.** "Ask for changes" on a running or stopped request sends a change
  request; on a completed request it starts a follow-up round
  (`parentMissionId`). The request page shows its rounds, "Being fixed after a
  check (round 1 of 2)", and "What changes" with the extra cost before the
  person applies the changes. Credits are per request, across all rounds.

## Orqestra pages (consumer UI)

Behind `enableOrqestraHome` (which also needs `enableMissions`), `/orqestra`
gives missions a plain-language front end for people who are not operators:
Home (request box, recent work, Discover), My Work, a request page, Discover,
Team and Settings. The rules for these pages are in `DESIGN.md` under
"Consumer surfaces".

The pages use only the existing APIs: `missions` (create, get, list, launch,
cancel, retry, resume, settings), the root task's interactions (questions and
plan approval are answered inline through `AttentionInteractionResolver`), its
`brief`, `plan` and `report` documents (read through the `mission-data` block),
`approvals` (hire OKs), `agents`, and `artifacts` filtered by the mission's own
project (files with Open and Download). Nothing here is new backend behavior:

- **Files (M4).** The request box takes up to 10 files. Sending creates the
  request with `attachmentsPending: true`, uploads each file to the root task
  (issue-level attachments, the normal upload limits and types), then sends
  `POST /companies/:id/missions/:id/inputs-ready`. No brief or revision step
  starts while the hold is on (`missions.inputs_held_until`), and the hold ends
  on its own after 30 minutes. When an upload fails, the request stays held;
  the person can try again, remove the file, or send without it. A change
  request may set `attachmentsPending` the same way.
- "Ask for changes" sends a change request while work runs or is stopped, and
  starts a follow-up round of the request once it is done (see "Board pages for
  M3"). Finished steps are never changed in place.
- Drafts live on the server (M4), private to the person who wrote them:
  `GET /companies/:id/mission-drafts`, and `PUT` or `DELETE
  /companies/:id/mission-drafts/:draftId` with an id the page makes. The
  composer saves 600 ms after the last keystroke; an emptied box deletes the
  draft, and sending the request with `draftId` deletes it with the create.
  At most 50 per person per company. Drafts kept in a browser before M4 move
  to the server the first time My Work opens.
- The list API (`GET /companies/:id/missions`) returns a page of requests,
  newest first, each with a `digest`: the open interaction, waiting hires,
  budget pause, stop and requirement codes, step and team counts, and spend
  (M4). The same server function builds the digest of the full request, so a
  card and its page cannot disagree. Query: `state` (`active`, `completed`,
  `stopped`), `q` (a title match), `cursor` (the previous page's
  `nextCursor`) and `limit` (default 50, at most 100). `counts` gives the
  requests in each state with the same `q`. My Work reads every active page and
  splits Needs you from In progress in the browser; finished and stopped
  requests load a page at a time. The status wording stays in `web/src/lib/status.ts`.
- Progress is shown as step counts and a sentence built from the current
  state; there are no percentages and no invented events.

## Strategist protocol

The Strategist works a step through its run-scoped agent token:

1. `GET /api/missions/:id/context`: the prompt, constraints, brief, earlier
   errors, and the capability snapshot. On a `replan` step (M3), `revision` adds
   the change request, the running plan, each node's status and whether it is
   frozen, the staffed roles, and execution spend so far. For a follow-up round,
   `parent` adds the earlier round's results. `attachments` (M4) lists the
   files on the root task, each with a `contentPath` the run token can read.
2. `POST /api/missions/:id/brief-proposals` or `/plan-proposals`, sending
   `X-Paperclip-Run-Id`.

A `replan` step submits the whole revised plan to `/plan-proposals`, not a
diff. The step task's text names the schemas and the revision rules (keep frozen
nodes and staffed roles).

**Skills (M5).** The protocol lives in the bundled catalog skill
`mission-planning` (`packages/skills-catalog/catalog/bundled/paperclip-operations/`):
the context, each step's rules, submitting, fixing a `422`, follow-up rounds and
files. The Strategist's `AGENTS.md` keeps its role, a pointer to the skill and
its boundaries. While a mission waits on the Strategist and it meets every
requirement, reconcile installs the skill into the company and adds it to the
Strategist's desired skills (a no-op once there). A plan role may name up to five
catalog skill ids in `skills`, chosen from the capability snapshot's
`catalogSkills`; rule `W8` refuses an unknown or repeated id. The hire installs
each and adds it to the new agent's desired skills, as a skill edit does. A
reused agent's skills are not changed.

A proposal is accepted only from the Strategist, during a live run on the current
step task. It is validated against the schemas and the mission rules. A rejected
proposal returns `422` with its `issues`. If the same run sends the same accepted
proposal again, it gets the first answer back.

## Not built yet

M6 does not cover:

- Publishing without a person's confirmation.
- Moving a mission while its work runs, or to another company.
- A mission changing an agent it reused; it changes only agents it hired.
- Moving a role to another harness; a change stays on the agent's adapter.
- Re-estimating the unfinished work when an agent edit is accepted.
- Move and Continue in the Orqestra pages; the board page offers both.

M5 does not cover:

- Publishing without a person's confirmation.
- Exporting approvals, interactions, proposals or budget policies.

M4 does not cover:

- Moving a running mission to another project (M6 moves a stopped one).
- Editing or replacing a file after planning started (add one with a change
  request). Neither UI sends files with a change request yet, and the admin
  Missions page has no file control.
- Drafts shared between people.

M3 does not cover:

- Rework of a published deliverable; the mission stops for a person
  (`rework_used_downstream`). M6 sends back other later work.
- Stopping running work during a re-plan, or dropping a change request to go
  back to the old plan; Retry revises again and Cancel ends the mission.
- Changing a hired agent's adapter (M6 changes its model and skills).

Still not built:

- Generic plan decomposition. `POST /issues/:id/accepted-plan-decompositions`
  refuses a mission root task with `409 mission_plan_decomposition_managed`; the
  mission creates its own tasks.
