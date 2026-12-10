# Orqestra SaaS step 3: optional team workspaces

Status: **draft for review, 2026-12-10**. Builds on
[step 1 (accounts)](2026-12-08-orqestra-saas-step1-accounts.md) and
[step 2 (credits)](2026-12-09-orqestra-saas-step2-credits.md).

## Goal

A person works alone in their personal workspace by default. If they want to
work with others, they can create a **team** and invite people to it. Teams are
optional. Nobody is asked to create one, and nothing in the personal flow
changes.

## What exists

| Building block | Today |
| --- | --- |
| Workspaces | A team is a company. A personal workspace is a company with `personal_owner_user_id`. |
| Creating a company | `POST /companies` is for instance admins only. |
| Members | `company_memberships` with roles (owner, admin, member, viewer). `GET/PATCH /companies/:id/members…` |
| Invites | `POST /companies/:id/invites`, `GET /invites/:token`, `POST /invites/:token/accept`, revoke. The admin app has an invite landing page. |
| Consumer app | `web/` knows one workspace: `RequireWorkspace` calls `workspaceApi.ensure` and gives every page the personal workspace. |
| Credits | One balance per company, in the ledger. The check at run start applies to every company on Orqestra's key, but the `canStart` flag the web app reads is true for any non-personal company (`isPersonalWorkspace` in `services/credits.ts`). |
| Own key | `findWorkspaceModelKey` returns a key for personal workspaces only. |

## How a team pays (decided: option A, 2026-12-10)

| Option | How it works | For | Against |
| --- | --- | --- | --- |
| **A. The team has its own balance** (recommended) | The team is a company, so it already has its own ledger. Its runs spend its credits. The creator funds it by moving credits from their personal balance, and later by buying top-ups for the team. It may add its own OpenRouter key, as a personal workspace can. | No new ledger rules. Spending is easy to see per team. Members never spend someone's personal credits. It matches how payments will work (the team owner buys for the team). | Someone must fund the team before work starts. |
| B. The team spends the creator's credits | Runs in the team charge the creator's personal ledger. | Nothing to fund. | Members can drain one person's balance. The ledger then mixes companies. When the creator leaves, the team has no payer. |
| C. Own key only | A team must add its own OpenRouter key. It pays only the run fee. | We have no model cost. | A hard first step for most people, and the run fee still needs a balance. |

**Decision: A, with C as an option inside A.**
- A new team starts at 0 credits. It gets **no signup grant**, so making teams
  does not create free credits.
- The creator can move credits from their personal workspace to the team with
  **Move credits**. This writes two ledger entries in one transaction: a
  `transfer_out` in the personal workspace and a `transfer_in` in the team.
  They share one idempotency key.
- A team owner or admin may add the team's own OpenRouter key. The run fee
  then comes from the team's balance.
- When payments arrive (step 4), a team owner buys top-ups for the team.

## Who may do what in a team

| Action | Owner | Admin | Member | Viewer |
| --- | --- | --- | --- | --- |
| Send requests, approve plans | yes | yes | yes | no |
| See balance and history | yes | yes | yes | yes |
| Invite and remove people, change roles | yes | yes | no | no |
| Add or remove the model key | yes | yes | no | no |
| Move credits into the team | anyone, from their own personal workspace | | | |
| Rename or delete the team | yes | no | no | no |

Only the requester and the team see a request. A request in a team is visible
to all members of that team, as issues are today.

## Design

### Server
1. **Create a team:** `POST /me/workspaces/teams { name }`, for any signed-in
   person when **Teams** is turned on in instance settings (default off). It
   creates a company with the Orqestra defaults, the same as a personal
   workspace (missions, the consumer home, the Designer agent), and it makes the
   creator its owner. It writes no signup grant and logs `team.created`. A
   person may own a limited number of teams (`maxTeamsPerUser`, default 5) so
   free accounts cannot create many teams.
2. **List my workspaces:** `GET /me/workspaces` returns the personal workspace
   first, then every team the person is an active member of, each with kind,
   role and balance.
3. **Credits for teams:**
   - `canStart` must report a team's real balance, so the web app warns
     before work is sent. `isPersonalWorkspace` becomes `isConsumerWorkspace`
     (personal, or created as a team).
   - `findWorkspaceModelKey` accepts teams.
   - Add the ledger kinds `transfer_in` and `transfer_out`.
   - Add `POST /companies/:id/credits/transfers { toCompanyId, amountCredits }`.
     The source must be the actor's own personal workspace. The actor must be
     an active member of the target team. The amount must not exceed the
     balance.
4. **Invites:** reuse the existing invite routes with a consumer-facing landing
   on the web host (`/join/:token`). Accepting needs an account and adds a
   membership with the invited role. The invitee keeps their personal
   workspace.
5. Every new route goes through company access, logs mutations to the
   activity log, and has an OpenAPI entry.

### Consumer app (`web/`)
1. **Workspace switcher** in the frame: "Personal" plus each team, and
   "Create a team" at the bottom. The choice is kept per user (local storage)
   and in the URL (`?w=<prefix>`) so links open the right workspace.
   `RequireWorkspace` provides the selected workspace instead of always the
   personal one.
2. **Create a team:** a small dialog with a name field. Afterwards the person is
   in the new team, with a hint to invite people and add credits.
3. **Team settings:** members and roles, invite by email (copy link for now;
   email delivery comes later), remove a member, model key, credits with
   **Move credits from my workspace**, leave the team, delete the team (owner,
   only when no request is running).
4. **Out of credits** in a team says who can add credits: "Ask a team owner to
   add credits" for members, and **Move credits** for owners and admins.
5. **Join page** `/join/:token`: the team name, who invited you, Join. If the
   person is signed out, it goes through sign-in or sign-up and comes back.

### Admin app
- The workspace directory already shows kind **Team** and the owner.
- Add a member count column and a filter (All, Personal, Team).

## Slices

**As built, slice 1 (2026-12-10):**
- The column `companies.team_creator_user_id` (migration 0528) marks a team.
  `services/consumer-workspace.ts` treats personal workspaces and teams the same
  for Orqestra's key, the credits check (`canStart`), the own key, built-in
  agents and quick replies.
- The settings are `signup.teams` and `signup.maxTeamsPerUser`. Teams are on
  only while personal workspaces are on. The admin app has a **Teams** switch
  under the personal workspace switch.
- `GET /me/workspaces` returns `{ workspaces, canCreateTeam, maxTeamsPerUser }`
  without balances. The switcher reads each balance from the credits summary.
- A per-user advisory lock enforces the team limit.

**As built, slice 2 (2026-12-10):**
- `POST /companies/:id/credits/transfers { toCompanyId, amountCredits, requestId }`.
  `:id` must be the caller's own personal workspace, and the target must be a
  team they are an active member of. Other targets answer 404. The same
  `requestId` never moves credits twice.
- Migration 0529 widens the ledger kind check, `NOT VALID`, to add
  `transfer_out` and `transfer_in`.
- A transaction lock on the source workspace serializes the balance check. A
  test shows that three moves of 60 from 100 at once move only 60.

**As built, slice 3 (2026-12-10):** `RequireWorkspace` opens the workspace named
by the link's `?w=` prefix, else the last choice on the device (local
storage), else the personal workspace. The menu is hidden for someone who works
alone and cannot create a team.

**As built, slice 4 (2026-12-10):**
- Joining uses the existing invite routes: `POST /companies/:id/invites` with
  `allowedJoinTypes: "human"` and `humanRole`, `GET /invites/:token`, and
  `POST /invites/:token/accept`. A person's join from an invite is approved by
  the invite itself. The consumer link is `/join/:token`.
- The company member routes need `users:manage_permissions`, which admins lack.
  Teams therefore get their own routes under `/me/workspaces/:companyId`:
  `members`, a role change (`PATCH members/:memberId`), `members/:memberId/remove`
  and `leave`. They follow the table above and answer 404 for anything that is
  not the caller's team. A role change resets the person's permissions to the
  role's defaults. The last owner cannot step down, be removed or leave
  (`last_owner`, `transfer_ownership_first`).
- Settings in a team shows **Members** (owners and admins manage people and
  create invite links), **Move credits** under Credits, and the model key only
  to owners and admins.
- Deleting a team: see below.

**As built, slice 5 (2026-12-10):** in a team, the out-of-credits notice says
that anyone in the team can move credits in, and links to Move credits. The
admin directory has three kinds (personal, team, and company for one an admin
created), a member count, and a filter by kind. `doc/DEPLOYMENT-MODES.md`
explains how to turn teams on.

1. **Teams on the server:** the setting, `POST /workspaces/teams`, `GET /workspaces`, the credits check and own key for teams, and tests.
2. **Moving credits:** the ledger kinds, the transfer route, and tests, including a concurrent double-spend test.
3. **Switcher and create:** the workspace switcher, Create a team, and selection in the URL.
4. **Members and invites:** team settings, invites, the join page and roles.
5. **Polish and docs:** team out-of-credits copy, the admin directory columns, `doc/CREDITS.md` and `doc/DEPLOYMENT-MODES.md`.

## Decisions (2026-12-10)

1. Payment: option A. Each team has its own balance.
2. A new team starts at 0 credits, with no starting grant.
3. Invites: copy a link for now. Email comes with email delivery.
4. An owner can leave a team only after handing ownership to another member.
5. (Changed after slice 5.) No credits move between workspaces. A team is topped
   up on its own (an admin's **Adjust credits** until payments arrive), and a
   deleted team's credits are not refunded. Slice 2's **Move credits** and
   `POST /companies/:id/credits/transfers` were removed. The `transfer_out` and
   `transfer_in` kinds and migration 0529 stay so earlier entries still read.

## Out of scope

Payments, team plans and seats (step 4). SSO or domain-based joining. Moving
requests between workspaces.

**As built, deleting a team (2026-12-10):** only an owner can delete a team, in
Settings → Members, after a confirmation. `POST /me/workspaces/:companyId/delete`
archives the company rather than erasing it, so its requests and ledger stay
for admins. It answers 409 `team_busy` while a run is queued or running. Credits
left in the team stay with it and move to no one (decided 2026-12-10). A deleted team leaves every
member's list and no longer counts toward the creator's team limit. Logged as
`team.deleted`.
