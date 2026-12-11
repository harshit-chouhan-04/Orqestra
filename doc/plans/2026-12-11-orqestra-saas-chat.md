# Orqestra SaaS: chat with the Designer (slice 3 of the SaaS plan)

Status: **approved 2026-12-11**, including chats in their own tables. Builds on
[step 1 (accounts)](2026-12-08-orqestra-saas-step1-accounts.md) and
[step 2 (credits)](2026-12-09-orqestra-saas-step2-credits.md). It is slice 3,
"Chat", of the [SaaS plan](2026-12-08-orqestra-saas.md). Payments (PR #8) is
not needed and is not on this branch.

## Goal

A person opens **Chat** in the consumer app, starts a conversation with
Orqestra's Designer, and gets a reply that appears word by word. They can keep
many conversations, come back to any of them, rename and delete them. Every
reply spends credits, and a reply never starts when the workspace has none.

Out of scope: automation drafts and Connect cards (slices 4 and 5), the
Designer starting missions, file attachments, and image input.

## What exists

| Building block | Today |
| --- | --- |
| Agent chats | One chat per person per agent: an issue with `conversation_agent_id` and `conversation_user_id`, unique by (company, agent, user). Messages are issue comments. A comment wakes the agent, which replies from a heartbeat run through its adapter, and a 3-second "quick reply" model call may answer first. |
| Model calls by the server | Quick replies, decisions and summaries call the model directly with the AI SDK (`generateText`), with no streaming. `platformOpenRouterAccess()` gives Orqestra's key; `platformFastResponseModel()` picks the first allowed, priced platform model. |
| Metering | `pricePlatformCall()` prices a call; `createCostEventInTransaction(..., { paidBy: "platform" })` writes the cost row and charges credits (`usage:<costEventId>`). |
| Admission | `creditsAdmissionBlock(db, companyId, { reservationCents })` refuses work when the balance is too low. |
| Own key | `findWorkspaceModelKey()` finds a personal workspace's own OpenRouter key. The setting `credits.ownKeyFee.chatReplyCredits` (default 1) exists, and nothing charges it yet. |
| Designer agent | Does not exist. A new workspace has no agents. |
| Live updates | A WebSocket at `/api/companies/:id/events/ws`. `web/` does not use it; it polls. |

## Decisions (approved 2026-12-11)

1. **Many conversations**, listed newest first, each with a title.
2. **A new Chat section** in the consumer app's nav. Home and requests stay as
   they are.
3. **No quick reply.** One answer per message, one charge.
4. **The server calls the model directly and streams the reply** (Server-Sent
   Events on the send request). No agent run, no process per message.

### What follows from decision 4

The SaaS plan said a conversation is "a thread with the built-in Designer
agent", reusing agent-chat storage. With a direct model call that storage
works against us:

- an issue assigned to an agent wakes that agent on every comment, which would
  start the heartbeat run we decided not to use;
- issues bring statuses, identifiers, quick replies and the admin task lists;
- one chat per person per agent is a unique index on `issues`, used by every
  existing agent chat.

So this slice **proposes a change to the SaaS plan**: chats get their own two
tables, and the Designer is a named assistant (a system prompt and a model),
not an agent row. Agent chats in the admin app are unchanged. Slice 4 adds
draft cards as a message kind in the same tables; the automation that a draft
creates still runs as a routine with an executing agent.

## Design

### Storage (one migration, online compatible)

The tables are named `designer_…` because `chat_conversations` already holds
external chat channels (`packages/db/src/schema/chat_channels.ts`).

`designer_conversations`
- `id`, `company_id` (FK companies), `user_id` (the person; text, as in
  `company_memberships`), `title`, `created_at`, `updated_at`,
  `last_message_at`, `deleted_at`.
- Index (company_id, user_id, last_message_at desc) where `deleted_at is null`.

`designer_messages`
- `id`, `company_id`, `conversation_id` (FK, cascade), `role`
  (`user` | `assistant`), `content` text, `status` (`complete` | `streaming` |
  `failed` | `stopped`), `error_code`, `model`, `cost_event_id` (FK cost_events,
  null), `client_request_id` (unique per conversation, so a resent message is
  stored once), `created_at`, `completed_at`.
- Index (conversation_id, created_at).

`cost_events.usage_kind` gains `chat`. The check constraint is replaced with
one that allows it, added `NOT VALID` (new rows are checked; old rows already
pass).

A conversation belongs to one person. Only that person can read or write it,
also in a team workspace (chats are private; requests stay shared).

### Settings

Instance general setting `chat`, every key optional:
- `enabled` (default true when credits are enabled),
- `model`: OpenRouter id; default: the first allowed, priced platform model,
  as quick replies choose today,
- `maxReplyTokens` (default 2000),
- `historyMessages`: how many earlier messages are sent with each turn
  (default 40).

No model or provider is hardcoded. With no platform key and no own key, chat
answers "Chat isn't set up on this server" and the page says so.

### API

| Route | What it does |
| --- | --- |
| `GET /companies/:id/chat/conversations` | The person's conversations, newest first. |
| `POST /companies/:id/chat/conversations` | Creates one. Optional first message is not taken here; the page sends it next. |
| `GET /companies/:id/chat/conversations/:cid` | The conversation and its messages. |
| `PATCH /companies/:id/chat/conversations/:cid` | Rename. |
| `DELETE /companies/:id/chat/conversations/:cid` | Soft delete (`deleted_at`). |
| `POST /companies/:id/chat/conversations/:cid/messages` | Sends a message (`content`, `clientRequestId`) and streams the reply as SSE: `message` (the stored user message), `start` (the assistant message id), `delta` (text), `done` (final message, credits charged) or `error` (`code`, `message`). |
| `POST /companies/:id/chat/conversations/:cid/messages/:mid/stop` | Stops a reply that is still streaming. |
| `GET /companies/:id/chat/status` | Whether chat is available here and why not. |

Every route checks company access, membership (not viewer for writes) and that
the conversation is the caller's. Mutations write activity:
`chat.conversation_created`, `chat.conversation_renamed`,
`chat.conversation_deleted`, `chat.message_sent`.

### A turn

1. Validate; refuse with 409 `reply_in_progress` when the conversation has a
   streaming reply.
2. Choose the key: the workspace's own OpenRouter key if it has one, otherwise
   Orqestra's key. Never fall back from a failing own key to ours.
3. Admission: on Orqestra's key, `creditsAdmissionBlock` with a reservation of
   the most this reply can cost (`maxReplyTokens` at the model's output price,
   plus the history's input). On the own key, the balance must cover
   `chatReplyCredits`. Refused: 402 `credits_exhausted`, nothing stored.
4. Store the user message and an empty `streaming` assistant message in one
   transaction; title a new conversation from the first message (first line,
   up to 60 characters).
5. Stream with the AI SDK's `streamText`: the Designer's system prompt, the
   last `historyMessages` messages, `maxReplyTokens`. Send each delta.
6. On finish: save the text, write the cost row (`usage_kind: "chat"`,
   `paidBy: "platform"` on our key, so credits are charged by the existing
   rule), and on the own key charge the reply fee once
   (`fee:chat:<messageId>`). One transaction.
7. If the browser goes away, the reply keeps going and is saved; the page shows
   it on return. Stop ends it as `stopped`; a provider error ends it as
   `failed`. Usage that was reported is charged either way.
8. A `streaming` message older than 10 minutes is shown as interrupted (a
   server restart mid-reply).

The Designer's system prompt says what it can do today: think a task through,
draft text, and suggest starting a request on Home for work a team should do.
It does not claim to run anything.

### Consumer app (`web/`)

- Nav: Home, **Chat**, My Work, Discover, Team, Settings.
- `/chat`: conversation list on the left (on phones, a list page), the
  thread on the right, a composer at the bottom. `/chat/:conversationId` opens
  one.
- Replies stream in as plain text with paragraphs; "Thinking…" until the
  first words. A Stop button while streaming. Errors appear on the message
  with Try again.
- Out of credits: the existing out-of-credits notice, and the composer is
  disabled with a link to buy or move credits.
- Rename and delete from a menu on each conversation; delete asks first.
- The reply's cost in credits shows under each answer once known.

### Admin app (`ui/`)

- Settings: the `chat` keys next to the credits settings (model, reply length,
  history), with the default model shown when none is set.
- No chat transcripts in the admin app (chats are private to their person).

## Slices

1. **Server**: schema and migration, shared types and validators, settings,
   chat service and routes, streaming, admission, metering and the own-key fee,
   activity, OpenAPI. Tests with a fake model stream.
2. **Consumer app**: nav, chat pages, streaming client, stop, errors, out of
   credits, rename and delete. Tests.
3. **Admin settings and docs**: the `chat` settings form, `doc/CREDITS.md`
   (chat charges), and a browser check of the whole flow on the dev instance.

## Risks

- **Real streaming needs a key.** The dev instance needs
  `PAPERCLIP_PLATFORM_OPENROUTER_API_KEY` or a workspace's own key for a live
  check; tests use a fake stream.
- **Proxies buffering SSE.** The route sets `Cache-Control: no-cache` and
  `X-Accel-Buffering: no` and flushes each event.
- **Cost of long histories.** `historyMessages` and `maxReplyTokens` bound
  each turn; the admission reservation covers the worst case.
