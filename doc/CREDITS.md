# Credits

Credits pay for the AI work that Orqestra runs on its own OpenRouter key. A workspace
holds a credit balance. Work on Orqestra's key spends it. Work on the workspace's own
key costs a small fee in credits instead.

This doc describes how credits behave. The design and its reasons are in
[`plans/2026-12-09-orqestra-saas-step2-credits.md`](plans/2026-12-09-orqestra-saas-step2-credits.md).
The code and its tests are the source of truth.

## Turning credits on

Credits are off by default. An instance admin turns them on in the admin app, under
**Instance settings → Credits**. The setting is `credits` in the general instance settings:

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Credits are charged and checked. When off, nothing is charged or refused. |
| `creditValueUsdCents` | `1` | What one credit pays for, in US cents of marked-up cost. |
| `markup` | `2` | The list cost is multiplied by this before it becomes credits. |
| `signupGrantCredits` | `100` | Credits each personal workspace gets once. |
| `minimumToStartCredits` | `5` | Credits that work needs before it starts, when it has no estimate of its own. |
| `runCeilingCredits` | `2000` | The most one run may spend on Orqestra's key. It guards against a runaway loop. |
| `ownKeyFee.runCredits` | `2` | The fee for each agent run on the workspace's own key. |
| `ownKeyFee.chatReplyCredits` | `1` | The fee for each chat reply on the workspace's own key. |
| `platformModels` | `[]` | The models allowed on Orqestra's key, as `openrouter/<model>`. The first priced one is the default. |

Orqestra's key is not a setting. The server reads it from
`PAPERCLIP_PLATFORM_OPENROUTER_API_KEY`, or from the file that
`PAPERCLIP_PLATFORM_OPENROUTER_API_KEY_FILE` names. Without it, nothing runs on
Orqestra's key. See [DEPLOYMENT-MODES.md](DEPLOYMENT-MODES.md).

## The ledger

- Each workspace has an append-only ledger, `credit_ledger_entries`. The balance is the
  sum of its entries.
- Amounts are micro-credits: one credit is 1,000,000.
- Entry kinds: `grant`, `usage`, `fee` and `adjustment`. Purchases, plan refills and
  refunds are reserved for a later step. `transfer_out` / `transfer_in` are kept only so
  entries from an early build still read; nothing writes them now.
- Each entry has an idempotency key that is unique in its workspace. A replay writes
  nothing. The keys are `signup-grant`, `usage:<costEventId>` and `fee:run:<runId>`.

## Teams

A team (see `doc/plans/2026-12-10-orqestra-saas-step3-teams.md`) has its own balance and
runs on Orqestra's key the same way a personal workspace does. It gets no starting grant.
A team is topped up on its own: its owners and admins buy credits for it (see
"Buying credits"), or an administrator adds them with **Adjust credits**. Credits never move between a personal workspace and a
team, in either direction. A deleted team keeps its balance; nothing is refunded.

## What is charged

- **Orqestra's key.** A cost row with `paid_by = platform` writes a `usage` entry in the
  same transaction: list cost × `markup` ÷ `creditValueUsdCents`, rounded up.
  - Agent runs reach OpenRouter through a metered proxy on the server. The run gets a
    short-lived token, never the key. The proxy's record of the calls is the run's cost.
  - Quick replies on a personal workspace also use Orqestra's key.
  - Chat replies (see below) write a cost row with `usage_kind = chat` and no agent.
- **The workspace's own key.** Costs are recorded with `paid_by = workspace`, so the
  person sees what OpenRouter bills. No usage is charged. Each run that reached the
  model is charged `ownKeyFee.runCredits` once, and each chat reply
  `ownKeyFee.chatReplyCredits` (ledger key `fee:chat:<messageId>`).
- **Subscriptions and other connections** are never charged.

## Chat with the Designer

The consumer app's Chat page sends each message straight to the model and streams
the reply back; it is not an agent run. Each conversation belongs to the person who
started it (`designer_conversations`, `designer_messages`). The instance general
setting `chat` controls it:

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | absent | On or off. Absent: on whenever credits are on. |
| `model` | absent | OpenRouter model id. Absent: the first priced model in `platformModels`. |
| `maxReplyTokens` | `2000` | The longest reply. |
| `historyMessages` | `40` | Earlier messages sent with each reply. |

- **Which key.** The workspace's own key when it has one, otherwise Orqestra's key.
  With neither, chat is unavailable (`chat_no_model_key`).
- **The check before a reply.** On Orqestra's key, the reply's worst case (the input,
  estimated at three characters a token, plus `maxReplyTokens`) must fit the balance
  less held work. On the own key, the balance must cover the chat reply fee. Either
  way, a refusal is `402 credits_exhausted` and nothing is stored.
- **What is charged.** What the model reports using, whether the reply finished,
  failed or was stopped. Replies running at the same time in different conversations
  are not held against each other, so a balance can go slightly below zero.
- **Tool calls.** When the Designer proposes an automation draft (below), the tool
  call is part of the same reply and its usage is charged with it, once.

## Automations from chat

When a person asks for work that repeats, the Designer can call its
`propose_automation` tool. The draft is stored as a chat message of kind `draft`
and shown as a card with an estimate. Nothing runs until the person chooses:

- **Try once** makes a paused routine and runs it once.
- **Approve** makes the routine active, so it runs on its schedule.

The routine is assigned to the workspace's built-in **Automations** agent, set up the
first time either is used (`designer_automations` links the routine to its chat).
Each run is an ordinary agent run: it is checked for credits when it is queued and
charged for what it uses, as any run. When it ends, the agent's last comment is
posted back to the chat as a `run_result` message, free of charge.

The instance general setting `automations` controls it:

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | absent | On or off. Absent: on wherever chat is. |
| `model` | absent | OpenRouter model id for the Automations agent and the estimate. Absent: the first model in `platformModels`. Used when a workspace's agent is first set up. |
| `minIntervalMinutes` | `60` | The shortest time between two scheduled runs (60 to 10,080). |

- **The estimate.** Each step is priced like a mission node of the same effort
  (small, medium, large) on the runner's model, shown as a range (×0.6 to ×1.8) in
  whole credits. On the workspace's own key it shows the run fee instead. It is a
  guide, not a promise.
- **When it can't run.** Try once and Approve are refused with
  `automations_unavailable` while the agent has no usable model (credits off and no
  own key, or no platform model), and with `apps_not_connected` while an app a step
  needs is not connected or needs signing in again.
- **Out of credits.** A run refused for credits pauses its automation
  (`pausedReason: credits_exhausted`) and posts one message in its chat. The owner
  resumes it after adding credits.
- **Who can change one.** The person who set it up, or a team owner or admin.

## Apps for automations

A workspace connects an app once, as its shared account, in **Settings → Apps** in
the consumer app or from a draft card. Team owners and admins connect and remove
apps; in a personal workspace the person is the owner. Every agent of the
workspace may use a connected app, with the app's recommended tool settings.

- **Which apps.** Apps an agent calls as tools over remote MCP
  (`consumerConnectMethod` in `packages/shared/src/consumer-apps.ts`). An app
  connects with its own sign-in in a popup, a key or a pasted address, or with
  nothing to fill in. Apps that need setup on the server first (an OAuth client,
  a tenant address) are listed as not available until an operator sets them up
  in the admin app.
- **API.** `GET /api/companies/:companyId/apps`,
  `POST /api/companies/:companyId/apps/:slug/connect` (`credentialValues` or
  `link`; answers `authorize` with an address to open, or `connected`) and
  `DELETE /api/companies/:companyId/apps/:slug`.
- **The sign-in popup.** The OAuth callback posts its outcome to the consumer
  app's window when sign-in started on a host in `PAPERCLIP_WEB_HOSTNAMES`.
  Where the consumer and admin apps are on different hosts,
  `PAPERCLIP_AUTH_PUBLIC_BASE_URL` must be the consumer host, so the callback
  has the person's session.
- **The Designer.** Its prompt lists the apps the workspace has connected and
  the ones it can connect. A draft naming an app Orqestra doesn't have, or one
  that isn't available here, is refused, and the Designer is told to drop it or
  say so.
- **Needs signing in again.** A connection whose health check failed counts as
  not connected: Try once and Approve are refused with `apps_not_connected`, and
  the Apps page offers Reconnect.
- **Runs.** OpenCode agents get the run's connected apps as remote MCP servers
  in their per-run config. App calls cost no credits; the run's model use does.

## Which key a run uses

- A new personal workspace's agents run on Orqestra's key while credits are on
  (`runtimeConfig.platformInference`).
- A personal workspace can add its own OpenRouter key in **Settings → Model key** in the
  consumer app. The key becomes a shared OpenRouter connection, stored encrypted.
- At run start, an agent on Orqestra's key uses the workspace's own key instead, when
  the workspace has one. Removing the key switches it back from the next run.
- When OpenRouter refuses the workspace's key, work stops. It never moves to
  Orqestra's key on its own. Settings says the key was refused.
- Team workspaces are not affected. They use the connections they set up.

## The check before work starts

- Work on Orqestra's key starts only when the balance, less credits held by work that
  is already running, covers what it needs. That is its reservation in credits, or
  `minimumToStartCredits`, whichever is more.
- Work on the workspace's own key needs only the fee.
- A queued run that fails the check is cancelled with `credits_exhausted`. It does not
  pause the workspace. New credits let the next run start at once.
- A mission whose run is refused pauses with `credits_exhausted`. It checks the balance
  every 5 minutes and continues by itself once credits are back. It cannot be resumed
  by hand.
- `GET /companies/:id/credits` returns `canStart`. The consumer app uses it to show
  "You're out of credits" before work is sent.

## Adding credits

An instance admin adds or removes credits with **Adjust credits**, on the admin
home (`/admin`, every workspace) or on a company's settings page in the admin app. A note is required, and each adjustment goes to the activity log.

## Buying credits

See `doc/plans/2026-12-10-orqestra-saas-step4-payments.md`. With a payment provider
configured (`doc/DEPLOYMENT-MODES.md`) and packs set in Instance settings → **Buying
credits**, Settings → Credits in the consumer app offers the packs. The owner of a
personal workspace buys for it; a team's owners and admins buy for the team.

- Starting checkout creates an order (`payment_orders`) and opens the provider's own
  page. Card and UPI details never reach Orqestra.
- Credits are added only when the provider's signed webhook
  (`POST /api/payments/webhooks/:provider`) reports the payment: one `purchase` entry
  per order, keyed `purchase:<orderId>`. Each event is stored once in `payment_events`,
  so a replay changes nothing. A payment whose amount or currency differs from its
  order adds nothing and is kept for an admin.
- An instance admin refunds all or part of a paid order with **Refund** on the admin
  home's Orders tab, with a note. The server asks the provider and marks the order
  `refund_pending`; that alone changes no credits.
- Every refund, from that button or from the provider's dashboard, arrives as a signed
  webhook. It removes the refunded share of the order's credits, or of one monthly
  payment of a plan (`credit_plan_charges`), as a `refund` entry keyed
  `refund:<providerRefundId>`. The same refund arriving again changes nothing. The
  balance may go below zero; work then stops as it does at zero. A refund the provider
  couldn't make puts the order back as it was.
- Events where the money and the credits may not agree (a wrong amount, a refund for an
  unknown payment, a failed refund) are listed under **Needs a look** on the Orders tab.
  Fix a balance there with **Adjust credits**.
- The out-of-credits and running-low notices say **Buy credits** to someone who can
  buy, "Ask a team owner or admin" to other team members, and "Ask your administrator"
  when buying is unavailable.
- A **monthly plan** adds a fixed number of credits with each monthly payment. Starting
  one creates a subscription (`credit_subscriptions`) and opens the same checkout. Each
  `subscription.charged` webhook adds the plan's credits once, as a `plan_refill` entry
  keyed `plan_refill:<providerPaymentId>`. A workspace has at most one running plan.
  Cancelling stops renewal at the end of the current month; credits already added stay.
  When a monthly payment fails the plan shows as failing, and nothing is added until a
  payment succeeds.
- The admin home's **Orders** tab lists monthly plans and recent orders across workspaces.

## API

Admin routes name the Admin Console permission they need (see
`packages/shared/src/instance-admin.ts`); a Super Admin (`instance_admin`) holds
every one. Adjustments and refunds also write an instance audit event.

| Route | Who | What |
| --- | --- | --- |
| `GET /companies/:id/credits` | members | Balance, value of a credit, starting grant, `canStart`. |
| `GET /companies/:id/credits/ledger?cursor=` | members | Entries, newest first, with the request each belongs to. |
| `POST /companies/:id/credits/adjustments` | `admin.credits.adjust` | `{ amountCredits, note }`. |
| `GET /companies/:id/model-key` | members | The workspace's own key, its state and the run fee. |
| `GET /instance/workspaces` | `admin.workspaces.read` | Every workspace: kind, owner, balance, request count. |
| `GET /instance/admin/workspaces/:id` | `admin.workspaces.read` | One workspace: owner, members, balance, requests by phase, 30-day runs and AI cost, last 20 ledger entries and orders. No content. |
| `POST /instance/admin/workspaces/:id/suspend\|unsuspend` | `admin.workspaces.suspend` | `{ reason }`: pauses with pause reason `admin` through the normal pause path (running work stops), or resumes one an admin suspended. |
| `GET /companies/:id/chat/status` | members | Whether chat can be used, and which key replies use. |
| `GET/POST /companies/:id/chat/conversations` | members | Your conversations, newest first; start one. |
| `GET/PATCH/DELETE /companies/:id/chat/conversations/:cid` | the person who started it | Messages with their credits; rename; delete. |
| `POST /companies/:id/chat/conversations/:cid/messages` | the person who started it | `{ content, clientRequestId }`; answers with a Server-Sent Events stream. |
| `POST /companies/:id/chat/conversations/:cid/messages/:mid/stop` | the person who started it | Stops a reply still streaming on this server process. |
| `POST /companies/:id/chat/conversations/:cid/drafts/:mid/try` | the person who started it | Makes the automation (paused) if needed and runs it once. |
| `POST /companies/:id/chat/conversations/:cid/drafts/:mid/approve` | the person who started it | Makes the automation, or turns on the one Try once made. |
| `GET /companies/:id/automations[/:aid]` | members | Chat-made automations, or one with its last 20 runs. |
| `POST /companies/:id/automations/:aid/run\|pause\|resume` | its owner; team owners and admins | Runs it now, pauses or resumes it. |
| `DELETE /companies/:id/automations/:aid` | its owner; team owners and admins | Archives its routine. |
| `GET /companies/:id/credits/packs` | members | The packs, `available`, and whether this person `canBuy`. |
| `POST /companies/:id/credits/orders` | personal owner; team owners and admins | `{ packId }`: starts checkout; adds no credits. |
| `GET /companies/:id/credits/orders[/:orderId]` | members | Recent orders, or one order's status. |
| `POST /payments/webhooks/:provider` | the provider (signature) | Payment and refund events. |
| `POST /companies/:id/credits/subscriptions` | personal owner; team owners and admins | `{ planId }`: starts a monthly plan's checkout; adds no credits. |
| `GET /companies/:id/credits/subscriptions/:subscriptionId` | members | One plan's status. |
| `POST /companies/:id/credits/subscriptions/:subscriptionId/cancel` | personal owner; team owners and admins | Stops renewal at the end of the month. |
| `GET /instance/billing` | `admin.billing.read` | Which payment provider is configured, if any. |
| `GET /instance/credit-subscriptions` | `admin.billing.read` | Recent monthly plans across workspaces. |
| `POST /instance/credit-orders/:orderId/refund` | `admin.billing.refund` | `{ amountMinor?, note }`: asks the provider to refund; credits change on the webhook. |
| `GET /instance/payment-events/flagged` | `admin.billing.read` | Payment events that need a person. |
| `GET /instance/credit-orders` | `admin.billing.read` | Recent orders across workspaces. |

Adding and removing the own key use the AI connection routes:
`POST /companies/:id/ai-connections` and `DELETE /tool-connections/:connectionId`.
