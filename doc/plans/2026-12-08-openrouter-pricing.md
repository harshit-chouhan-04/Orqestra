# OpenRouter pricing from the OpenRouter price list

Status: decisions approved by the board on 2026-12-08. Implemented on
`orqestra/openrouter-pricing` (see "Implementation notes"). P3 is still open.
Needed before the first live mission run (see "Before Phase 0" in
`doc/plans/2026-12-08-orqestra-missions-m3.md`), because that run will use
OpenRouter.

## Problem

Paperclip cannot price OpenRouter usage, so missions refuse it:

- `predictSpendingClass` (`server/src/modules/missions/domain/spending-class.ts`)
  returns `unpriced` for every OpenRouter setup: `codex_local` with an
  OpenRouter biller, and every `opencode_local` agent.
- The Strategist accepts only `live_priced`, `end_priced` or `subscription`
  (`MISSION_ALLOWED_STRATEGIST_SPENDING_CLASSES`), so an OpenRouter Strategist
  stops the mission with `strategist_model_unpriced`.
- The estimator prices only Anthropic and OpenAI models
  (`missions/adapters/pricing.ts`), so OpenRouter roles are left out of the
  estimate as `unpriced`.
- The server's rate cards (`anthropic-pricing.ts`, `codex-pricing.ts`) are
  fixed, reviewed tables in code. They price only direct Anthropic and OpenAI
  receipts.

There is also a risk in today's recorded spend. `opencode_local` reports the
cost that OpenCode computes from its bundled models.dev catalog
(`parse.ts`, `step_finish.part.cost`). When the configured OpenRouter model is
not in that catalog, the adapter registers an empty model entry
(`runtime-config.ts`), and OpenCode may report a cost of 0. The server keeps an
adapter-reported cost as it is (every pricer skips a receipt that has
`costUsd`), so such a run can look free. Spike P1 checks this.

## Precedent

`packages/paperclip-runner/src/evals/model-pricing.ts` already prices
OpenRouter models from a snapshot of `https://openrouter.ai/api/v1/models`
(version `provider-list-prices-2026-09-07-openrouter`). This plan does the same
for real runs, with a snapshot the server refreshes.

## Locked decisions

1. **The source is the public OpenRouter model list.** The server reads
   `GET https://openrouter.ai/api/v1/models`. The request needs no key and sends
   no company or user data. The URL is an instance setting, so a deployment
   can point it at a mirror (AGENTS.md rule 5: no deployment policy in Core).
2. **Prices are a stored, versioned snapshot.** Each fetch is validated with zod
   and stored as one row of a new instance-wide table `model_price_snapshots`:
   `source` (`openrouter`), `version` (retrieval time and content hash),
   `retrieved_at`, and per model the USD-per-token prices for prompt,
   completion, cache read and cache write. A model whose price is missing,
   negative or variable (`-1`) is left out, so it stays `unpriced`. The table
   is public catalog data that grants no authority. It is added to
   `rules/company-scope-exceptions.mdc`.
3. **No idle polling.** The server fetches when a price is needed and the
   latest snapshot is older than `openRouterPriceMaxAgeHours` (default 24), and
   when an instance admin presses Refresh. At most one fetch runs at a time.
   A failed fetch keeps the last snapshot (`rules/sleep-aware-background-work.mdc`).
4. **An old snapshot stops pricing.** When the newest snapshot is older than
   `openRouterPriceStaleHours` (default 168), OpenRouter is `unpriced` again.
   Missions then refuse a new OpenRouter Strategist run, as today. A price is
   never guessed.
5. **The server prices OpenRouter receipts itself.** A new rate card
   `server/src/services/openrouter-pricing.ts` exports
   `priceOpenRouterReceipt(receipt)`, synchronous like the other two. It reads
   the in-memory copy of the newest snapshot. It applies when
   `biller === "openrouter"`, the receipt is complete, and the model is in the
   snapshot. It is added to the three pricer call sites in
   `usage-receipts.ts` and `run-cost-accounting.ts`.
6. **For OpenRouter, the server's price replaces the adapter's.** Unlike the
   other pricers, `priceOpenRouterReceipt` also prices a receipt that already
   has `costUsd`, because OpenCode's number can come from a different catalog
   or be 0. The adapter's number is kept in `pricingProvenance` for
   comparison. The receipt records the snapshot version, so a receipt never
   changes price when the snapshot changes.
7. **The cost is marked as list price.** OpenRouter can bill differently from
   its list (provider routing, fees, discounts). Receipts priced this way get
   `costStatus: "estimated"` with provenance `openrouter_list_price`. Budget
   hard stops count them. The UI says "estimated from OpenRouter's list price".
8. **Spending classes.** `predictSpendingClass` returns `end_priced` for:
   - `opencode_local` with `OPENROUTER_API_KEY` and a model `openrouter/<id>`
     that is in a fresh snapshot;
   - `codex_local` whose biller is OpenRouter and whose model is in the
     snapshot.
   It stays `unpriced` in every other case. `end_priced` is correct because
   the cost is known when the run ends, not per message. The Strategist accepts
   it, and the existing run reservation covers one run.
9. **Estimates use the same snapshot.** `priceResolvedModel` and
   `isModelPriced` in `missions/adapters/pricing.ts` call
   `priceOpenRouterReceipt` for these agents, so an estimate and the spend it
   predicts use the same rates (as for Anthropic and OpenAI today).

## Phase 0 spikes

| Spike | Question | Decision at risk |
| --- | --- | --- |
| P1 zero cost | Does OpenCode report cost 0 for an OpenRouter model that is not in its catalog? | 6 |
| P2 price list shape | Units and fields of `/api/v1/models` pricing today: prompt, completion, cache read and write, free (`:free`) and variable models. | 2 |
| P3 list price vs billed cost | On 5 real runs, compare the list-price cost with what OpenRouter billed (its generation cost). Record the difference. | 7 |
| P5 estimated cost in budgets | Does a cost event with `costStatus: "estimated"` count toward a project and agent hard stop the same way as a reported cost? | 7 |
| P4 receipt fields | Do OpenCode and Codex receipts for OpenRouter carry `biller: "openrouter"` and the exact model id the snapshot uses? | 5, 8 |

P3 needs a real OpenRouter key and a few cents of usage. The key is entered by
a person, as a company secret.

## Phase 0 results

Run on 2026-12-08, on branch `orqestra/openrouter-pricing`. The tests add no
behavior and change no production code. P3 is still open: it needs a real key.

| Spike | Result | Evidence | Limits |
| --- | --- | --- | --- |
| P1 zero cost | **Confirmed, and worse than expected.** OpenCode 1.18.34 was run against a local stand-in for OpenRouter that reported 1,000 prompt tokens (200 cached), 500 completion tokens and a billed cost of $0.0421. A model OpenCode does not know (registered with an empty entry, as the adapter does) reported cost **0**. A model in its catalog reported **$0.00996**, OpenCode's own catalog price. OpenCode asked for usage (`usage: { include: true }`) but ignored the billed cost both times. **Also found:** each new session made a second, hidden request to another model (`google/gemini-3.8-flash`) to write a session title. That request is billed but never appears in a `step_finish` event, so its cost is never recorded. Passing `--title` removed it. The adapter does not pass `--title` (`execute.ts:629`). | `packages/adapters/opencode-local/src/server/openrouter-cost.spike.test.ts` (2 tests, pins the parsed events); the stand-in server and its request log. | One OpenCode version. Resumed sessions were not tested. |
| P2 price list shape | **Pass, with amendments.** 471 models. Every price is a string in USD per token. All have `prompt` and `completion`; 348 have `input_cache_read`, 124 `input_cache_write`. 9 models are variable (`-1`, for example `openrouter/auto`). 15 are free (`0`), mostly `:free` variants. 84 have `overrides`: higher prices above `min_prompt_tokens` (long context), and 4 with time windows (`utc_start`, `utc_end`). Other prices are per request or per feature (`web_search` 183, `image` 36, `audio` 39) and receipts do not carry them. 37 models price `internal_reasoning`; it differs from `completion` for 1. Ids differ from `canonical_slug` for 356 models, and ids starting with `~` are aliases. | One read of `https://openrouter.ai/api/v1/models` with no key; no company data sent. | Prices change; a recorded copy goes into the slice 2 tests. |
| P4 receipt fields | **OpenCode passes. Codex does not.** OpenCode receipts carry `provider` and `biller` `openrouter`, `billingType` `metered_api` when `OPENROUTER_API_KEY` is set, and `model` as the full reference `openrouter/<id>`. Codex sets `biller: "openrouter"` but `billingType` `subscription` unless `OPENAI_API_KEY` is also set (`resolveCodexBillingType`), so its OpenRouter usage can be recorded as included in a subscription. | `opencode-local/src/server/execute.ts` (`resolveOpenCodeBiller`, `apiKeyBillingType`); `codex-local/src/server/execute.ts` (`resolveCodexBillingType`, `resolveCodexBiller`). | Read from code, not from a run. |
| P5 estimated cost in budgets | **Pass.** A cost event with `costStatus: "estimated"` counts in the observed spend like a reported one, is not counted as unpriced, and pauses the project when the lifetime hard stop is reached. | `server/src/__tests__/openrouter-pricing-spikes.test.ts` (2 tests, embedded Postgres). The ledger sums `cost_cents` for every status (`budget-exposure.ts`). | Project scope only; agent and company scopes use the same sum. |

### Amendments after Phase 0

- **Decision 2: how a price is read.** The snapshot stores, per model id:
  `prompt`, `completion`, `input_cache_read` (or `prompt` when missing) and
  `input_cache_write` (or `prompt` when missing). A model with `overrides`
  stores the highest price of each kind across the base and every override,
  because a run total cannot show one request's prompt size or time. This is an
  upper bound, never an under-count. Variable (`-1`) models are left out. Free
  (`0`) models are priced at 0.
- **Decision 2: model ids.** The lookup strips the `openrouter/` prefix of an
  OpenCode reference and matches the OpenRouter `id` exactly. A routing suffix
  that is not its own id in the list (for example `:nitro`) is not priced.
- **Decision 7: what list price leaves out.** Per-request and feature prices
  (`web_search`, images, audio) are not in receipts. The UI note says that
  usage of those features is not counted.
- **Decision 8: OpenCode only.** Codex with OpenRouter stays `unpriced` until
  its receipts say `metered_api`. That fix belongs to the Codex adapter and is
  not in this plan.
- **New decision 10: no hidden title call.** The OpenCode adapter passes
  `--title` on a new session, so OpenCode makes no unreported request to write
  a title. A test with the stand-in server checks that each run makes only the
  requests its `step_finish` events report. This change is in the OpenCode
  adapter, its owning module.

## Slices

1. Spikes P1–P5, and amendments to this plan. Done except P3.
2. OpenCode title: decision 10, with its test.
3. Storage and fetch: the table, the zod schema, the fetch with its single
   flight and age rules, the instance settings, the exception entry.
   Tests with a recorded response; no network in tests.
4. Pricing: `priceOpenRouterReceipt` and the three call sites. Red-green tests:
   a zero-cost OpenCode receipt is priced from the snapshot; a model not in the
   snapshot stays `unpriced`; an old snapshot stays `unpriced`; the version is
   kept.
5. Missions: spending class and estimates. Tests: an OpenRouter Strategist is
   accepted with a fresh snapshot and refused with an old one.
6. UI: the price list's age and a Refresh button in instance settings; the
   "estimated from list price" note in cost views and in Orqestra spending.
7. Docs: `doc/MISSIONS.md` and the cost accounting doc.

## Not in this plan

- Reading the billed cost per request from OpenRouter (generation lookup). It
  needs the key and the request ids on the server. It can replace list prices
  later if P3 shows a large difference.
- Other gateways and Gemini pricing.

## Board decisions (approved)

1. Fetch prices from OpenRouter's public list at run time, with a stored,
   versioned snapshot (decisions 1–4).
2. For OpenRouter, the server's price replaces the adapter-reported cost
   (decision 6).
3. List-price costs count against budgets and are shown as estimated
   (decision 7).
4. Defaults: refresh after 24 hours, stop pricing after 7 days.

## Implementation notes

- **Settings** are the instance general setting `openRouterPricing`
  (`enabled`, `url`, `refreshAfterHours`, `stopPricingAfterHours`), defined in
  `packages/shared/src/model-prices.ts`. Pricing is on by default. A save
  applies at once, because the rate card reads the settings from memory.
- **When pricing is on and a model cannot be priced** (not in the list, list
  missing or stale), the receipt becomes `unpriced` instead of keeping
  OpenCode's number, which can be 0. When pricing is off, receipts are not
  changed.
- **The Strategist check asks for a read.** `isModelPriced` uses the lookup
  that requests a refresh when the list is missing or due. A stored list wakes
  the missions queue (`{ reload: true }`), so a mission that waits on
  `strategist_model_unpriced` is checked again.
- **Startup does not wait on the network.** The first read runs in the
  background, and only when an active OpenCode or Codex agent uses OpenRouter.
- **Cost views needed no change.** They already label estimated costs
  "Calculated from token usage and published rates; provider bills may differ".
- **Docs:** `doc/model-pricing.md`.
- **Tests:** `openrouter-pricing.test.ts` (20: list reading, lookup, the rate
  card), `openrouter-prices-service.test.ts` (8, embedded Postgres: storage,
  failed reads, one read at a time, pruning, startup, read on demand), the
  missions domain tests (4 new), and the OpenCode `--title` test.

