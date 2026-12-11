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
A team is topped up on its own: for now an administrator adds credits with **Adjust
credits** on the admin home. Credits never move between a personal workspace and a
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
Until payments exist, people who run out are told to ask their administrator.

## API

| Route | Who | What |
| --- | --- | --- |
| `GET /companies/:id/credits` | members | Balance, value of a credit, starting grant, `canStart`. |
| `GET /companies/:id/credits/ledger?cursor=` | members | Entries, newest first, with the request each belongs to. |
| `POST /companies/:id/credits/adjustments` | instance admins | `{ amountCredits, note }`. |
| `GET /companies/:id/model-key` | members | The workspace's own key, its state and the run fee. |
| `GET /instance/workspaces` | instance admins | Every workspace: kind, owner, balance, request count. |
| `GET /companies/:id/chat/status` | members | Whether chat can be used, and which key replies use. |
| `GET/POST /companies/:id/chat/conversations` | members | Your conversations, newest first; start one. |
| `GET/PATCH/DELETE /companies/:id/chat/conversations/:cid` | the person who started it | Messages with their credits; rename; delete. |
| `POST /companies/:id/chat/conversations/:cid/messages` | the person who started it | `{ content, clientRequestId }`; answers with a Server-Sent Events stream. |
| `POST /companies/:id/chat/conversations/:cid/messages/:mid/stop` | the person who started it | Stops a reply still streaming on this server process. |

Adding and removing the own key use the AI connection routes:
`POST /companies/:id/ai-connections` and `DELETE /tool-connections/:connectionId`.
