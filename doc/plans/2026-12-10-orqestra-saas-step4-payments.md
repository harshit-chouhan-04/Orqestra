# Orqestra SaaS step 4: payments

Status: **approved 2026-12-10**. Decisions are at the end.

The roadmap (`2026-12-08-orqestra-saas.md`, slice 6) and its decision 5 set the
shape: billing code talks only to a `PaymentProvider` interface, Razorpay is the
first adapter, Cashfree next, and webhooks are the only source of truth for money.
Step 3 decided that a team is topped up on its own and that credits never move
between workspaces. Today the only way to add credits is an admin's **Adjust
credits**. This step lets people buy them.

## What exists

- The credit ledger (step 2): append-only, idempotent per workspace, with the
  kinds `purchase`, `plan_refill` and `refund` reserved for this step.
- The balance check before work starts, the out-of-credits and running-low
  notices, and the admin directory with **Adjust credits**.
- The server keeps each JSON request's raw body (`captureRawBody` in `app.ts`),
  which signature checks need.
- No billing code. Razorpay appears only as a connector in the apps catalog,
  which is unrelated.

## Design

### Packs and plans are configuration

Instance settings gain a `billing` block, edited on the admin app:

- `currency` (for example `INR`) and `packs`: each pack has an id, a name, a
  price in the smallest currency unit (paise), and the credits it adds.
- `plans` (slice 3): each plan has an id, a name, a monthly price, the credits
  it adds each month, and the provider's plan id.
- Core hard-codes no provider, price or pack. The deployment picks the provider
  and supplies its keys through the environment (`PAPERCLIP_PAYMENTS_PROVIDER`,
  `PAPERCLIP_RAZORPAY_KEY_ID`, `PAPERCLIP_RAZORPAY_KEY_SECRET`,
  `PAPERCLIP_RAZORPAY_WEBHOOK_SECRET`, each with a `_FILE` form). Secrets never
  go into instance settings, the database or the browser, except the public key
  id that the checkout widget needs.

### The provider interface

`server/src/services/payments/provider.ts`:

- `createOrder({ amountMinor, currency, receipt, notes })` → the provider's
  order id and what the checkout widget needs.
- `createSubscription(...)` and `cancelSubscription(...)` (slice 3).
- `refund({ providerPaymentId, amountMinor })` → the provider's refund id.
- `verifyWebhook(rawBody, headers)` → true only for a correctly signed body.
- `parseWebhook(rawBody)` → normalized events: `payment.succeeded`,
  `payment.failed`, `refund.succeeded`, `subscription.renewed`,
  `subscription.cancelled`, each with the provider's event id, order or
  subscription id, amount and currency.

`payments/razorpay.ts` is the only file that knows Razorpay's API, field names
and signature scheme (HMAC-SHA256 of the raw body with the webhook secret). A
fake provider for tests lives beside it.

### Orders and events (new tables, company-scoped)

- `payment_orders`: workspace, who started it, pack id, credits, amount,
  currency, provider, provider order id (unique), status (`created`, `paid`,
  `failed`, `refunded`), timestamps.
- `payment_events`: provider and provider event id (unique together), type,
  raw payload, and when it was processed. A replayed event changes nothing.

### Buying a top-up

1. The person picks a pack in Settings → Credits → **Buy credits**. The server
   checks who may buy (see decision 3), creates the order with the provider and
   a `payment_orders` row, and returns the checkout details.
2. The provider's own checkout opens (Razorpay's widget). Card and UPI details
   never reach our servers.
3. When the widget reports success, the page shows "Payment received. Your
   credits arrive in a moment." and polls the order. That redirect never adds
   credits.
4. The provider's signed `payment.succeeded` webhook arrives at
   `POST /api/payments/webhooks/:provider`. The server verifies the signature,
   stores the event once, and in one transaction marks the order paid and writes
   one `purchase` ledger entry keyed `purchase:<orderId>`. Activity log:
   `company.credits.purchased`.
5. The amount in the event must match the order; a mismatch is stored and
   flagged for an admin, and adds nothing.

### Refunds

- An instance admin refunds an order from the admin app (**Refund**, full or
  part of the amount, with a note). The server asks the provider to refund and
  marks the order `refund_pending`. That call alone never changes credits.
- Every refund, whether started there or in the provider's dashboard, arrives
  as a signed `refund.succeeded` webhook. It writes one `refund` ledger entry
  that removes the refunded share of the order's credits, keyed
  `refund:<providerRefundId>`. Activity log: `company.credits.refunded`.
- The balance may go below zero; then work stops as it does at zero.
- People in the consumer app do not refund; they see the refund in their
  credits history.

### Who sees what

- Consumer app: **Buy credits** with the packs and prices, the purchase history
  inside the existing credits history, and the out-of-credits and running-low
  notices pointing to **Buy credits** instead of the administrator.
- Admin app: the billing settings (packs, later plans), whether a provider is
  configured, and orders per workspace with their status and **Refund**.

### Webhooks in local development

Tests sign fake events with a test secret, so no network is needed. A real
end-to-end check in Razorpay's test mode needs the dev server reachable from the
internet (a tunnel) and test-mode keys that you put in the dev env file
yourself; I never type keys.

## Slices

1. **Top-ups on the server:** the provider interface, the fake provider, the
   Razorpay adapter, the two tables (migration), billing settings, create order,
   the webhook route, `purchase` entries. Tests for signature, replay, amount
   mismatch and who may buy.
2. **Top-ups in the apps:** **Buy credits** with the checkout widget and the
   pending state, notices pointing to it, admin billing settings and orders.
3. **Monthly plans:** subscriptions, `plan_refill` on each renewal, cancel at
   the end of the period, plan shown in Settings.
4. **Refunds and polish:** the admin **Refund** button and the provider refund
   call, `refund.succeeded` into the ledger, admin view of flagged events, docs
   (`doc/CREDITS.md`, `doc/DEPLOYMENT-MODES.md`).

**As built, slice 1 (2026-12-10):**
- `server/src/services/payments/`: `provider.ts` (the interface),
  `razorpay.ts` (orders, refunds, HMAC-SHA256 webhook check, event parsing) and
  `index.ts`, which picks the provider from `PAPERCLIP_PAYMENTS_PROVIDER`. Tests
  use the real adapter against a stubbed `fetch`, so no fake provider was needed.
- Razorpay's `payment.captured` and `order.paid` both mean a payment succeeded;
  the order's status and the `purchase:<orderId>` key make the second a no-op.
  `refund.processed` is a refund. Any other event is stored as `ignored`.
- Routes (`routes/billing.ts`): `GET credits/packs`, `POST` and `GET
  credits/orders`, `GET credits/orders/:orderId`, and `POST
  /payments/webhooks/:provider`. Webhook bodies are kept out of request logs.
- The refund webhook is already handled here (slice 4 keeps the admin button).
  Migration 0530 adds the two tables.

**As built, slice 2 (2026-12-10):**
- Consumer app: Settings → Credits shows the packs to someone who can buy. A
  pack opens Razorpay's checkout (`web/src/lib/checkout.ts` loads its script
  only then). After a success the page polls the order every two seconds for
  up to a minute and says "Added N credits" once the webhook lands; past that
  it says the credits are on their way and not to pay again.
- The notices say **Buy credits**, "Ask a team owner or admin to buy credits"
  or "Ask your administrator", depending on what this person can do here.
- Admin app: Instance settings → **Buying credits** (provider status and a pack
  editor in rupees) and an **Orders** tab on the admin home, backed by
  `GET /instance/billing` and `GET /instance/credit-orders`.
- `doc/CREDITS.md` and `doc/DEPLOYMENT-MODES.md` describe the setup now, since a
  deployer needs the variables; slice 4 finishes the docs.

**As built, slice 3 (2026-12-10):**
- Instance setting `billing.plans`: id, name, monthly price, credits a month and
  the provider's plan id. Razorpay needs each plan to exist on its side, so the
  operator creates it in Razorpay's dashboard and pastes its id.
- `credit_subscriptions` (migration 0531) and `payment_events.subscription_id`.
  The provider interface gained `createSubscription` and `cancelSubscription`, and
  the `subscription.charged` and `subscription.updated` events.
- Each charge writes one `plan_refill` entry keyed by its payment id, so a repeat
  of the charge under another event id adds nothing. A charge whose amount differs
  from the plan's price adds nothing and is logged as `payment_mismatch`.
- One running (active or failing) plan per workspace: 409 `plan_active`. Cancel
  calls the provider with "at cycle end"; the `subscription.cancelled` webhook ends
  the plan. An ended plan is never revived by a late event.
- Consumer app: Settings → Credits shows the running plan (renews on, ends on, or
  payment failing) with **Cancel plan** behind a confirmation, or the plans to
  start. Admin app: a plan editor next to the packs, and **Monthly plans** above
  the orders on the admin home.
- Refunding a plan's charge is left for slice 4: today its refund webhook finds no
  order and changes nothing.

**As built, slice 4 (2026-12-11):**
- `POST /instance/credit-orders/:orderId/refund` (instance admins): full or part,
  with a note, logged as `company.credits.refund_requested`. The order row stays
  locked during the provider call, so an immediate webhook can't be overwritten
  by `refund_pending`.
- `refund.failed` puts a pending order back to `paid` or `partly_refunded` and is
  logged as `company.credits.refund_failed`.
- `credit_plan_charges` (migration 0532) records each monthly payment, so a refund
  of one removes its share of that month's credits.
- Fixed from slice 1: a refund repeated under another event id no longer adds to
  the order's refunded total; the ledger entry is written first and decides.
- `GET /instance/payment-events/flagged` and **Needs a look** on the Orders tab:
  `amount_mismatch`, `unmatched_refund` and `refund_failed`.
- Admin refunds of a plan's monthly payment are made in the Razorpay dashboard;
  the webhook records them the same way.

## Out of scope

Cashfree and Stripe adapters (the interface is ready for them), GST invoices,
coupons, refunds asked for by customers in the consumer app, automatic top-up when the balance runs low.

## Decisions (2026-12-10)

1. **Plans:** top-ups first (slices 1 and 2), then monthly plans in slice 3 of
   this step.
2. **Currency:** INR only to start. Prices are in paise; more currencies later
   through configuration.
3. **Who buys for a team:** its owners and admins. Members and viewers see the
   balance and are told to ask an owner or admin. Anyone buys for their own
   personal workspace.
4. **Refunds:** an instance admin can refund an order from the admin app, and
   refunds made in the provider's dashboard are recorded too. Credits change only
   when the signed refund webhook arrives.
