# Orqestra Admin Console

Status: draft plan, 2026-12-13. Nothing in this plan is built yet.

Parent plans: `2026-12-08-orqestra-saas.md` (the `ui/` app becomes the admin app),
`…-step2-credits.md` (credits ledger, Adjust credits), `…-step3-teams.md` (team
workspaces, workspace directory), `…-step4-payments.md` (Razorpay orders, refunds,
flagged events).

## 1. Goal

Instance admins get one operations console for the whole platform: people,
workspaces, requests, AI workforce, runs, money, models, audit, health and flags.

Rules for every screen:

- Show real data only. A number with no source is not shown. A section with no
  data source says so ("Not recorded yet") instead of showing a placeholder.
- The prototype, if any, labels every simulated value as sample data.
- Keep the existing auth, business logic and control-plane invariants (AGENTS.md §5).
- Never show secrets, keys, passwords or credentials. Show only "set / not set",
  the last 4 characters where the provider already exposes them, and rotation dates.
- Conversation, document and file contents are not admin data. Admin screens show
  operational metadata. Content access needs its own permission and is audited.

## 2. What exists today (audit, 2026-12-13)

### Admin app

- `ui/` is the admin app when the server reports `adminApp` (`server/src/routes/health.ts:260`).
  `CloudAccessGate` (`ui/src/components/CloudAccessGate.tsx:196`) admits instance
  admins only. The server checks access on every route.
- `ui/src/pages/AdminHome.tsx` (428 lines) is one page with four tabs:
  - **Workspaces:** directory (`GET /instance/workspaces`) with an Adjust credits dialog.
  - **Orders:** flagged payment events, credit plans, credit orders with refund.
  - **Settings:** `InstanceGeneralSettings`.
  - **Experimental:** `InstanceExperimentalSettings` (boolean flags).
- UI kit: Radix primitives, `Sidebar*`, `PageTabBar`, `FilterBar`, `EmptyState`,
  `MetricCard`, `StatusBadge`, `ActivityCharts` (hand-built). There is no shared
  data table, no chart library and no date-range picker.

### Admin APIs (all need instance admin)

| Route | Logged |
|---|---|
| `GET /instance/workspaces` | read |
| `POST /companies/:id/credits/adjustments` | yes |
| `GET /instance/billing`, `/instance/credit-orders`, `/instance/credit-subscriptions`, `/instance/payment-events/flagged` | read |
| `POST /instance/credit-orders/:id/refund` | yes |
| `GET/PATCH /instance/settings{,/general,/experimental}` | yes, one row per company |
| `GET/POST/DELETE /instance/task-drain` | yes |
| `GET /admin/users`, `POST /admin/users/:id/{promote,demote}-instance-admin`, `GET/PUT /admin/users/:id/company-access` | **no** (gap) |
| `GET /instance/model-prices/openrouter`, `POST …/refresh` | refresh yes |
| `GET /instance/server-metrics` (env `PAPERCLIP_SERVER_METRICS`) | read |
| `GET /instance/scheduler-heartbeats`, database backups | read |

### Permission model

- One instance role: `instance_admin` (`instance_user_roles`, `packages/shared/src/constants.ts:1212`).
- No finance, support, operations or read-only roles. No instance permission keys.
- Company permissions (`principal_permission_grants`) are company-scoped only.

### Data sources (tables in `packages/db/src/schema/`)

| Area | Real source | Not stored |
|---|---|---|
| Users | `user.created_at`; `session` (created, ip, user agent); `account.provider_id` | status/ban; last active; login and sign-up events |
| Workspaces | `companies` (status, pause, budget), `company_memberships` | `kind` column (inferred from `personal_owner_user_id` / `team_creator_user_id`) |
| Requests | `missions` (phase, approved/launched/completed/cancelled at, budgets), `mission_nodes`, `mission_proposals`, `issues`, `approvals`, `issue_work_products`, `documents` | — |
| Runs | `heartbeat_runs` (status, error_code, started/finished, usage_json), `heartbeat_run_events`, `agent_wakeup_requests` | — |
| AI cost | `cost_events` (provider, model, tokens, cost, company/agent/run/project/user), `platform_inference_calls`, budgets and reservations, `model_price_snapshots` | provider latency |
| Workforce | `agents` (role, status, lifecycle, adapter, model in `adapter_config`, budgets) | — |
| Billing | `payment_orders`, `payment_events`, `credit_subscriptions`, `credit_plan_charges`, `credit_ledger_entries` | plans and packs are config, not tables; invoices |
| Audit | `activity_log` (company-scoped, `company_id` NOT NULL), `tool_access_audit_events`, `secret_access_events` | instance-level audit; retention job |
| Integrations | `tool_connections`, `connection_grants`, webhook and event delivery tables, `agent_api_keys`, `board_api_keys`, rate-limit counters | — |
| Notifications | `email_sends` (outcome), announcements | notification tables, templates, preferences |
| Health | `controller_instances` (worker leases), `plugin_job_runs`, health and ready routes, in-memory server metrics | request latency and error history |

## 3. Module map

Legend: **Real** = backed by existing tables, needs a read API. **Gap** = needs new
storage or a new backend capability first. **Later** = out of scope until a gap closes.

| # | Module | Status | Source / gap |
|---|---|---|---|
| 1 | Overview: business | Real except DAU/WAU/MAU | users, companies, missions, runs, orders, ledger. Active users need §4.3 |
| 1 | Overview: AI | Real | `heartbeat_runs` (running, queued, failed, duration), `cost_events` (tokens, cost by model/provider/user/workspace) |
| 1 | Overview: health | Partly real | health route, DB check, worker leases, job runs. History needs §4.6 |
| 2 | Users | Real reads; suspend is a gap | profile tabs from user, memberships, missions, runs, orders, ledger, cost. Suspend needs §4.2 |
| 3 | Workspaces | Real | extend `GET /instance/workspaces`; add detail page; suspend uses `companies.status=paused` through a new admin route |
| 4 | Projects & work | Real, read-only | missions, proposals, nodes, issues, approvals, work products. No state changes from the console |
| 5 | AI workforce | Real reads | agents across companies; platform defaults already live in credits `platformModels` and mission settings |
| 6 | Run monitoring | Real | `heartbeat_runs` + events + `cost_events`. Cancel/retry reuse existing run routes behind a new admin permission; logs are redacted already |
| 7 | Orders & billing | Real | existing billing routes plus order and subscription detail; revenue from paid orders minus refunds. Invoices: Later |
| 8 | Providers & models | Real | credits `platformModels`, OpenRouter price snapshots, `cost_events` by provider; key status only (set / not set) |
| 9 | Usage & cost | Real | `cost_events` grouped by user, workspace, project, agent, model, provider, date |
| 10 | Audit | Gap | `activity_log` is per company; instance actions are copied per company. Needs §4.1 |
| 11 | Approvals & safety | Partly real | flagged payment events, budget incidents, failed runs, pending approvals. User reports and policy flags: Later |
| 12 | Integrations & API | Real reads | connections, delivery failures, API keys (metadata only), rate-limit counters |
| 13 | Notifications | Gap | only `email_sends` and announcements exist. Templates and preferences: Later |
| 14 | Analytics & reports | Real for most | acquisition, completion, run success, revenue, AI cost, margin (revenue − platform cost). Retention and activation need §4.3. CSV export |
| 15 | System health | Partly real | current state is real; trends need §4.6 |
| 16 | Feature flags | Real today, gap for rollout | catalog + experimental settings. Change history needs §4.1. Rollout and targeting: Later |
| 17 | Roles & permissions | Gap | needs §4.4 before any non-super-admin role exists |
| 18 | UI shell | New | §5 |

## 4. Backend gaps, in build order

### 4.1 Instance audit log

- New table `instance_audit_events`: id, actor type and id, action, target type
  and id, optional company id, outcome (`succeeded` / `refused` / `failed`),
  metadata (no secrets, no content), request id, ip and user agent hash, created at.
- Instance-wide changes write one row here instead of one row per company.
  Company activity keeps its own log.
- Log the routes that log nothing today: promote / demote admin, company-access
  changes, admin reads of sensitive content (§6).
- Add the table to `rules/company-scope-exceptions.mdc` with the reason.
- Retention: a setting (default 400 days) and a sleep-aware cleanup job.

### 4.2 Account suspension

- Add `suspended_at`, `suspended_by_user_id`, `suspension_reason` to `user`.
- A suspended user's sessions are revoked and new sign-ins are refused with a plain message.
- Workspace suspension reuses `companies.status = paused` with a new pause
  reason `admin`, through a new instance route. Running work stops through the
  existing pause path.
- Both actions need a confirmation dialog, a reason, and an audit row.

### 4.3 Activity signals

- Record sign-up and sign-in as audit events (§4.1) from better-auth hooks.
- Add `user.last_active_at`, updated at most once per hour per user from
  authenticated requests. DAU/WAU/MAU, activation and retention read this and
  the sign-in events. Until it exists, those cards say "Not recorded yet".

### 4.4 Admin roles and permissions

- Extend `INSTANCE_USER_ROLES` with `platform_admin`, `operations_admin`,
  `finance_admin`, `support_admin`, `analyst`. `instance_admin` stays as Super Admin.
- Instance permission keys, for example: `admin.users.read`, `admin.users.suspend`,
  `admin.roles.manage`, `admin.workspaces.suspend`, `admin.billing.read`,
  `admin.billing.refund`, `admin.runs.read`, `admin.runs.control`,
  `admin.models.manage`, `admin.settings.manage`, `admin.flags.manage`,
  `admin.audit.read`, `admin.content.read`, `admin.reports.export`.
- A fixed role-to-permission map in `packages/shared`. One server helper
  `assertInstancePermission(req, key)`; `assertInstanceAdmin` stays for Super Admin only.
- `CloudAccessGate` admits any admin role; each screen and action checks its key.
- Examples from the brief: Finance can read and refund billing but not manage
  models or keys. Support reads account metadata but not content. Analyst reads
  analytics only.

### 4.5 Read APIs

All under `/api/instance/admin/*`, read-only, paged, filterable, each checked by
an instance permission. Aggregations are bounded by a date range (default 30 days)
and computed in SQL, not in memory.

- `overview?from&to` — business, AI and health cards with the previous period for trends.
- `users`, `users/:id` (+ workspaces, requests, runs, orders, usage, security, audit).
- `workspaces`, `workspaces/:id`.
- `requests`, `requests/:id` (timeline of phases, proposals, nodes, approvals).
- `agents`.
- `runs?status&company&agent&model&from&to`, `runs/:id` (events, cost, redacted error).
- `usage?groupBy=user|workspace|project|agent|model|provider&from&to`.
- `audit?actor&action&target&outcome&from&to`.
- `integrations`, `deliveries?status=failed`, `api-keys` (metadata only).
- `reports/:name.csv` behind `admin.reports.export`.

### 4.6 Health history

- A sampler stores a small health sample at most every 5 minutes per server
  process: DB round-trip, queued and running runs, live servers, and the
  signed-in API requests and 5xx responses counted in memory since the last one.
- Sampling is activity-driven: a finished signed-in request starts a sample when
  one is due. A timer would keep an idle instance and its database awake
  (`rules/sleep-aware-background-work.mdc`), so idle time is a gap in the charts.
- Keep 30 days. Trend charts read it; current state reads live checks.

### 4.7 Later (not in the first release)

Notification templates and preferences, flag rollout percentages and targeting,
invoices, policy-violation detection. Each needs its own design.

User-reported issues are built: see `2026-12-14-orqestra-problem-reports.md`.

## 5. UI plan

- New admin shell in `ui/`: persistent left navigation grouped as
  Overview · People (Users, Workspaces, Roles) · Work (Requests, AI workforce, Runs) ·
  Money (Orders & billing, Usage & cost) · Platform (Models, Integrations,
  Notifications, Feature flags, Health) · Governance (Audit, Approvals & safety, Reports).
  Items the viewer has no permission for are hidden.
- `AdminHome` tabs move into these sections. Existing components (directory,
  orders, refunds, settings, flags) are reused, not rewritten.
- New shared pieces in the kit, token-only per DESIGN.md:
  - `DataTable`: sort, filter chips, search, column visibility, paging, row link,
    row action menu, sticky header, compact density.
  - `DateRangePicker` with presets (today, 7d, 30d, 90d, custom).
  - Chart primitives (line, bar, stacked bar, sparkline) on `--chart-1..5`;
    choose one small library or extend `ActivityCharts`.
  - `ResourceHeader` (title, ID in monospace, status, actions) and `DetailTabs`.
- Every collection has loading, empty (says what to do first), error (says what
  to do) and success states. Destructive actions use `AlertDialog` with the target
  named and a reason field.
- IDs, money and timestamps use monospace and shared formatters.

## 6. Privacy and safety

- Admin screens never return message bodies, document contents, file contents,
  prompts or model outputs. Run detail shows status, timing, cost, tool names and
  redacted errors.
- `admin.content.read` unlocks a "View content" action on a single resource. Each
  use writes an audit row with the reason the admin typed.
- Keys and credentials: state only (set, last rotated, expires). Never the value.
- Audit metadata is filtered through the existing redaction helpers before storage.
- Exports include metadata only and are audited.

## 7. Phases

1. **Foundation:** instance audit log (§4.1), admin roles and permissions (§4.4),
   admin shell with navigation, `DataTable`, `DateRangePicker`, charts. Move the
   four existing tabs into the shell unchanged.
2. **People and workspaces:** users and workspaces lists and detail pages,
   suspension (§4.2), role management, activity signals (§4.3).
3. **Work and runs:** requests, AI workforce, run monitoring with cancel and retry.
4. **Money and models:** orders and billing detail, usage and cost analytics,
   providers and models.
5. **Overview, health and reports:** overview dashboard, health history (§4.6),
   integrations, approvals and safety, reports with export.
6. **Later items** from §4.7, each with its own plan.

Each phase ships as its own pull request with tests (route permission tests for
every new route, a red-green test for each gap fix, UI tests for each screen) and
updates `rules/company-scope-exceptions.mdc` for every new instance-wide entity.

## 8. Open decisions

1. Chart library: add a small dependency or extend `ActivityCharts`?
2. Should `instance_admin` be renamed in the UI to "Super Admin" only, or migrated?
3. Default audit retention (proposed 400 days) and health sample retention (30 days).
4. Should suspension of a user also pause their personal workspace?
5. Is CSV enough for exports, or are scheduled reports needed?
