# Missions (M1: planning only)

A mission turns one prompt into a plan the board approves:

prompt → brief → capability snapshot → workforce proposal → validated task graph → cost estimate → approval.

M1 stops at an approved plan. Nothing is hired and no planned work starts.
Missions are an experimental feature behind `enableMissions` (Instance settings
→ Experimental). The code and its tests are the source of truth; see
`doc/plans/2026-12-07-orqestra-missions-m1.md` for the decisions behind it.

## Where it lives

| Piece | Location |
| --- | --- |
| Module (domain, application, adapters) | `server/src/modules/missions/` |
| HTTP routes | `server/src/routes/missions.ts` |
| Tables | `missions`, `mission_proposals`, `company_mission_settings` (`packages/db/src/schema/`) |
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
- **Activity and live updates.** Mutations log activity with entity type `mission`.
  The UI invalidates mission queries on those events.
- **Delivery work.** The reconciler runs on the `missions` delivery queue, woken by
  hints, by each mission's `next_check_at` deadline, and by company recovery sweeps.

## Lifecycle

`initializing → awaiting_strategist → understanding → (clarifying) → planning →
awaiting_approval → approved`, with `blocked`, `paused`, `cancelled` and `failed`
as stops. `decideMission` in `domain/state-machine.ts` holds every transition.
`application/reconcile.ts` applies a decision under a row lock with a
compare-and-set on `phase_version`. A pass that would change nothing writes nothing.

The Strategist runs a step only when every guard holds:

- it is provisioned, approved and ready (a newly hired agent waits as
  `strategist_preparing` while the lifecycle driver prepares it);
- it has a monthly budget with a hard stop;
- it has run limits (timeout, turn cap, daily cost, concurrency);
- its spending class can be bounded. `unpriced` models are refused.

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

## Not in M1

- Hiring the proposed workforce.
- Decomposing the approved plan into work. `POST /issues/:id/accepted-plan-decompositions`
  refuses a mission root task with `409 mission_plan_decomposition_managed`.
- Exporting missions. Company export skips mission root and step tasks with a warning.
- Checking billing after a run, model choice through AI connection bindings, and a
  mission-planning skill in the skills catalog.
