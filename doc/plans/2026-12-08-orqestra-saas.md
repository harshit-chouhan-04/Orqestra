# Orqestra as a SaaS: chat, automations, credits

Status: **approved 2026-12-08**. All decisions below are approved.

## The product

1. A person signs up (email or Google) and lands in their own workspace.
2. They chat with Orqestra, like ChatGPT. They describe what they want automated.
3. Orqestra asks follow-up questions, then shows an **automation draft**: what triggers it,
   what it does step by step, which apps it uses, and what one run is likely to cost.
4. If an app needs access (Gmail, Slack, GitHub…), the chat shows a **Connect** card. The
   person signs in to that app (OAuth). Orqestra never sees their password.
5. They approve. The automation is created and runs on its trigger (a schedule, a webhook,
   or "run now"). Each run's result comes back into the chat and an Automations list.
6. Chatting, designing and running all spend **credits**. Credits come with a plan (monthly)
   or as a top-up purchase. When credits run out, work stops before it starts, not halfway.

The current board UI (agents, issues, budgets, settings) becomes a **separate admin app**
for us as operators. Customers never see it or load its code.

## What exists and what is missing

| Building block | Exists today | Missing |
| --- | --- | --- |
| Sign-up and login | Better Auth, email and password; `authenticated` mode; invites; memberships with roles | Google sign-in; a workspace for each new sign-up (`POST /companies` is admin-only) |
| Chat | Per-user agent chats stored as issue threads (`/companies/:id/chats/:agentRef`); Orqestra home with one prompt box | A ChatGPT-style chat: conversation list, streaming, back and forth, on the consumer home |
| Designing work | Missions: prompt → clarify → validated plan + cost estimate → approval → run | A design that ends in a **recurring automation**, not one-off work |
| Running on a trigger | Routines with schedule (cron + timezone), webhook, API and heartbeat triggers | A path from a chat or mission to a routine |
| Connectors | Apps catalog, OAuth callback, connection-request cards mid-run, per-user grants | Our own OAuth apps for the first connectors (many depend on Paperclip's Cloud broker) |
| Model access | OpenRouter pricing (PR #4); company secrets | A **platform** model key that we own and charge for, and an optional own key per workspace |
| Metering | `cost_events`, usage receipts, budget reservations and hard stops | Credits: a balance, a ledger, and a check before work starts |
| Payments | None | Plans, top-ups, a provider-neutral payments layer (Razorpay, Cashfree, Stripe, …) |

## Design

### Accounts and workspaces
- Run in `authenticated` / public mode. Add Google sign-in to Better Auth.
- On first sign-in, create a workspace (a company) owned by that user, with the Orqestra
  defaults: missions and the consumer home on, a built-in Designer agent, a starting credit grant.
- Customers use the consumer app only (see "Two apps").
- Teams (inviting others into a workspace) come later; memberships already support it.

### Chat
- A conversation is a thread with the workspace's built-in **Designer** agent. Reuse the
  agent-chat thread storage; build a new consumer chat page (conversation list, streaming
  replies, cards inside messages).
- The Designer runs on the platform's OpenRouter key and a model we choose. Each reply is
  metered and spends credits.

### Model keys: ours by default, the user's own if they want
- By default every model call uses Orqestra's OpenRouter key, and usage is charged in credits
  at list cost × markup.
- A workspace may add its **own OpenRouter key** (a company secret, as today). Then model
  calls use that key, OpenRouter bills the user directly, and we charge only a **platform fee**
  in credits (a fee per run or per chat reply, set in configuration). Receipts record which
  key paid, so usage is never charged twice.
- If the user's key fails (invalid, out of funds), work stops with a clear message. It does not
  fall back to our key silently.

### From chat to automation
- The Designer produces an **automation spec**, checked by a shared validator: name, trigger
  (schedule, webhook or manual), steps, the apps each step needs, and a cost estimate per run.
  This reuses the mission planner's validation and estimating.
- The chat shows the spec as a draft card: **Approve**, **Change**, **Run once to test**.
- Approval creates a routine with its trigger and an executing agent, and grants it the
  connections it needs. Its runs post results back into the conversation.
- A one-off request ("research X and write a report") stays a mission. The Designer decides
  which one fits and says so.

### Connectors
- Missing connections appear as Connect cards in the chat, using the existing
  connection-request flow. Grants are per user.
- We register our own OAuth apps for a first small set and add more later.

### Credits and billing
- Each workspace gets a **credit account** with a balance and an append-only, idempotent ledger:
  grant, purchase, plan refill, usage, refund, adjustment.
- Usage is charged from the existing `cost_events`: list cost × our markup, turned into credits.
- **Before** a chat reply, a test run or a scheduled run starts, the server reserves its estimated
  credits, and refuses if the balance is too low. This reuses budget reservations and admission
  checks. Afterwards the server charges the real usage and releases the rest.
- Plans: a free tier with a starting grant, then monthly plans that add credits each month.
  Top-ups add credits once. Prices and plan contents are configuration, not code.

### Payments: provider-neutral
- Billing code talks only to a `PaymentProvider` interface, never to a provider's API:
  create a one-time order (top-up), create and cancel a subscription (plan), verify and parse a
  webhook into normalized events (`payment.succeeded`, `payment.failed`,
  `subscription.renewed`, `subscription.cancelled`, `refund.succeeded`), and refund.
- Each provider is its own adapter module: **Razorpay** first, then **Cashfree**, then
  Stripe or others. The deployment chooses the provider and supplies its keys through
  configuration; no provider name is hardcoded in billing logic.
- The provider's checkout opens on its own hosted page or widget, so card and UPI details
  never touch our servers.
- Webhooks are the only source of truth for money: a signed, verified event is stored once
  (idempotent by the provider's event id), then turned into a ledger entry. A client
  "payment done" redirect only shows a pending state.
- Amounts are stored in the smallest currency unit with a currency code, so INR and other
  currencies work. Taxes and invoices: the provider's features where they exist; GST
  invoices are a follow-up.

### Two apps
- **Consumer app** (new, for example `web/`): sign-up, chat, automations, connections,
  credits and billing. Its own Vite build, its own domain (for example `app.orqestra…`).
  The consumer pages built so far (`ui/src/pages/orqestra/*`) move here.
- **Admin app** (the existing `ui/`, renamed later): the current board UI for us. Its own
  build and domain (for example `admin.orqestra…`), only for users with the instance-admin role.
  Server checks stay the real guard; the separate app keeps admin code out of the
  customer bundle.
- Both apps use the same server API. Shared UI pieces (buttons, tokens) move to a shared
  package only when both apps need them.
- The person sees the balance at all times, sees the cost of each run, and can set a monthly cap.

## Slices (each one ships on its own)

1. **Accounts and the two apps:** sign-up, Google login, a workspace for each user, the new
   consumer app with the existing Orqestra pages moved into it, the admin app limited to
   instance admins.
2. **Credits ledger and metering:** balance, ledger, platform model key, own-key option with
   the platform fee, a check before work starts, free starting grant, balance shown in the UI.
   No payments yet.
3. **Chat:** conversation list, streaming chat with the Designer, metered.
4. **Automation drafts:** spec, validator, draft card, approve → routine, run once, schedule,
   results back in chat, Automations list.
5. **Connectors in chat:** Connect cards, per-user grants, our OAuth apps for the first set.
6. **Payments:** the `PaymentProvider` interface, the Razorpay adapter, plans, top-ups,
   webhooks into the ledger, refill each month. Cashfree next.
7. **Polish:** run history, failure messages, email notices (low balance, failed run).

M3 (rework and follow-up rounds on missions) pauses until slice 4 ships. Parts of it
("Change" on a draft) move into slice 4.

## Decisions

1. **Sign-in:** email and password, plus Google. Others later. *(decided)*
2. **Model keys:** Orqestra's OpenRouter key by default, charged in credits. A workspace may
   add its own OpenRouter key and then pays only a platform fee in credits. *(decided)*
3. **Credits and plans:** a free starting grant, monthly plans that refill credits, and
   top-ups. 1 credit = $0.01 of list cost × 2 markup to start. All numbers are configuration.
   *(decided)*
4. **Connectors:** our own OAuth apps (Google, Slack, Notion, GitHub). Google needs app
   verification for Gmail scopes, which takes weeks, so it starts early. *(decided)*
5. **Payments:** provider-neutral behind `PaymentProvider`; Razorpay first, then Cashfree.
   *(decided)*
6. **Admin UI:** a separate admin app (the existing `ui/`), apart from the new consumer app.
   *(decided)*
7. **Missions vs automations:** keep missions for one-off work inside the same chat.
   *(decided)*
8. **Running out of credits:** stop new work and pause scheduled automations, with an email.
   Work already running finishes. *(decided)*
9. **Platform fee for own keys:** the amount, for example 1 credit per chat reply and 2 per
   automation run. *(decided: start with 1 credit per chat reply and 2 per automation run; configuration)*
