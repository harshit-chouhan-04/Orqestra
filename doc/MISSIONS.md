# Missions

A mission turns one prompt into a plan the board approves (M1), and then runs it (M2):

prompt → brief → capability snapshot → workforce proposal → validated task graph → cost estimate → approval
→ launch → staffing → tasks → execution → report.

Approving a plan spends nothing. Work starts only when the board launches the
mission with an execution budget. Missions are an experimental feature behind
`enableMissions` (Instance settings → Experimental). The code and its tests are
the source of truth; see `doc/plans/2026-12-07-orqestra-missions-m1.md` and
`doc/plans/2026-12-08-orqestra-missions-m2.md` for the decisions behind it.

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
  checked before each step but not enforced mid-run (a soft cap).
- **Hiring.** A launched mission hires each `hire` role through the normal
  lifecycle (`requestHire`) and, when the organization requires it, one
  `hire_agent` approval per agent in the Approvals inbox.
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
the mission's execution cap, and for missions attached to an existing project,
whose budget belongs to its owner. Launch records one `mission_roles` row per role
and one `mission_nodes` row per node (in dependency order). It raises the
project's lifetime hard stop to planning spend plus the execution budget, with
the `executionRunReservationCents` reservation.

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

**Progress.** The reconciler reads the node tasks:
- every task `done` → `completed`: a `report` document on the root task, and the
  root task `done`;
- the project paused by its hard stop → `paused` (`execution_budget_reached`). The
  board raises the budget from the project's budget incident, and the mission
  continues on its own. The mission's Resume refuses this stop;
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

Retry restarts from the stop's phase. In staffing, it hires or checks the failed
roles again. **Cancel** cancels the open tasks and withdraws open hire approvals.
Hired agents stay and are idle; they run only when work wakes them.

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

- A request cannot take attachments yet; the request box has no file control.
- "Ask for changes" starts a new request with a constraint that names the
  earlier one. Finished work is never reworked in place.
- Drafts live in the browser (`localStorage`), and the UI says so.
- The list API carries only the phase, so My Work reads each unfinished
  request (at most 30) for its status, progress and cost.
- Progress is shown as step counts and a sentence built from the current
  state; there are no percentages and no invented events.

## Strategist protocol

The Strategist works a step through its run-scoped agent token:

1. `GET /api/missions/:id/context`: the prompt, constraints, brief, earlier
   errors, and the capability snapshot.
2. `POST /api/missions/:id/brief-proposals` or `/plan-proposals`, sending
   `X-Paperclip-Run-Id`.

A proposal is accepted only from the Strategist, during a live run on the current
step task. It is validated against the schemas and the mission rules. A rejected
proposal returns `422` with its `issues`. If the same run sends the same accepted
proposal again, it gets the first answer back.

## Not in M2

- Generic plan decomposition. `POST /issues/:id/accepted-plan-decompositions`
  refuses a mission root task with `409 mission_plan_decomposition_managed`; the
  mission creates its own tasks.
- Exporting missions. Company export skips mission root, step and node tasks with a warning.
- Launching a mission attached to an existing project.
- Re-planning after launch, automatic rework, changing roles during execution, a
  batch hire approval, skills for hired agents, and publishing deliverables
  outside Paperclip.
- Checking billing after a run, model choice through AI connection bindings, and a
  mission-planning skill in the skills catalog.
