# Orqestra SaaS, step 1: accounts and the two apps

Status: **approved 2026-12-08**. All decisions below are approved.
Parent plan: `doc/plans/2026-12-08-orqestra-saas.md` (approved).

## Goal

When step 1 ships:

- A person opens the **consumer app**, signs up with email and password or with Google, and
  lands in their own workspace. The workspace is created for them; nobody has to invite them.
- The consumer app holds the Orqestra pages that exist today (request, work, results,
  discover, team, settings), with no company prefix in the URL and no board UI around them.
- The **admin app** (today's `ui/`) opens only for instance admins. Anyone else sees "No
  access" with a link to the consumer app.
- Each app is its own build. The server picks the app by host name, so the consumer app never
  ships admin code.

Out of scope for step 1: chat, credits, connectors, payments (steps 2–6).

## What exists today (facts from the code)

- **Serving:**
  - **One SPA only.** `server/src/app.ts:1210-1372` serves `ui/` in one of two modes:
    static (`server/ui-dist` or `ui/dist`) or Vite dev middleware (root hard-coded to `../../ui`).
  - **One router:** a single `staticUi` router is mounted at `/`.
  - **One process in dev:** `pnpm dev` runs one Express process with the Vite middleware
    (`scripts/dev-runner.ts`).
- **Auth:**
  - **Email and password only.** Better Auth (`server/src/auth/better-auth.ts:246-373`) with
    `requireEmailVerification: false`.
  - **No social providers and no user-create hook.** The only database hook is
    `account.create.before`, which stamps an issuer and returns null for non-credential
    providers (`:52-55, 283-291`).
  - **Host-only cookies.** No cookie domain is set; the cookie prefix is
    `paperclip-<instanceId>`.
  - **No CORS.** The mutation guard trusts the request host, so each app must be same-origin
    with the API.
- **Companies:**
  - **`companyService.create`** (`server/src/services/companies.ts:300-310`) creates the
    company, its local environment and the bundled agents.
  - **`POST /companies`** (`routes/companies.ts:1214-1262`) is admin-only. It adds an owner
    membership, default grants, an activity log entry and an optional budget.
  - **`insertCloudTenantCompany`** is a bare insert driven by trusted Cloud headers. It is not
    usable for self sign-up.
- **Feature flags** (`enableMissions`, `enableOrqestraHome`) are per instance, in
  `instance_settings`.
- **Admin access:**
  - **`instance_user_roles`** holds the role, and `assertInstanceAdmin` checks it.
  - **Today's gate is wider than admins.** `CloudAccessGate` lets in admins *or anyone with a
    company*. After step 1, every user has a company, so this gate must change.
- **Orqestra pages:**
  - **Size:** about 3,100 lines in `ui/src/pages/orqestra`, `components/orqestra`,
    `lib/orqestra` and `api/missions`.
  - **Coupling** is to `CompanyContext`, the company-prefix router, `queryKeys`, the API client,
    7 shadcn primitives, and `AttentionInteractionResolver`, which pulls in much of the issue UI.
- **Design system:**
  - **One token source.** `DESIGN.md` allows only `ui/src/index.css` (6,156 lines, Tailwind v4).
  - **No shared UI package exists.**

## Design

### 1. Two apps, one server, chosen by host

- New workspace package **`web/`** (`@paperclipai/web`): React + Vite + React Router +
  React Query, Tailwind v4. Add it to `pnpm-workspace.yaml`.
- `ui/` stays the admin app. Rename it later, not in this step, so other work keeps merging.
- **Server config** (generic, no Orqestra names in Core):
  `server.apps: { web: { hostnames: [...] }, admin: { hostnames: [...] } }`, with env
  `PAPERCLIP_WEB_HOSTNAMES` and `PAPERCLIP_ADMIN_HOSTNAMES`.
  - **No `apps` config:** today's behavior, the admin app on every host. Upstream setups
    don't change.
  - **With `apps` config:** a request's host picks the app, and an unknown host gets 404.
- **Static mode:** serve `web/dist` or `ui/dist` by host. Production packaging copies both
  (`server/web-dist`, `server/ui-dist`).
- **Dev mode:** two Vite middleware servers in the one Express process, each with its own HMR
  port. `http://localhost:3100` gives the consumer app and `http://admin.localhost:3100` gives
  the admin app. Browsers resolve `*.localhost` to this machine, so no hosts-file edit is needed.
- **Auth and security config:**
  - **Same-origin API.** Each app calls `/api` on its own host. That keeps CORS and the
    mutation guard as they are.
  - **Trusted origins:** both host lists join Better Auth `trustedOrigins` and the allowed
    hostnames.
  - **Separate sessions.** Cookies stay host-only, so admin and consumer sessions are separate
    sign-ins. That's intended: an admin session never leaks into the consumer app.

### 2. Shared design tokens and primitives: `packages/ui-kit`

- New package **`@paperclipai/ui-kit`**. It holds:
  - the token layer moved out of `ui/src/index.css`: the `@theme`, `:root` and `.dark`
    blocks and the Orqestra tokens;
  - the shadcn primitives with `cn()`.

  This is a **move, not a copy**, so there is still one token source.
- **Admin app changes:**
  - `ui/src/index.css` `@import`s the kit tokens and keeps its app-specific CSS.
  - `ui/src/components/ui/*.tsx` become one-line re-exports, so no imports change in `ui/`.
  - The one primitive that imports app code (`@/lib/analytics/privacy`) takes that as a prop
    or stays in `ui/`.
- **Tailwind:** both apps add `@source` for the kit so its classes are generated.
- **Docs:** `DESIGN.md` is updated to name the kit as the single token source.

### 3. A personal workspace for every sign-up

- **Instance setting `signup.workspace`**, with values `none` (today) or `personal`. It's
  generic Core configuration, so Orqestra deployments set it to `personal`.
- **New endpoint `POST /api/me/workspace/ensure`:**
  - Signed-in users only. It is idempotent and returns the user's personal workspace.
  - Without one, it creates the company (name "‹First name›'s workspace") through
    `companyService.create`, adds the user as owner, sets the default grants and writes the
    activity log, all in one transaction.
  - A per-user advisory lock means two tabs never create two workspaces.
  - A `companies.personal_owner_user_id` column (unique, nullable) marks the personal workspace
    and enforces at most one per user.
- **When it runs:**
  - The consumer app calls it right after sign-in.
  - A Better Auth `user.create.after` hook also calls it, as best-effort, so most users find
    the workspace already there.
  - The endpoint is the guarantee; the hook is only a speed-up.
- **Defaults:** no agents beyond what `companyService.create` already provisions. Step 3 adds
  the Designer agent. Instance flags `enableMissions` and `enableOrqestraHome` are set on the
  SaaS instance itself.
- **Sign-up limits:** a sign-up rate limit per IP on `/api/auth/sign-up`. Abuse of the free
  credits is handled in step 2 (see decision 3).

### 4. Google sign-in

- Better Auth `socialProviders.google`. The client id and secret come from config
  (`auth.socialProviders.google.{clientId, clientSecret}`, env `PAPERCLIP_AUTH_GOOGLE_CLIENT_ID`
  and `PAPERCLIP_AUTH_GOOGLE_CLIENT_SECRET`).
- **Admins:** the button only shows when Google is configured. The admin app keeps
  email and password.
- **Account linking:** keep Better Auth's default `requireLocalEmailVerified: true`. A
  Google sign-in links to a password account with the same email only after that email was
  verified, which comes in step 2. Until then such a sign-in is refused with
  `account_not_linked`, and the consumer app shows "This email already has a password
  account. Sign in with your password." (Better Auth `errorCallbackURL` points at the
  sign-in page.) Linking an unverified account would let someone who signed up first with
  another person's email take over that person's Google sign-in.
- **Issuer hook:** stamp `local:oauth:<providerId>` for social accounts without an issuer,
  the same value migration 0230 used for its backfill. Today it stamps null. That works (the
  unique key is `provider_id, account_id`), but it is inconsistent.
- **Callback:** `https://<web host>/api/auth/callback/google`, registered in the Google
  Cloud Console client.

### 5. Admin app for admins only

- `CloudAccessGate` in `ui/` admits only instance admins when `server.apps` is configured. Others
  get `NoBoardAccessPage` with a link to the consumer app. `local_trusted` setups don't change.
- **The server stays the real guard.** Admin-only routes already use `assertInstanceAdmin`.
  Company routes already check membership, so a consumer user calling the board API only
  reaches their own workspace. No route permissions change in step 1.
- The first admin is still claimed with `POST /bootstrap/claim` on the admin host.

### 6. Moving the Orqestra pages into `web/`

- **Move** `pages/orqestra/*`, `components/orqestra/*`, `lib/orqestra/*` and the missions API
  client to `web/src`, and remove them and their routes from `ui/`.
- **Routes without a company prefix:** `/`, `/work`, `/work/:missionId`, `/discover`, `/team`,
  `/settings`, plus `/sign-in` and `/sign-up`.
- **Workspace context:** a small `WorkspaceProvider` takes the company id from the ensure
  endpoint, replacing `CompanyContext` and the prefix router.
- **Shared code:**
  - **Rewritten small in `web/`:** the API client, `queryKeys` and the toast and theme context.
  - **From the kit:** the primitives and `cn`.
- **Questions and approvals:** `AttentionInteractionResolver` is too coupled to move. `web/`
  gets a small resolver for the two kinds missions use: `ask_user_questions` and
  `request_confirmation`. It uses the same interaction API.
- **New sign-in and sign-up pages** in `web/`: email and password plus "Continue with Google",
  using the Better Auth client.
- **Branding:** "Orqestra" everywhere in `web/` from the start.

## Phase 0 results (2026-12-08)

| Spike | Result |
| --- | --- |
| S1: two apps by host in one Express process | **Pass.** Two Vite servers in middleware mode, each with its own HMR server and port. `localhost` got the web app and `admin.localhost` the admin app: HTML, modules and `/@vite/client` each with its own HMR port. Editing an admin file sent an update only on the admin socket. Note for tests: Node `fetch` drops a custom `Host` header, so host-routing tests use `http.request` or supertest's `.set("Host", …)`. |
| S2: Google sign-in with Better Auth 1.7.16 | **Pass**, faking Google's token endpoint and using the memory adapter. A new Google user is created with a session, and `user.create.after` fires (the workspace hook works for Google sign-ups). A returning Google user signs in to the same account. The issuer stays null with today's hook, which is harmless; amended to stamp `local:oauth:google`. A Google sign-in for an email that has an unverified password account is refused (`account_not_linked`) by Better Auth's default; amended to keep it and show a clear message (see section 4). |
| S3: Tailwind v4 classes and tokens from another package | **Pass** with `@tailwindcss/vite` 4.3.3. `@import` of the kit's token CSS and `@source` on the kit's source folder generated the kit's classes, its `@theme` tokens and arbitrary values, and `@apply` of kit tokens in the app. The kit must be a real workspace package so its own imports (React) resolve. |

## Slices

1. **Spikes (no product code):**
   - S1: two Vite middleware servers by host in one Express process, with HMR working for both.
   - S2: Better Auth with Google against a test client, and the issuer hook for social accounts.
   - S3: Tailwind v4 `@source` across a package, with tokens imported from the kit.
2. **Host routing:** the `server.apps` config, static and dev serving by host, trusted
   origins, and the dev runner. An empty `web/` shows "Hello".
3. **`ui-kit` extraction:** move tokens and primitives, add re-exports in `ui/`, update
   `DESIGN.md`. The admin app must look the same; this is checked with existing UI tests and
   a browser check.
4. **Personal workspace:** the setting, the migration for `personal_owner_user_id`, the
   ensure endpoint, the hook and the sign-up rate limit.
5. **Google sign-in:** the config, linking and the issuer fix.
6. **Consumer app:** sign-in and sign-up pages, `WorkspaceProvider`, the moved Orqestra pages,
   and the small question and approval resolver.
7. **Admin lock and docs:** the admin-only gate, and doc updates (`doc/DEVELOPING.md` dev
   hosts, the deployment docs for `server.apps` and Google, and `DESIGN.md`).

## Tests

- **Server:**
  - **Host routing:** each host gets its app, and an unknown host gets 404.
  - **No `apps` config:** behavior is unchanged.
  - **Ensure endpoint:** creates one workspace, is idempotent, runs concurrently without
    creating duplicates, returns 401 when signed out, and does nothing when the setting is `none`.
  - **Hook:** a failure in the hook doesn't block sign-up.
  - **Google:** with Google configured, the provider is present; the issuer is set for a
    Google account.
- **Admin UI:** a non-admin with a company gets "No access" when `apps` is set.
- **Consumer app** (vitest): sign-in redirects, the workspace loads, the moved pages render,
  and the resolver answers questions.
- **Browser check:** the whole flow on `localhost` and `admin.localhost`: sign up, get a
  workspace, make a request, and confirm the admin app refuses a non-admin.

## Risks

- **Moving tokens** can change how the admin app looks. Slice 3 is pure refactoring with a
  visual check, before anything else depends on it.
- **Merge conflicts** with the rebrand branch (`claude/vigorous-almeida-7301da`), which edits
  `ui/` strings and the Orqestra pages. Merge the rebrand first, then start slice 3.
- **Upstream merges:** the new config is opt-in, and `ui/` keeps its name and paths, so pulling
  upstream Paperclip stays possible.
- **Google verification** applies to the sign-in client only for basic scopes (email,
  profile), so it is quick. Gmail scopes (step 5) need the long review.

## Decisions

1. **Hosts:** `app.<domain>` for the consumer app and `admin.<domain>` for the admin app;
   `localhost` and `admin.localhost` in dev. The domain is configuration and is chosen at
   deployment; the code does not need it. *(decided)*
2. **Shared kit:** move tokens and primitives into `packages/ui-kit` *(decided)*.
3. **Email verification:** require it for password sign-ups before free credits are
   granted. That needs an email sender. Recommended: a provider-neutral mailer (SMTP first)
   in step 2, together with the free grant, so step 1 stays smaller. *(decided)*
4. **Workspace creation:** the ensure endpoint plus a best-effort hook. *(decided)*
5. **The Orqestra pages leave `ui/` completely** *(decided)*.
6. **Order:** merge the rebrand branch before slice 3. *(decided)*
