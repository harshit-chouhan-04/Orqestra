# Model pricing

How the server puts a price on a run's token usage when the agent does not
report a trustworthy cost. The code is the source of truth:
`server/src/services/anthropic-pricing.ts`, `codex-pricing.ts`,
`openrouter-pricing.ts` and `openrouter-prices.ts`.

## Rate cards

A rate card is a synchronous function that takes a complete usage receipt and
returns it with `costUsdExact`, `costStatus: "estimated"` and
`pricingProvenance`. The receipt pipeline (`usage-receipts.ts`,
`run-cost-accounting.ts`) runs every card on every receipt. A card that does not
apply returns the receipt unchanged.

| Card | Applies to | Prices from |
| --- | --- | --- |
| Anthropic | `biller: "anthropic"`, direct API | Fixed, reviewed table in code |
| Codex | `biller: "openai"`, direct API | Fixed, reviewed table in code |
| OpenRouter | `biller: "openrouter"`, `metered_api` or `api` | OpenRouter's public price list, read at run time |

The Anthropic and Codex cards skip a receipt that already has a cost. The
OpenRouter card does not: OpenCode reports its own catalog's price, or 0 for a
model its catalog does not know, never what OpenRouter billed. The card keeps
the adapter's number in `pricingProvenance.evidence`.

## The OpenRouter price list

- **Source.** `GET https://openrouter.ai/api/v1/models`: public, no key, no
  company data sent. The URL is the instance general setting
  `openRouterPricing.url`.
- **Storage.** Each read is one row of `model_price_snapshots` (instance-wide,
  listed in `rules/company-scope-exceptions.mdc`), with a version made of the
  read time and a content hash. The newest 30 are kept. A priced receipt keeps
  its version, so a later read never changes an earlier cost.
- **What is stored.** Per model id: prompt, completion, cache read and cache
  write, in USD per token. A missing cache price uses the prompt price. A model
  with tiers (`overrides`: long context, time windows) keeps the highest price
  of each kind. Variable prices (`-1`) are left out. Free models are priced at 0.
- **When it is read.** At startup, only if the newest copy is due and an active
  agent uses OpenRouter. Later, when a price is needed and the copy is older
  than `refreshAfterHours` (default 24), or when an instance admin presses
  Refresh (Instance settings → General). One read runs at a time; after a
  failure, an automatic read waits 5 minutes. Nothing polls.
- **When it stops.** When the newest copy is older than `stopPricingAfterHours`
  (default 168), OpenRouter usage is recorded as `unpriced`. With
  `openRouterPricing.enabled: false`, receipts keep the adapter's number, as
  before.
- **Model ids.** OpenCode writes `openrouter/<id>`; the prefix is removed and
  the id must match exactly. A routing suffix that is not its own id in the list
  (for example `:nitro`) is not priced.

## What these costs leave out

They are list prices, so OpenRouter's bill can differ (provider routing, fees,
discounts). Per-request and feature prices (web search, images, audio) are not
in receipts and are not counted. Codex through OpenRouter stays unpriced: its
receipts say `subscription` unless an OpenAI key is also set.

The OpenCode adapter passes `--title` on a new session. Without it, OpenCode
asks a second model to write a session title, and that billed request never
appears in a `step_finish` event.

## Missions

`predictSpendingClass` returns `end_priced` for `opencode_local` with an
`openrouter/<id>` model, `OPENROUTER_API_KEY`, and the model in a usable list.
The Strategist accepts that class. Estimates use the same card
(`missions/adapters/pricing.ts`). A new list wakes the missions queue, so a
mission waiting on `strategist_model_unpriced` is checked again.
