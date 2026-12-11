# Orqestra SaaS: connecting apps (slice 5 of the SaaS plan)

Status: **draft 2026-12-11**. Three decisions are made (below); the rest wait
for review. No code yet.

Builds on [automation drafts](2026-12-11-orqestra-saas-automations.md)
(slice 4). It is slice 5, "Connect apps", of the
[SaaS plan](2026-12-08-orqestra-saas.md).

## Goal

A person asks the Designer for an automation that needs an app ("every Monday,
post last week's Linear issues to Slack"). The draft card says which apps are
not connected yet and shows a **Connect** button for each. The person signs in
to the app (or pastes a key) without leaving the consumer app. The draft can
then be tried and approved, and when it runs, the Automations agent really
calls the app's tools. A **Connected apps** page in Settings lists what is
connected and lets the person remove it or reconnect it.

Out of scope: building new connectors, Orqestra's own OAuth apps (an operator
supplies them through the existing configuration), per-person accounts in
teams, choosing which tools of an app an automation may use, and webhook
triggers from apps.

## What exists

- **Catalog.** `packages/shared/src/app-definitions*`: about 94 apps shown in the
  store. Each has one or more connection methods: `oauth` (hosted MCP with
  dynamic client registration, a `customer` OAuth app, or the Paperclip cloud
  connector), `api_key`, or `none`.
- **Connect API.** `POST /companies/:id/tools/apps/connect`,
  `POST /tools/oauth/:connectionId/start`, `GET /tools/oauth/callback` and
  `POST /companies/:id/tools/apps/:connectionId/finish` in
  `server/src/routes/tool-access.ts`. Credentials go to `company_secrets`.
  Rows: `tool_connections`, `connection_grants`, `tool_connection_installs`.
- **Grants.** An `organization` grant with `isDefault: true` is the workspace's
  shared account. A run uses it when there is no agent or person grant
  (`usableConnectionForAgent`, `tool-gateway.ts`).
- **Who may connect.** A shared (`organization`) connection needs a team owner or
  admin, or `tools:manage_connections`. A personal workspace's person is its
  owner.
- **Run time.** The server builds one MCP server per usable connection
  (`buildPaperclipRuntimeMcpServers`) and hands it to the adapter as
  `ctx.runtimeMcp` (`{ name, url, token, connectionId }`). Claude and Codex
  mount them. **OpenCode does not**: it only gets the discovery tools
  (`connections_search`, `connection_request`).
- **Automations.** `designer-automations.ts` already refuses Try once and
  Approve with `apps_not_connected` and the missing apps, using
  `usableConnectionForAgent` for the Automations agent.
- **The gaps for a consumer:**
  1. After OAuth the callback redirects to the admin app
     (`/{prefix}/apps/:id/permissions`), not the consumer app.
  2. The consumer app has no screen to connect, list or remove apps.
  3. OpenCode, which runs automations on the platform model, never mounts the
     connected apps.
  4. The Designer does not know which apps can be connected on this instance.

## Decisions

1. **The agent gets app tools by teaching OpenCode to mount them** *(decided)*.
   The OpenCode adapter writes each `runtimeMcp` server into the `mcp` block of
   the `opencode.json` it already generates for each run. This matches what
   Claude and Codex get, keeps automations on the platform model and credits,
   and helps every OpenCode agent, not only automations.
2. **Every app is shown, gated by instance setup** *(decided)*. An app whose
   methods all need setup the instance lacks (a `customer` OAuth app with no
   client id, or the cloud connector when it is off) shows "Not available on
   this Orqestra yet". It becomes connectable as soon as the operator supplies
   the OAuth app. No allowlist in Core.
3. **A team shares one account per app** *(decided)*. Connections from the
   consumer app are `organization` grants, made the default. Team owners and
   admins connect and remove them; others see what is connected and are told to
   ask an owner or admin. In a personal workspace the person is the owner.
4. **Connecting happens in a popup, and the result comes back by message.** The
   consumer app opens the provider's sign-in in a popup. The callback answers
   with the existing `postMessage` page used for connection requests, sent to
   the consumer app's origin. No redirect into the admin app. Proposed.
5. **Defaults are taken, not chosen.** After sign-in the connection is finished
   with the recommended defaults: installed for every agent of the workspace,
   all the app's tools allowed. No permissions screen in the consumer app.
   Proposed.
6. **The Designer only drafts with apps that can be connected here.** Its prompt
   gets the list of connectable app slugs and names (and which are already
   connected). A draft naming an app that is not available is refused, as an
   unknown app is today. Proposed.

## Design

### Which apps are connectable (shared and server)

A pure helper, `consumerConnectMethod(app, instanceCapabilities)`, picks the
method the consumer app uses:

1. `oauth` with dynamic client registration;
2. `oauth` with a configured client (customer app or cloud connector);
3. `api_key`;
4. `none`.

It returns `null` when nothing is usable. `instanceCapabilities` comes from the
server: which provider OAuth clients are configured and whether the cloud
connector is on. Nothing is hardcoded per app.

`GET /companies/:id/apps` (new, members) returns, for each store app: slug,
name, logo, category, `method` (`oauth` / `api_key` / `none` / `null`),
`connection` (id, health, connectedAt) and `canManage`.

### Connecting

- `POST /companies/:id/apps/:slug/connect` (owner or admin): wraps
  `connectGalleryApp` with `grantKind: "organization"`, `isDefault: true`.
  - For `oauth` it returns `{ authorizeUrl }`, started with a
    `returnMode: "post_message"` and the consumer app's origin.
  - For `api_key` it takes `{ fields }` (the method's `credentialFields`).
  - For `none` it takes the method's fields (for example Zapier's URL).
  - Both finish at once.
- `DELETE /companies/:id/apps/:slug` (owner or admin): archives the
  connection.
- The OAuth state already stores `returnTo`, the server-derived origin of the
  request that started sign-in. When its host is one of the consumer app's
  configured host names (`PAPERCLIP_WEB_HOSTNAMES`), the direct, cloud
  connector and Vercel callbacks answer with the existing `postMessage` page
  (fallback `/settings/apps`) instead of the admin redirect, on success and on
  failure. No schema change.
- Before sign-in the connection gets a company-wide install. Without it the
  callback deliberately leaves a remote MCP app with no agents; with it, the
  callback finishes for every agent with the recommended defaults
  (decision 5). A key or URL connection is finished the same way at once.
- All three are logged to the activity log. Reconnecting uses the existing
  `reconnectConnectionId`.

### OpenCode mounts connected apps

In `packages/adapters/opencode-local/src/server/runtime-config.ts`, merge
`ctx.runtimeMcp.getServers()` into the generated config:

```json
{ "mcp": { "<name>": { "type": "remote", "url": "<url>",
  "headers": { "Authorization": "Bearer <token>" }, "enabled": true } } }
```

`oauth: false` stops OpenCode starting its own sign-in. The token stays in
the per-run temporary config, written owner-only and removed after the run.
Server names are made unique as the Claude adapter does, limited to
characters safe in tool names.

The server already hands `runtimeMcp` to every adapter, whatever its
`runtimeToolDelivery`, so that setting stays `environment` and the discovery
tools are unchanged. Tests: one entry per server; no `mcp` block when there
are none; the file is owner-only and removed by the cleanup; `execute` passes
the run's servers through.

### Automations

- `designer-automations.ts` keeps `usableConnectionForAgent`, which already
  accepts the shared default grant. No change beyond tests with an
  `organization` grant.
- The Designer's system prompt gets the connectable apps and the connected
  ones (decision 6). `validateDraft` refuses an app with no consumer method.
- Unhealthy connections (needs sign-in again) count as not connected, so Try
  once is refused with the reconnect hint instead of failing mid-run.

### Web app

- **Draft card.** Each missing app shows a **Connect {app}** button (owners and
  admins) or "Ask a team owner or admin to connect {app}". When the popup
  reports success, the card refetches and the buttons go away.
- **Settings → Connected apps.** Connected apps first (health, Reconnect,
  Remove), then the others with search and a category filter. Unavailable ones
  are greyed out with "Not available on this Orqestra yet".
- **API key form.** A dialog built from `credentialFields`, with the field
  labels and help from the catalog.
- **Errors** are said plainly: the popup was blocked, the sign-in was cancelled,
  or it needs an owner or admin.

### Admin app

No new screen. The operator configures provider OAuth apps as today (the
`PAPERCLIP_TOOL_OAUTH_<PROVIDER>_*` environment, or the cloud connector).
`doc/CREDITS.md` gets no change; a short section in the connections docs
explains how consumer connections are made.

## Slices

1. **OpenCode mounts connected apps.** Adapter change and tests. On its own it
   lets any OpenCode agent use apps connected in the admin app. The format
   matches the shipped OpenCode (1.18.34) config schema; a real run with a
   model key is still to be checked.
2. **Consumer connect API.** The apps list, connect, remove, the post-message
   callback mode and the origin check, with route tests (owner/admin, member,
   viewer, other company).
3. **Web app.** Connected apps page, API key dialog, draft card buttons. The
   apps list keeps only apps with a remote MCP tool method, so chat channels,
   model providers and sandboxes are not offered.
4. **Designer and docs.** Connectable apps in the prompt, `validateDraft`, the
   unhealthy-connection rule, docs, and a browser check with a no-setup app
   (for example Linear with its own sign-in) and a key-based app.

## Risks

- **OpenCode MCP support.** The remote MCP config format must match the OpenCode
  version we ship; the first slice checks it against a real run before going
  further.
- **Tokens in the config file.** The per-run config holds bearer tokens for the
  run's lifetime. It is already written to a private temporary directory and
  removed afterwards; the slice adds a test for the removal.
- **Popup and origins.** Popups can be blocked, and the consumer and admin apps
  may be on different hosts. The origin check uses the configured consumer
  host names, never one taken from the request body.
- **Which host the callback lands on.** With a public base URL configured
  (`PAPERCLIP_AUTH_PUBLIC_BASE_URL`), every sign-in returns to that host, and
  the callback needs the person's session there. A deployment where the
  consumer and admin apps are on different hosts must set it to the consumer
  host (or share the session cookie). Without one (as in local development),
  the callback returns to the host that started sign-in.
- **Ask-first tools.** The recommended defaults can mark risky tools "ask
  first". An unattended automation calling one waits for an approval the
  consumer app cannot show yet. Slice 4 checks how often this happens.
- **Shared accounts.** Every automation in a team acts as the one shared
  account. That is the decision; per-person accounts can be added later through
  `user` grants without changing the stored data.
- **Cost.** App calls are not charged in credits; only the model usage of the
  run is.
