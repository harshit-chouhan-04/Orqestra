# Orqestra SaaS: automation drafts (slice 4 of the SaaS plan)

Status: **approved 2026-12-11**, all decisions below. No code yet.

Builds on [chat with the Designer](2026-12-11-orqestra-saas-chat.md) (slice 3)
and [credits](2026-12-09-orqestra-saas-step2-credits.md). It is slice 4,
"Automation drafts", of the [SaaS plan](2026-12-08-orqestra-saas.md). Payments
(slice 6) is merged and is not needed here.

## Goal

A person tells the Designer what they want done again and again ("every
weekday at 9, summarise the top AI news into five bullets"). The Designer asks
what it needs, then shows an **automation draft** in the chat: its name, when
it runs, the steps, the apps it needs and about how many credits one run uses.
The person can **try it once**, then **approve** it. It then runs on its
schedule, or when they press **Run now**. Each run's result comes back into the
same conversation, and an **Automations** page lists them all.

Out of scope: connecting apps (slice 5), webhook triggers, email notices
(slice 7), editing an automation other than through the chat, and missions
started from the chat.

## What exists

| Building block | Today |
| --- | --- |
| Routines | `routines`, `routine_triggers`, `routine_runs` (`packages/db/src/schema/routines.ts`). `routineService` creates routines and triggers, runs one now (`runRoutine`) and pauses through `status: "paused"`. A schedule trigger has a cron expression and a time zone; `tickScheduledTriggers` fires it. |
| A routine run | `dispatchRoutineRun` inserts a run, creates a task assigned to the routine's agent (`originKind: "routine_execution"`) and wakes the agent. `syncRoutineRunStatusForIssue` marks the run `completed` when the task is done, `failed` when it is blocked or cancelled. The result is the task's comments and documents; the run row stores no text. |
| Draft → routine | `createAutomation` in `routine-suggestions.ts` creates a routine and its trigger with an origin, and archives the routine if the trigger fails. The admin app's Responsibilities use it behind a `propose_automation` card. |
| Credits for runs | At queue claim, a run of an agent on Orqestra's key is cancelled with `CREDITS_EXHAUSTED` when `creditsAdmissionBlock` refuses it. Usage is charged from cost events; a run on the workspace's own key pays `ownKeyFee.runCredits`. Nothing pauses routines when credits run out. |
| Estimates | The mission estimator prices graph nodes by effort (`nodeTokenProfile`) and model price (`priceSyntheticUsage`). |
| Chat | `designer_conversations` and `designer_messages`; replies stream from `streamText` with no tools. Messages are `user` or `assistant`, `complete`/`streaming`/`failed`/`stopped`. |
| Agents | A personal workspace has no agents. `builtInAgentService` can provision built-in agents on Orqestra's key (`opencode_local`, `platformInference: true`). |
| Apps | Apps are catalog slugs (`CONNECTABLE_APP_SLUGS`). Connecting them from the consumer app does not exist yet. |

## Decisions

Chosen in conversation, 2026-12-11:

1. **The Designer decides when to draft.** It gets one tool,
   `propose_automation`, while it streams. When it has what it needs, it calls
   the tool. The server checks the draft and shows it as a card under that
   reply. No extra button and no extra charge: the tool call is part of the
   reply's usage.
2. **One runner agent per workspace.** A built-in "Automations" agent on
   Orqestra's key, created the first time someone in the workspace tries or
   approves a draft. Every automation's runs are its tasks; each task carries
   the automation's instructions.
3. **Triggers: a schedule and Run now.** Webhooks come later.
4. **Apps are listed, and approval waits for them.** A draft names the apps
   each step needs. While one isn't connected, Try once and Approve are off,
   with a note that connecting apps comes next. Automations that need no apps
   work now.

Approved with the plan, 2026-12-11:

5. **A draft is a message.** `designer_messages` gains a `kind`: `text` (all
   messages today), `draft` and `run_result`. A draft message holds its checked
   spec in a `payload` column. A newer draft in the same conversation replaces
   the older one: only the newest draft can be tried or approved. "Change" is
   just replying in the chat; the Designer then proposes a new draft.
6. **Trying once creates the routine, paused.** Try once creates the
   automation as a paused routine with its schedule, and runs it once with
   `runRoutine`. Approve sets the same routine to active. If the person never
   approves, the paused routine stays out of the list's active section and can
   be deleted. So a draft becomes at most one routine. (`runRoutine` refuses
   only archived routines, so a paused one can be run once.)
7. **Results come back as messages.** When a run of a chat-made automation
   finishes, the server adds a `run_result` message to the conversation that
   made it: the automation's name, success or failure, and the result, which
   is the last comment the runner agent wrote on the run's task (at most 8,000
   characters). These messages cost nothing and are not sent to the model as
   history unless they are among the last few messages.
8. **Out of credits pauses scheduled automations.** This is SaaS decision 8.
   When a run of a chat-made automation is cancelled with `CREDITS_EXHAUSTED`,
   the server pauses that routine and adds a `run_result` message saying it
   paused for credits. The person resumes it from the Automations page, which
   is refused while the workspace still can't start work. Work that was
   already running finishes. The email notice is slice 7.
9. **The automation is the person's.** It belongs to the person who approved
   it (`responsibleUserId`), lives in their workspace, and is listed for every
   member of a team workspace. Only its owner, or a team owner or admin, can
   pause, resume, run or delete it.

## Design

### The draft spec (shared)

`automationDraftSchema` in `packages/shared/src/designer-automation.ts`:

- `name` (1–80 characters) and `summary` (one or two sentences).
- `trigger`: `{ kind: "schedule", cron, timezone, label }`, where `label` is
  the plain version ("Every weekday at 9:00"), or `{ kind: "manual" }`.
- `steps`: 1–8 of `{ title, instructions, effort: "small" | "medium" |
  "large", apps: string[] }`.
- `instructions`: the full brief the runner agent gets on each run.

The validator also checks: the cron expression parses and fires at most once
an hour (a guard against runaway schedules; configurable), the time zone is a
real IANA zone (default: the browser's zone, sent with each message), and each
app is a known catalog slug. A draft that fails the check is not stored. The
tool returns the errors to the model in the same turn, so it can fix the draft
and call the tool again (at most two tries per reply).

### Estimate per run

Each step is priced like a mission node of the same effort, with the runner
agent's model: `nodeTokenProfile(effort)` × `priceSyntheticUsage`, summed, then
turned into credits with the workspace's markup. The card shows a range
("about 4–9 credits a run") and, for a schedule, a month at that pace. On the
workspace's own key it shows the run fee instead. The estimate is shown, not
reserved: the run is checked when it is queued, as every run is.

### Storage (one migration, online compatible)

- `designer_messages`: add `kind` (text, default `text`, check
  `text | draft | run_result`) and `payload` (jsonb, null). The role check gains
  nothing: drafts and results are `assistant` messages.
- `designer_automations`: `id`, `company_id`, `conversation_id` (set null on
  delete), `draft_message_id`, `routine_id` (unique), `owner_user_id`,
  `paused_reason` (null or `credits_exhausted`), `created_at`. This is how a
  finished run finds its conversation, and how the Automations page lists
  chat-made automations without changing the routines tables.
- The routine records `originKind: "designer_draft"` and `originId` = the draft
  message id.

### The runner agent

A new built-in definition, "Automations", with a short system prompt: do the
task's instructions, use only the apps it has been given, and end with one
comment that is the result for the person. `ensureRunnerAgent(companyId)`
provisions it on Orqestra's key the first time, with the first allowed platform
model, as other built-in agents are on consumer workspaces. On a workspace with
its own OpenRouter key, the run uses that key and pays the run fee, as today.
If credits are off and the workspace has no key, Try once and Approve are
refused with `automations_unavailable`.

### Turn changes in the chat

- The system prompt gains a section on automations: when work repeats, ask
  what it needs (what, when, which apps, what a good result looks like), then
  call `propose_automation`. For one-off work, it still suggests a request on
  Home.
- `streamText` gets the tool, with `maxSteps: 3`, so the model can call it and
  then finish its sentence. The stream sends a new event, `draft`, carrying the
  stored draft message, after the tool call is stored.
- Usage of all steps is charged once, as today.

### API

All are company-scoped, need a signed-in person, and log activity.

- `POST /companies/:id/chat/conversations/:cid/drafts/:mid/try`: creates the
  paused routine (if not yet) and runs it once. Returns the automation.
- `POST /companies/:id/chat/conversations/:cid/drafts/:mid/approve`: creates
  or activates the routine. Returns the automation.
- `GET /companies/:id/automations`: chat-made automations, each with its
  schedule, status, next run, last run outcome and the estimate.
- `GET /companies/:id/automations/:aid` with its last 20 runs.
- `POST /companies/:id/automations/:aid/run`, `/pause`, `/resume`; `DELETE`
  archives the routine.

Activity actions: `automation.tried`, `automation.approved`, `automation.paused`,
`automation.resumed`, `automation.run`, `automation.deleted`.

### Hooking into routine runs

Routines stay unaware of the chat. The routines module gets a small, generic
hook: `onRoutineRunSettled(listener)`, called after `syncRoutineRunStatusForIssue`
moves a run to `completed` or `failed`, with the routine's origin. The chat
module registers one listener that acts only on `originKind: "designer_draft"`.
Credits-cancelled runs reach the listener the same way: the queue's cancel
already blocks the task, and the run becomes `failed`; the listener reads the
run's error code to tell a credits stop from a failure.

This is a change outside the chat module, explained here as
`rules/module-boundaries.mdc` asks: the routines module owns when a run ends,
and other modules need to know.

### Web app

- **Draft card** in the thread, under the Designer's reply: name, the schedule
  in words, the steps, the apps (each marked connected or not), the estimate,
  and **Try once** and **Approve**. An older draft shows "Replaced by a newer
  draft". An approved one shows "Approved · Open in Automations".
- **Run result** messages: a compact card with the automation's name, when it
  ran, done or failed, and the result text.
- **Automations** nav item after Chat: a list (name, schedule, next run, last
  result), and a detail view with Run now, Pause/Resume, Delete and the run
  history. A paused-for-credits automation says so, with the out-of-credits
  notice.

### Admin app

The Automations agent shows in the admin app's agent list, as built-in agents
do. A setting `automations` (enabled, runner model, minimum minutes between
scheduled runs, default 60) joins Instance → General.

## Slices

1. **Drafts in the chat (server):** schema, validator, estimate, the tool,
   `kind`/`payload` and the `draft` stream event; tests with a fake model that
   calls the tool.
2. **Running them (server):** the runner agent, try/approve, the
   `designer_automations` table, automation routes, the run-settled hook,
   result messages and pausing for credits; tests.
3. **Web app:** the draft card, result messages and the Automations pages;
   tests.
4. **Admin and docs:** the settings form, `doc/CREDITS.md`, a browser check on
   the dev instance (with a test key you add).

## Risks

- **A model writes a bad schedule.** The validator rejects unparseable crons
  and anything more often than the configured minimum; the card shows the
  schedule in words before anyone approves.
- **Costs per run vary.** The estimate is a range from effort, not a promise.
  Every run is still checked for credits when it is queued, and usage is
  charged as it happens.
- **Paused routine left over from Try once.** It never runs on its own; the
  Automations page lists it as "Not approved" with Delete.
- **The run-settled hook is new shared code** in the routines module. It is
  small and has its own tests.
