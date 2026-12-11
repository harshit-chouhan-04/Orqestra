# Deployment Modes

Status: Canonical deployment and auth mode model  
Date: 2026-02-23

### Paperclip Cloud sign-in

Cloud-managed instances use Cloud for human sign-in. The instance `/auth`
route waits for deployment metadata before rendering; it never renders the
email/password form when health identifies a Cloud-managed instance. A missing
instance session returns through Cloud's `/v1/stacks/:slug/entry-redirect`.
Cloud renews the tenant session from the existing Cloud session, or sends the
user through its sign-in flow. The original tenant path, query, and fragment
travel as `returnTo` so the user returns to the same task.

Both the Cloud origin and stack slug come from the server's health metadata
(`PAPERCLIP_CLOUD_API_ORIGIN` and `PAPERCLIP_STACK_SLUG`). Do not infer the
environment from the browser hostname or hardcode staging/production domains.
Missing configuration shows an unavailable state. An automatic recovery attempt
is limited per browser tab until a session is verified, with a five-minute
expiry and an explicit retry link if recovery fails. Network/server failures
show an error rather than treating the user as signed out.

Self-hosted authenticated instances retain their instance sign-in form, and
`local_trusted` instances retain their normal access path.

The account create hook keeps `local:credential` on new email/password accounts
so a surviving Better Auth 1.7.2 process can still sign those users in during an
upgrade. This internal field is not client input. Better Auth 1.7.16 still owns
account lookup and the unique `(provider_id, account_id)` key. Existing NULL
issuer rows remain readable by the new version. Cloud workspace handoff creates
users and sessions without account rows. No social provider is configured here;
other providers retain their trusted internal issuer, or NULL when absent. This
bridge does not claim old-reader compatibility for those unconfigured providers.

Cloud stack Admins can change experimental settings on their dedicated instance.
This permission comes from the current trusted Cloud stack role and does not
grant other instance-admin powers. Members, Support users, and agents cannot
change experiments. Operator-hidden settings and Cloud-managed feature values
remain protected. Staging allows saved overrides for its editable experiments;
production retains its managed feature policy.

## 1. Purpose

Paperclip supports two runtime modes:

1. `local_trusted`
2. `authenticated`

`authenticated` supports two exposure policies:

1. `private`
2. `public`

This keeps one authenticated auth stack while still separating low-friction private-network defaults from internet-facing hardening requirements.

Paperclip now treats **bind** as a separate concern from auth:

- auth model: `local_trusted` vs `authenticated`, plus `private/public`
- reachability model: `server.bind = loopback | lan | tailnet | custom`

## 2. Canonical Model

| Runtime Mode | Exposure | Human auth | Primary use |
|---|---|---|---|
| `local_trusted` | n/a | No login required | Single-operator local machine workflow |
| `authenticated` | `private` | Login required | Private-network access (for example Tailscale/VPN/LAN) |
| `authenticated` | `public` | Login required | Internet-facing/cloud deployment |

## Reachability Model

| Bind | Meaning | Typical use |
|---|---|---|
| `loopback` | Listen on localhost only | default local usage, reverse-proxy deployments |
| `lan` | Listen on all interfaces (`0.0.0.0`) | LAN/VPN/private-network access |
| `tailnet` | Listen on a detected Tailscale IP | Tailscale-only access |
| `custom` | Listen on an explicit host/IP | advanced interface-specific setups |

## 3. Security Policy

## `local_trusted`

- loopback-only host binding
- no human login flow
- optimized for fastest local startup
- implicit board access belongs to the operator's own local processes. On Linux and macOS, a request that comes from inside an agent run's process tree receives no implicit board access and must authenticate with the run's own credentials. On Linux, a request whose process the server cannot inspect receives implicit board access only when every same-user process that the server cannot inspect has a readable operator parent chain outside any agent run. Requests over IPv4 and IPv6 loopback are covered. If the platform has no process inspection, or `/proc/net/tcp` and `/proc/net/tcp6` cannot be read, the server keeps the previous behavior and logs a warning. Other platforms keep the previous behavior.

## `authenticated + private`

- login required
- low-friction URL handling (`auto` base URL mode)
- private-host trust policy required
- Better Auth request rate limiting is off by default for private mode to keep local/LAN repair loops from locking out the operator; set `PAPERCLIP_AUTH_RATE_LIMIT_ENABLED=true` to opt in
- bind can be `loopback`, `lan`, `tailnet`, or `custom`

## `authenticated + public`

- login required
- explicit public URL required
- stricter deployment checks and failures in doctor
- Better Auth request rate limiting is on by default; set `PAPERCLIP_AUTH_RATE_LIMIT_ENABLED=false` only when an explicit front-door limiter covers the deployment
- while rate limiting is on, email sign-ups are also limited per client address per hour (default 10); set `PAPERCLIP_AUTH_SIGNUPS_PER_HOUR` to change it, or `0` to keep only Better Auth's own burst limit
- recommended bind is `loopback` behind a reverse proxy; direct `lan/custom` is advanced
- local stdio MCP runtime slots fail closed by default; set `PAPERCLIP_TRUSTED_MCP_RUNTIME_HOST` only when a trusted worker/runtime host is configured to supervise those processes. Remote HTTP MCP remains the preferred public-hosted path.

### Google sign-in (authenticated modes)

Google sign-in is off until both of these are set (the environment wins over
`auth.socialProviders.google.{clientId, clientSecret}` in the config file;
prefer the environment for the secret):

- `PAPERCLIP_AUTH_GOOGLE_CLIENT_ID`
- `PAPERCLIP_AUTH_GOOGLE_CLIENT_SECRET`

In the Google Cloud Console client, register
`https://<app host>/api/auth/callback/google` as an authorized redirect URI for
each host people sign in on. `GET /api/auth/sign-in-options` tells the sign-in
pages whether to show the Google button. A Google sign-in for an email that
already has a password account is refused with `account_not_linked` until that
email is verified, so nobody can claim another person's email first and take
over their Google sign-in.

### Consumer and admin apps (authenticated modes)

To serve Orqestra to the public, give the consumer app and the admin app their
own host names, in the config file or the environment (the environment wins):

```json
{ "server": { "apps": {
  "web": { "hostnames": ["orqestra.example.com"] },
  "admin": { "hostnames": ["admin.orqestra.example.com"] }
} } }
```

- `PAPERCLIP_WEB_HOSTNAMES` and `PAPERCLIP_ADMIN_HOSTNAMES` take comma-separated
  lists. A host may not be in both. Both lists join `allowedHostnames` and the
  auth trusted origins.
- Point both names at the server (or the reverse proxy in front of it). `/api`
  answers on every host; UI pages answer only on a listed host.
- The admin app then admits instance administrators only. Anyone else who signs
  in there gets a page that links to the first web host name. Claim the first
  admin on the admin host, as before.
- The admin host opens on the admin home (`/admin`), not the onboarding wizard:
  every workspace with its owner, request count and credit balance, **Adjust
  credits**, and the instance settings. An admin needs no organization or agents
  of their own. A workspace name links to its board when the admin is a member.
- In Instance settings, turn on **Personal workspace for every sign-up** so each
  new account gets its own workspace on its first visit, and turn on Missions
  and Orqestra in Experimental.
- To let people work together, also turn on **Teams** (under the personal
  workspace switch). A person can then create a team from the workspace menu in
  the top bar and invite people with a link (`https://<web host>/join/<token>`).
  A team has its own credit balance, which its owners and admins buy credits for
  (below), or which you top up with **Adjust credits** on the admin home. Teams
  are optional; people who work alone see no change.
- For Google sign-in, register the callback for each host people sign in on,
  at least `https://<web host>/api/auth/callback/google`.

Without web host names, the board UI is served on every host and the admin-only
rule does not apply.

#### Credits and Orqestra's key

To let personal workspaces and teams run on your OpenRouter account and pay in credits:

- Give the server the key in `PAPERCLIP_PLATFORM_OPENROUTER_API_KEY`, or put it in a
  file and name the file in `PAPERCLIP_PLATFORM_OPENROUTER_API_KEY_FILE`. The key never
  goes into instance settings, and runs never see it.
- `PAPERCLIP_PLATFORM_OPENROUTER_BASE_URL` changes the upstream (default
  `https://openrouter.ai/api/v1`), for example to test against a stub.
- In Instance settings → Credits, turn credits on and list the models allowed on the
  key. Set the markup, the value of a credit and the starting grant to match your
  pricing; Core hard-codes none of them.

Without the key or with credits off, personal workspaces and teams need their own AI connection,
as before. See [CREDITS.md](CREDITS.md).

#### Letting people buy credits

To sell credit packs (Razorpay is the first provider):

- Set `PAPERCLIP_PAYMENTS_PROVIDER=razorpay`, and give the server
  `PAPERCLIP_RAZORPAY_KEY_ID`, `PAPERCLIP_RAZORPAY_KEY_SECRET` and
  `PAPERCLIP_RAZORPAY_WEBHOOK_SECRET`. Each also has a `_FILE` form that names a file
  holding the value. Only the key id reaches the browser. Use Razorpay's test-mode
  keys until you go live.
- In the Razorpay dashboard, add a webhook to
  `https://<web host>/api/payments/webhooks/razorpay` with the same webhook secret, for
  the events `payment.captured`, `order.paid`, `payment.failed`, `refund.processed` and
  `refund.failed`,
  and for monthly plans also `subscription.activated`, `subscription.charged`,
  `subscription.pending`, `subscription.halted`, `subscription.cancelled` and
  `subscription.completed`.
- In Instance settings → **Buying credits**, add the packs: an id, a name, a price in
  rupees and the credits it adds. The section says whether a provider is configured.
- For monthly plans, first create each plan in the Razorpay dashboard (monthly, same
  price), then add it under **Monthly plans** with its Razorpay plan id. A payment whose
  amount differs from the plan's price adds no credits.
- `PAPERCLIP_RAZORPAY_BASE_URL` changes the API address, for example to test against a stub.

Without a provider, the packs are not offered and people are told to ask their
administrator, as before.

### Paperclip Cloud warm-pool identity

A Cloud-managed warm-pool process initially boots under a `pool-*` origin. It
receives only Cloud's public verification set in
`PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS`. Before Cloud activates a claimed stack,
the existing server-to-server health request carries a short-lived Ed25519 JWS
that binds the immutable `PAPERCLIP_CLOUD_STACK_ID`, pool claim, previous
origin, canonical HTTPS origin, and slug. Paperclip verifies and persists that
one-time assertion, updates its live public/API URL provider, and acknowledges
the exact origin in `/api/health` before the first user request is admitted.

The Harness signing private key is never present in Paperclip, browsers, or
other tenant stacks. A different claim or destination cannot replace the
persisted identity. On restart, the durable identity is loaded before auth,
routes, and child-runtime configuration, even when provider variables are
temporarily stale. Self-hosted deployments continue to use their configured
`PAPERCLIP_PUBLIC_URL` and do not participate in this protocol.

## 4. Onboarding UX Contract

Default onboarding remains interactive and flagless:

```sh
pnpm paperclipai onboard
```

Server prompt behavior:

1. quickstart `--yes` defaults to `server.bind=loopback` and therefore `local_trusted/private`
2. advanced server setup asks reachability first:
- `Trusted local` → `bind=loopback`, `local_trusted/private`
- `Private network` → `bind=lan`, `authenticated/private`
- `Tailnet` → `bind=tailnet`, `authenticated/private`
- `Custom` → manual mode/exposure/host entry
3. raw host entry is only required for the `Custom` path
4. explicit public URL is only required for `authenticated + public`

Examples:

```sh
pnpm paperclipai onboard --yes
npx paperclipai onboard --yes --bind lan
npx paperclipai run --bind tailnet
```

`configure --section server` follows the same interactive behavior.

## 5. Doctor UX Contract

Default doctor remains flagless:

```sh
pnpm paperclipai doctor
```

Doctor reads configured mode/exposure and applies mode-aware checks. Optional override flags are secondary.

## 6. Board/User Integration Contract

Board identity must be represented by a real DB user principal for user-based features to work consistently.

Required integration points:

- real user row in `authUsers` for Board identity
- `instance_user_roles` entry for Board admin authority
- `company_memberships` integration for user-level task assignment and access

This is required because user assignment paths validate active membership for `assigneeUserId`.

## 7. Local Trusted -> Authenticated Claim Flow

When running `authenticated` mode, if the only instance admin is `local-board`, Paperclip emits a startup warning with a one-time high-entropy claim URL.

- URL format: `/board-claim/<token>?code=<code>`
- intended use: signed-in human claims board ownership
- claim action:
  - promotes current signed-in user to `instance_admin`
  - demotes `local-board` admin role
  - ensures active owner membership for the claiming user across existing companies

This prevents lockout when a user migrates from long-running local trusted usage to authenticated mode.

## 8. First Admin Setup For Fresh Authenticated Installs

Fresh authenticated installs start in `bootstrap_pending` until the first
`instance_admin` exists.

For `authenticated/private`, Paperclip supports a browser-first setup path:

1. open the Paperclip URL from the private network or appliance UI
2. sign in or create a Paperclip account
3. choose `Claim this instance` on the setup screen

That browser claim promotes the signed-in session user to the first instance
admin and then falls through to normal onboarding. The endpoint is available
only to real browser session actors in `authenticated/private`; unauthenticated
requests, agent keys, board API keys, and local implicit board actors are
rejected.

This is intentionally a first-claim bootstrap contract: before an instance
admin exists, the first authenticated browser session that completes the claim
wins. Operators must keep a `bootstrap_pending` private deployment on a trusted
network and complete setup before admitting untrusted users. This behavior is
not an account-recovery or public-deployment mechanism.

The CLI fallback remains supported in all authenticated setup states:

```sh
pnpm paperclipai auth bootstrap-ceo
```

That command prints a one-time first-admin invite URL. Browser claim and
bootstrap invite acceptance share the same first-admin transaction, so whichever
path wins first makes later attempts return a conflict.

For `authenticated/public`, browser first-admin claim is intentionally disabled.
Public deployments must use the high-entropy bootstrap invite path unless a
future public-hosted setup design explicitly changes this policy.

## 9. Current Code Reality (As Of 2026-02-23)

- runtime values are `local_trusted | authenticated`
- `authenticated` uses Better Auth sessions and bootstrap invite flow
- `local_trusted` ensures a real local Board user principal in `authUsers` with `instance_user_roles` admin access
- company creation ensures creator membership in `company_memberships` so user assignment/access flows remain consistent

## 10. Naming and Compatibility Policy

- canonical naming is `local_trusted` and `authenticated` with `private/public` exposure
- no long-term compatibility alias layer for discarded naming variants

## 11. Relationship to Other Docs

- implementation plan: `doc/plans/2026-02-23-deployment-auth-mode-consolidation.md`
- operator workflows: `doc/DEVELOPING.md` and `doc/CLI.md`
- invite/join state map: `doc/spec/invite-flow.md`
