# Orqestra Missions M1: planning only

Status: in implementation on `orqestra/missions-m1`.

M1 turns one prompt into a reviewed, approved plan:
prompt → brief → capability discovery → workforce proposal → validated task
graph → cost estimate → approval. **M1 hires no agent and executes no task.**
It is behind the experimental flag `enableMissions` (off by default).

## Locked decisions

1. Mission logic lives in `server/src/modules/missions` (`domain` → `application` → `adapters`).
   It reuses issues, issue documents, thread interactions, budget policies,
   heartbeat runs, built-in agents and the activity log. It adds two tables
   (`missions`, `mission_proposals`) and one settings table
   (`company_mission_settings`).
2. The planner is a built-in agent, `strategist`. It is hidden unless missions
   are enabled or one already exists, and it is provisioned only in request
   context (with the requesting actor's permissions).
3. The Strategist runs on the legacy runner. A Strategist on `paperclip_runner`
   is refused with `strategist_runtime_unsupported`.
4. Every LLM output is a proposal the server validates (brief rules B0–B6,
   workforce rules W0–W6, graph rules G1–G15) before it is stored. Documents
   are rendered by the server with a canonical JSON block and a sha256.
5. The mission root issue is `scope: "agent"`, `originKind: "mission_root"`, and
   is hidden from the creator's task lists too. Manual decomposition of a
   mission root is refused (`409 mission_plan_decomposition_managed`).
6. Company export skips mission issues with a warning.
7. Missions are independent of `enableBuiltInAgents` for their own routes.
8. Live updates reuse `activity.logged` with `entityType: "mission"`. No new
   live or plugin event type is added, because each new type needs its own
   websocket redaction in `live-events-ws.ts`.

## Spending classes

The Strategist's spend must be boundable before a step starts. The class is
predicted from the agent's adapter configuration with the same rules each
adapter applies when it bills a run (`domain/spending-class.ts`).

| Class | When | Allowed for the Strategist |
| --- | --- | --- |
| `live_priced` | `claude_local` with `ANTHROPIC_API_KEY` and a model on a rate card | Yes |
| `end_priced` | `codex_local` with `OPENAI_API_KEY`, direct OpenAI biller, rate-carded model; `claude_local` on Bedrock | Yes |
| `subscription` | any local login | Yes |
| `unpriced` | Gemini or OpenCode API keys, OpenRouter, a proxy or unknown base URL, an unknown model | No |

After each step run, the server compares the run's cost events with the
prediction and stops the mission if they disagree (`observedBillingContradicts`).

## Phase 0 results

| Spike | Question | Result |
| --- | --- | --- |
| S1 | Latency from a usage checkpoint to cancelling a run at the hard stop | Open. Covered by reasoning (checkpoint → `queueBudgetEvaluation` → enforcement worker, 1 s coalesce); an integration test is still to be written. `end_priced` runs are bounded only by `timeoutSec` within a run. |
| S2 | Can a per-run timeout bound a Strategist run? | Yes on the legacy runner: the four local adapters honor `timeoutSec` (default 0 = unlimited). The native runner honors `invocationLimits.timeoutSeconds` only for `aws_agentcore`. Decision: legacy runner (decision 3). |
| S3 | Does the spending-class predictor agree with each adapter's billing resolver? | Yes. `missions-domain.test.ts` runs the predictor against the exported `resolveClaudeBillingType`, `resolveCodexBillingType`, `resolveGeminiBillingType` and `inferOpenAiCompatibleBiller` over a table of env shapes. |
| S4 | Can a lifetime project hard stop with a per-run reservation be created inside the creation transaction? | Yes: `budgetServiceInTransaction(tx, publications).upsertPolicy` then `publishAccountingActivities` after commit. Admission refuses a run when reservations would exceed the cap. |
| S5 | Does a server-authored plan confirmation work end to end? | Yes: a `{ systemId }` `request_confirmation` on the root issue is idempotent, a person's accept wakes the company recovery queues, and `decomposeAcceptedPlan` recognizes it. |

## Guards on the Strategist

A mission step starts only when all of these hold (`domain/strategist-guards.ts`):
an active monthly `billed_cents` hard-stop policy that blocks unpriced usage,
`timeoutSec`, `maxTurnsPerRun` (Claude), `heartbeat.maxDailyCostCents` and
`heartbeat.maxConcurrentRuns` within the mission settings, and an allowed
spending class. Missing limits are added by a read-modify-write of the agent
configuration with `expectedConfigurationRevision`, keeping every other key.

The mission's project carries a lifetime hard stop at the planning budget with
a per-run reservation, so a step run cannot start once spent plus reserved
would exceed the planning budget.

## Lifecycle

`decideMission(facts, now)` (`domain/state-machine.ts`) is the only transition
function. It returns one phase change, keyed effects (`start_step`,
`close_step`, `open_clarification`, `open_approval`, `withdraw_interactions`)
and the next deadline. The reconciler applies them in one transaction guarded
by `phase_version`. Retries back off 1, 5 and 15 minutes (3 attempts); three
rejected proposals, two clarification rounds, three plan rejections or a second
over-cap estimate block the mission for a person.

## Not in M1

Hiring, task creation from the plan, execution, re-planning after approval,
and the skills-catalog `mission-planning` skill (the step protocol is carried
in the Strategist's instructions and the step issue instead).
