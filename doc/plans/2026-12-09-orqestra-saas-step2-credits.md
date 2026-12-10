# Orqestra SaaS, step 2: credits ledger and metering

Status: **approved 2026-12-09**. All decisions below are approved.
Parent plan: `doc/plans/2026-12-08-orqestra-saas.md` (approved). Step 1:
`doc/plans/2026-12-08-orqestra-saas-step1-accounts.md` (shipped in PR #6).

## Goal

When step 2 ships:

- Every workspace has a **credit balance**. A new personal workspace starts with a free grant.
- Model calls in a workspace run on **Orqestra's OpenRouter key** by default. The key stays on
  the server. Usage is charged in credits: list cost × markup.
- A workspace may add **its own OpenRouter key**. Then OpenRouter bills the person, and we
  charge only a flat **platform fee** in credits.
- **Before** work starts, the server checks the balance and refuses when it is too low. Work
  that is already running finishes. Nothing stops halfway.
- The consumer app shows the balance at all times, the credits each request spent, and a
  history of grants and charges. When credits run out it says so in plain words.
- Instance admins can see any workspace's balance and grant or remove credits, with a note.

Out of scope: payments, plans and top-ups (step 6), chat (step 3), automations (step 4),
low-balance emails (step 7). The ledger is built so that step 6 only adds new entry kinds.

Credits are **off unless configured**. A Paperclip instance without the credits setting
behaves exactly as today.

## What exists today (facts from the code)

- **Metering is complete and company-scoped.**
  - **One writer for spend:** `createCostEventInTransaction` (`server/src/services/costs.ts:65-140`)
    is the single writer of `cost_events`.
  - **Idempotency:** each row is unique on `(company_id, idempotency_key)`, and a replay
    with a different receipt hash is a 409.
  - **One row per run.** Each run writes one row (`heartbeat:<runId>:final`), or one row per
    model when there is per-model usage (`run-cost-accounting.ts:392, 410-427`).
  - **Other writers:** fast responses, decision models, summaries, browser-use and the image
    tool also write through the same function.
  - **Corrections** go to `cost_adjustments`.
- **Prices.** OpenRouter list prices (PR #4) give exact nanodollar costs for complete metered
  receipts with `biller=openrouter` (`openrouter-pricing.ts:29-84`). A model that cannot be
  priced is `unpriced`.
- **Holds and admission.**
  - `reserveRunBudget` (`budget-reservations.ts:103-184`) locks the company and agent and
    calls `evaluateAdmission`. It then inserts a `budget_reservations` hold.
  - `accountRunCost` settles or releases the hold in the same transaction that writes the
    cost row.
  - Admission is checked at queue claim (`heartbeat/queue.ts:1188, 3433`), before dispatch
    (`heartbeat.ts:3231`) and again at dispatch (`run-dispatch/adapters/postgres.ts:1531, 1615`).
  - Spend is one SQL statement: ledger, plus held holds at `greatest(hold, live cost)`
    (`budget-exposure.ts:75-200`).
- **A key that stays on the server already exists**, for the Cloud trial.
  - `prepareCloudTrialRuntime` (`cloud-trial-proxy.ts:174-267`) gives a run an empty
    `OPENROUTER_API_KEY`, a proxy URL (`/api/internal/cloud-inference/v1`) and an HMAC-signed
    token for each agent.
  - The real key never leaves the server.
  - Only the paperclip-runner OpenCode driver reads the proxy settings
    (`packages/paperclip-runner/src/drivers/opencode/provider-proxy.ts:103`). The
    `opencode_local` adapter does not.
- **Own keys.** AI connections (`ai-connection-runtime.ts`) put the workspace's key from
  `company_secrets` into the run's environment. That is fine for the person's own key.
- **Gaps:**
  - There is no credit balance or credit ledger.
  - `cost_events` does not record who paid: our key, the workspace's key or a subscription.
  - A proxied run records `billingType: unknown`, so the price list skips it
    (`adapter-utils/src/api-billing-type.ts:16-20`).
  - A new personal workspace gets no agents, and the Strategist defaults to `claude_local`
    (a subscription runtime), which is not priced.
- **Chat turns can make two charges:** a fast response and the agent's run. Both write
  `cost_events`.

## Design

### 1. The ledger

New table `credit_ledger_entries`. It is append-only: the service never updates or deletes,
and a database trigger rejects `UPDATE` and `DELETE`.

| Column | Meaning |
| --- | --- |
| `id`, `company_id`, `created_at` | |
| `kind` | `grant`, `usage`, `fee`, `adjustment`; step 6 adds `purchase`, `plan_refill`, `refund` |
| `amount_micro` | signed `bigint`, in millionths of a credit; positive adds, negative spends |
| `idempotency_key` | unique per company, e.g. `signup-grant`, `usage:<costEventId>`, `fee:run:<runId>` |
| `cost_event_id` | for `usage`: the cost row it charges (unique) |
| `heartbeat_run_id`, `issue_id` | what the credits were spent on, for the request page |
| `rate` | `jsonb`: markup and credit value used, so a later config change never rewrites history |
| `created_by_user_id`, `note` | for grants and adjustments by an admin |

- **Balance = the sum of the ledger** for the company, computed in one indexed query. There
  is no cached balance column to drift. A snapshot can be added later if the sum gets slow.
- **Exact amounts.** Costs are exact nanodollars today. Credits are `bigint` micro-credits. We
  round each charge **up** to a whole micro-credit, never down.
- **The balance can go below zero.** Work that was admitted finishes even if it costs more
  than its hold. The next piece of work is then refused.

### 2. Charging usage

- **Hook:** `createCostEventInTransaction` gets one more step. When credits are on and the
  cost was paid with **our** key, it writes a `usage` entry in the same transaction. The
  amount is `-(cost × markup ÷ credit value)`. Its key is `usage:<costEventId>`, so a replay
  never charges twice.
- **Who paid:** a new column `cost_events.paid_by` (`platform`, `workspace`, `subscription`,
  `unknown`).
  - The run's execution configuration sets it in `contextSnapshot`: platform proxy, an own
    AI connection, or a subscription.
  - The run cost accounting copies it to the row.
  - Service usage (fast responses, decisions, summaries) is `platform` when it runs on our
    key. Until slice 3 routes service calls through our key, those rows are `unknown` (or
    `subscription`), so nothing is charged for them yet.
  - The server decides `paid_by`; a reported receipt cannot set it. Order: the writer's own
    knowledge, then the run's `contextSnapshot.paidBy`, then a subscription billing type, then
    the run's AI connection (`subscription` or `workspace`), else `unknown`.
  - A zero-cost platform row still gets a `usage` entry, so a later correction knows its rate.
    The history hides zero charges.
- **Corrections:** a row in `cost_adjustments` writes a matching `adjustment` entry with
  key `correction:<adjustmentId>`. It moves the row's charge to the corrected amount at the
  rate of the original `usage` entry. A row that was never charged stays uncharged.
- **What gets charged:** all model usage in the workspace that our key paid for, including
  fast responses and summaries. The person sees each charge, so nothing is hidden. This
  resolves the "two charges per chat turn" question: both are real usage.

### 3. Orqestra's key, on the server only

- **Generalize the Cloud-trial proxy** into a **platform inference proxy**. This becomes the
  standard way to run on our key, not only for the Cloud trial.
  - **The key:** it comes from configuration, `PAPERCLIP_PLATFORM_OPENROUTER_API_KEY` (env)
    or a secret file, and is never stored in instance settings. Any org member can read
    `GET /instance/settings/general`, so a key stored there would leak.
  - **What the run gets:** an empty key, the proxy URL and an HMAC-signed token. The token
    names the company, agent and run, and expires with the run.
  - **The proxy forwards to OpenRouter** with our key. It allows only the configured models,
    and it asks OpenRouter for usage on each response.
- **The proxy is the meter for platform runs.** It sees every call and records its usage as a
  receipt on the run (a new receipt source, `platform-proxy`). For these runs the run's cost
  comes only from the proxy, not from the agent process. An agent process could misreport its
  own usage, but it cannot bypass the proxy. This also fixes the `billingType: unknown` gap.
- **Price:** the OpenRouter list price (PR #4) at the time of the call. When OpenRouter
  reports the call's cost in the response and our price list has no entry, we use the
  reported cost.
- **A model we cannot price is refused** at admission for platform runs. We never run
  unpriced on our key.
- **Safety ceiling per run** (configuration, default 2,000 credits). The proxy refuses calls
  beyond it, and the run ends with "This request reached the most one run may spend." This
  guards against a runaway loop. It is a ceiling well above normal work, not a budget.

### 4. The workspace's own key

- The person adds an OpenRouter key in the consumer app's Settings. It is stored as a
  company secret and becomes a **shared AI connection** for the workspace, using the existing
  connection model. From then on the workspace's agents bind to it.
- Usage is still recorded in `cost_events`, with `paid_by=workspace`, so the person sees
  what OpenRouter will bill. It writes **no** `usage` entry.
- **Platform fee:** a `fee` entry for each run on the workspace's key, written in
  `accountRunCost` with the key `fee:run:<runId>`. The amount comes from configuration,
  `ownKeyFee.runCredits` (default 2). Step 3 adds `ownKeyFee.chatReplyCredits` (default 1).
- **A failing own key stops the work** with "Your OpenRouter key was refused: <reason>". We
  never fall back to our key without telling the person.
- Removing the key switches the workspace back to our key.

### 5. The check before work starts

- **Where:** `evaluateAdmission` gets a **credits block** next to the budget blocks. Then
  every path that already checks admission also checks credits:
  - queue claim;
  - dispatch;
  - fast responses;
  - decisions;
  - browser-use;
  - routines, when their runs are queued.
- **The rule:** available credits = balance − held reservations (converted to credits at
  today's rate). Work is admitted when available ≥ the reservation.
  - The reservation is the existing hold amount, or `credits.minimumToStartCredits` when
    there is no hold (default 5).
  - This uses the same locks (`lockBudgetAdmissionControls`) and the same transaction, so
    two runs cannot both take the last credits.
- **Exemption:** runs on the workspace's own key need only the fee, not a usage reservation.
- **Refused work:** the run is cancelled before it starts, with stop reason
  `credits_exhausted`. It is not kept in the queue. It does not pause the company or cancel
  running work. A grant brings the workspace back at once, with no un-pause step.
- **Missions:** a mission whose run is refused moves to a new paused state,
  `paused/credits_exhausted`. Reconcile resumes it on its own once the balance covers the
  next run. This uses the same reconcile path as `execution_budget_reached`.

### 6. Configuration

New instance setting `credits` (general settings, using the recipe from step 1's `signup`
setting). It holds no secret, only numbers. The deployment supplies the values; none are
hard-coded.

```jsonc
{
  "credits": {
    "enabled": false,
    "creditValueUsdCents": 1,      // 1 credit = $0.01 of marked-up cost
    "markup": 2,                   // list cost × 2
    "signupGrantCredits": 100,
    "minimumToStartCredits": 5,
    "runCeilingCredits": 2000,
    "ownKeyFee": { "runCredits": 2, "chatReplyCredits": 1 },
    "platformModels": ["openrouter/…"]   // models allowed on our key
  }
}
```

- **Only instance admins can change it.** It is shown in the admin app's Instance settings.
- **Personal workspaces:** agents in a new personal workspace run on the platform proxy, with
  a platform model, when credits are enabled. This covers the Strategist and the built-ins
  missions use.

### 7. The starting grant

`personalWorkspaceService.ensure` writes a `grant` entry with the key `signup-grant` in the
same transaction that ensures the workspace. A replay never grants twice. Like membership it
is re-applied on every visit, so an existing personal workspace gets the grant once on its
next visit after credits are turned on. Other companies get nothing on their own; an admin
grants by hand.

### 8. API

| Route | Who | What |
| --- | --- | --- |
| `GET /companies/:id/credits` | members | balance, available, rate, whether credits are on, own key yes/no |
| `GET /companies/:id/credits/ledger?cursor=` | members | entries, newest first, with the request each one belongs to |
| `POST /companies/:id/credits/adjustments` | instance admins | `{ amountCredits, note }`; logged to activity |
| `PUT /companies/:id/model-key` / `DELETE` | board members | set or remove the workspace's own OpenRouter key (stored as a secret, never returned) |

Every route is company-scoped, checks access and logs mutations, and is added to the
OpenAPI spec (the coverage test from PR #6 enforces this).

### 9. Consumer app (`web/`)

- **Top bar:** the balance ("1,240 credits"). It turns to a warning below 10% of the
  starting grant, or below 20 credits.
- **Settings → Credits:**
  - the balance;
  - "1 credit = $0.01" (not "of model cost": the markup applies first);
  - the history (granted, spent on "Request title", fee, adjustment).
- **Settings → Model key:**
  - add or remove your own OpenRouter key;
  - the copy explains the fee: "You pay OpenRouter directly. Orqestra charges 2 credits for
    each run."
- **Request page:** show "Used 37 credits" next to the step counts. The spending limit is
  shown in credits too: the existing mission limits convert at the current rate.
- **Out of credits:**
  - the composer and Start work show "You're out of credits" with a short explanation;
  - a paused request says "Paused: out of credits. It continues when you have credits
    again.";
  - until step 6 there is nothing to buy, so the text says to contact the administrator.
- **Spending-limit text:** this replaces the "Raise the limit" text that step 1 left without
  a control.

### 10. Admin app (`ui/`)

- **Instance settings → Credits:** edit the configuration above.
- **Company page:** the balance, the ledger, and "Adjust credits" (amount and a required
  note).

## Slices

1. **Ledger and grants:**
   - the table and its migration (0525, append-only trigger);
   - the `credits` setting;
   - the starting grant;
   - the balance and ledger API;
   - admin adjustments;
   - the balance in the consumer top bar and Settings.
   No charging yet.
2. **Who paid:** `cost_events.paid_by`, set from the run's execution configuration and the
   service writers. Usage entries from `createCostEventInTransaction`, and corrections.
3. **Platform proxy**, in three commits:
   - *3a (built):* a new proxy at `/api/internal/platform-inference/v1`, separate from the
     Cloud-trial proxy because that one is bound to the trial's key store and $1 budget.
     - Agents opt in with `runtimeConfig.platformInference: true`. A run gets
       `paidBy: "platform"` in its context.
     - Tokens are HMAC-signed with company, agent, run and a 24 h expiry, and accepted only
       while the run is queued or running.
     - The key comes from `PAPERCLIP_PLATFORM_OPENROUTER_API_KEY` (or `..._FILE`). The
       upstream can be overridden with `PAPERCLIP_PLATFORM_OPENROUTER_BASE_URL`.
     - Only `POST chat/completions` and `GET models` are forwarded. The proxy adds
       `usage: { include: true }` and records each call in `platform_inference_calls`
       (migration 0527) before the response ends.
     - Settlement (`accountRunCost`) replaces the agent's usage with the sum of the calls. A
       call that finishes after settlement is charged on its own.
     - A cost an agent reports itself on a platform run is never charged.
   - *3b:* proxy support in `opencode_local`.
   - *3c:* personal workspaces default to the proxy; service usage on our key.
     New built-in agents in a personal workspace get `opencode_local` on the first allowed
     model. Quick replies there run on our key when the workspace has no setup of its own.
     Decisions, safety checks and summaries run only on a key the person connected, so
     nothing of theirs runs on our key.

   Original scope:
   - generalize the Cloud-trial proxy;
   - proxy receipts as the meter;
   - the allowed-model list;
   - the run ceiling;
   - proxy support in the `opencode_local` adapter (see decision 1);
   - personal workspaces default to the proxy.
4. **Admission:**
   - the credits block in `evaluateAdmission`;
   - `credits_exhausted` stops;
   - the mission `paused/credits_exhausted` state with auto-resume;
   - consumer "out of credits" states.
5. **Own key:**
   - the model-key routes and the Settings page;
   - binding agents to the workspace's connection;
   - the platform fee in `accountRunCost`;
   - the "key refused" stop.
   - *As built:* the key is an ordinary shared OpenRouter connection, added and removed
     through the existing AI connection routes; `GET /companies/:id/model-key` only reads it.
     Agents keep `platformInference`; at run start a personal workspace's key, when present,
     replaces Orqestra's key (`workspace-model-key.ts`), so adding or removing it needs no
     agent rewrite. A refused key still binds, so the run stops rather than using ours.
     Quick replies stay on Orqestra's key until the chat-reply fee lands.
6. **Polish and docs:**
   - "Used N credits" on requests;
   - the history page;
   - `doc/DEPLOYMENT-MODES.md` (the platform key and the `credits` setting);
   - a new `doc/CREDITS.md`.

## Tests

- **Ledger:**
  - append-only: the trigger rejects updates and deletes;
  - idempotent grant, usage, fee and correction (a replay writes nothing);
  - rounding up;
  - the balance can go negative.
- **Charging:**
  - a platform cost row writes exactly one usage entry at the configured rate;
  - a workspace or subscription row writes none;
  - a change to the rate does not rewrite old entries.
- **Admission:**
  - two concurrent runs and credits for one: exactly one is admitted;
  - holds count against available credits;
  - a refused run ends `credits_exhausted` and leaves the company active;
  - a grant re-admits at once;
  - credits off means no change, which the existing budget tests guard.
- **Proxy:**
  - the token is bound to company, agent and run;
  - a model off the list is refused;
  - the ceiling stops calls;
  - usage from the proxy, not the agent, sets the cost;
  - the key never appears in the run environment.
- **Own key:**
  - the fee is charged once per run;
  - a refused key stops the work and does not fall back.
- **Missions:**
  - `paused/credits_exhausted` and auto-resume.
- **web/:**
  - the balance in the top bar;
  - the out-of-credits states;
  - the model-key form (the key is never shown back).

## Risks

- **Contention.** The credits check adds a ledger sum to admission, which already runs under
  the company lock. The sum is one indexed query. Measure it on a workspace with 10k entries
  and add a snapshot table if it is slow.
- **Charging too little.** Cost rows that our key paid but that are not marked `platform`
  would be free. Mitigation: platform runs get their cost only from the proxy, and a test
  checks that every cost writer sets `paid_by`.
- **Charging twice.** The idempotency keys on usage and fee entries guard against it. A test
  replays every writer.
- **Missing prices.** When the price list is stale (more than 168 h old) the models become
  unpriced, and platform runs are refused. The admin app already shows the price list state.
  We will add an alert in step 7.
- **Runtime choice.** The proxy needs adapter support (decision 1). Until it lands, personal
  workspaces cannot run on our key.

## Decisions

1. **Runtime for consumer agents.** Which adapter do personal workspaces use on our key?
   *Recommended:* add proxy support to `opencode_local`: read the proxy URL and token into the
   OpenCode provider config, as the runner driver already does. The
   alternative is the paperclip-runner OpenCode driver, which already supports the proxy but
   brings the runner stack into every workspace. *(decided: `opencode_local`)*
2. **The proxy as the only meter for platform runs.** *(decided: yes, see section 3)*
3. **Fee for own-key mission runs.** The parent plan sets 1 credit per chat reply and 2 per
   automation run. *Recommended:* 2 credits for each agent run on the person's own key,
   including mission steps. All values are configuration. *(decided)*
4. **Charge for service usage** (fast responses, summaries, decisions) on our key.
   *(decided: yes)*, shown as separate lines in the history.
5. **Payments stay in step 6**, as the parent plan says. The ledger already has room for
   `purchase`, `plan_refill` and `refund`. *(decided)*
