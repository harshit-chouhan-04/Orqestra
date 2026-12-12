# Orqestra Missions M4: fewer clicks, better inputs

Status: decisions approved by the board on 2026-12-11, all five as
recommended. Phase 0 spikes done on 2026-12-11 (see "Phase 0 results"); they
amend decisions 1, 5 and 7. Slices 2 (list digest and paging), 3 (server
drafts), 4 (one team approval), 5 (launch into an existing project), 6
(files on a request) and 7 (docs and e2e) are built; see "Implementation
notes".
Builds on M1, M2 and M3 (`doc/plans/2026-12-08-orqestra-missions-m3.md`, open
as harshit-chouhan-04/Orqestra#12). M4 starts after M3 is merged.

M3 lets a mission change course. M4 removes the friction around a mission:

1. **One approval for several hires.** A launch that hires four roles asks the
   board once, not four times.
2. **Launch into an existing project.** A mission can do its work in a project
   that already exists, with its own budget inside that project.
3. **Attachments on a request.** A person can add files to a request, and the
   Strategist reads them while it plans.
4. **A status summary in the list.** My Work shows every request's status,
   progress and spend from one list call.
5. **Drafts on the server.** A draft started on a phone is there on the laptop.

M4 stays behind `enableMissions`, and the Orqestra pages behind
`enableOrqestraHome`. Each decision names the existing mechanism it uses.

## Before Phase 0

Run one mission end to end with a real model on the M3 code: plan, launch,
staff, execute, a change request, and a follow-up round. No mission has passed
planning outside tests, and the M3 Strategist instructions have not run against
a model. Record the result in "Implementation notes" of the M3 plan.

## What exists today

| Item | Today | Gap |
| --- | --- | --- |
| Hires | `advanceHiredRole` (`application/staffing.ts`) hires one role at a time. When `requireBoardApprovalForNewAgents` is on, `hireMissionAgent` (`adapters/platform.ts`) creates one `hire_agent` approval per role. `settleApproval` reads each role's `hireApprovalId`. | No approval covers several agents. `hireApprovalService.decide` reads one `payload.agentId`. |
| Existing project | Create accepts `project: {mode: "attach"}` and sets `projectMode = "attached"` with no budget policy. Launch refuses with `mission_launch_attached_project`. Neither UI offers attach. | Launch would overwrite the owner's project budget (`upsertPolicy` replaces the amount). Planning spend counts the whole project's earlier spend. |
| Attachments | Issues take files (`POST /issues/:id/attachments`, 10 MB, type allowlist). Agents read them with their run token. | Missions have no attachments. Create starts planning at once, so files uploaded after create can miss the first step. |
| List | `GET /missions` returns `MissionSummary` (no status, progress or spend), the newest 100, no paging. | Every `RequestCard` fetches the full `MissionView` (about 15–25 queries each). My Work makes one such call per card. |
| Drafts | `web/src/lib/drafts.ts` keeps drafts in `localStorage`, per device. | No server drafts. No table to reuse. |

## Locked decisions

### One approval for several hires

1. **A new approval type, `hire_agents`, owned by agent lifecycle.** Its payload
   lists the agents: `{missionId, agents: [{agentId, name, role, title,
   capabilities, adapterType, budgetMonthlyCents}]}`. Deciding it approves or
   declines every agent in one transaction, with the same effects as
   `hire_agent` for each one (activate, set the agent budget). The decision
   code lives in `server/src/modules/agent-lifecycle`, next to `hire_agent`.
   (Amended by S15: today's per-agent decision opens its own transaction, so
   its body moves into a function that runs inside a given transaction, and
   both `hire_agent` and `hire_agents` call it.)
2. **Missions ask once per staffing pass.** When staffing finds roles to hire
   (at launch, and when a revision is applied), it creates every agent as
   `pending_approval` and one `hire_agents` approval, in one transaction. Each
   role row stores the same `hireApprovalId`. `settleApproval` does not change:
   it already reads each row's approval. Missions use `hire_agents` even for one
   role, so a mission has one approval path. Other hire flows keep `hire_agent`.
3. **All or nothing.** The board approves or declines the whole team. To drop one
   role, the board declines and asks for changes (M3). Per-agent choices inside
   one approval are not in M4.
4. **Both UIs show the team.** The admin Approvals page renders the agent list
   and links to the mission. The Orqestra request page shows one "Approve the
   team" decision with the members listed, in place of one button per role.

### Launch into an existing project

5. **Launch adds to the project budget, never replaces it.** For an attached
   project, launch raises the project's lifetime hard stop by the mission's
   execution budget: new amount = max(current amount, whole-cent project
   spend) + execution budget, or spend + budget when the project has no policy.
   (Amended by S17: current + budget leaves an overspent project paused.) Today launch overwrites the
   amount, which is why M2 blocked attach. The change is logged as a budget
   change on the project and names the mission.
6. **Only someone who may change the project budget can launch into it.** Launch
   checks the same permission as a project budget edit. Without it, the blocker
   `mission_launch_attached_project` stays, with a clearer reason.
7. **A mission measures its own spend in an attached project.** Spend is the sum
   of cost events whose `issueId` is in the mission's task tree
   (`cost_events.issue_id` exists). The tree is the root task, its descendants,
   and any task whose `originIssueId` is in the tree, recursively. (Amended by
   S16: agents may nest only two levels, so a sub-task an agent asks for under a
   mission task is placed at the top level, with its origin kept.) This replaces whole-project
   spend for attached missions, for planning and execution. Created and
   continued projects keep project spend (they hold only the mission's work).
8. **The mission stops itself at its budget.** The project hard stop is shared
   with other work, so it cannot hold the mission to its own budget. The
   reconciler stops an attached mission with `mission_budget_reached` when its
   own spend reaches its execution budget, and starts no new tasks. Running
   runs finish, so the overrun is at most one run per active task. The project
   hard stop still caps everything.
9. **Both UIs offer attach.** The Missions page and the Orqestra composer get a
   project choice: a new project (default) or an existing one. The Strategist
   context already carries the project.

### Attachments on a request

10. **Files go on the root issue.** They are issue attachments (`issueLevel`) on
    the mission's root issue, uploaded with the existing endpoint, limits and
    type allowlist. No new storage.
11. **Planning waits for the files.** Create accepts `attachmentsPending: true`.
    While it is set, the reconciler does not start the brief step. The client
    uploads the files, then sends the command `inputs_ready`. When an upload
    fails, the person can retry, remove the file or send without it. The hold
    ends on its own after 30 minutes. Without the flag, create behaves as today.
12. **The Strategist sees the files.** `MissionContext` gets
    `attachments: [{id, name, contentType, byteSize, contentPath}]`. The
    Strategist instructions say how to read them with the run token. Change
    requests and follow-up rounds can add files the same way.

### A status summary in the list

13. **The list returns a digest per mission.** `MissionSummary` gains a
    `digest` with the inputs a status needs: the open interaction kind, the
    waiting-hire count, whether the budget is paused, the stop code, whether a
    revision is pending, node counts by status, and spent cents. The server computes it for the whole page with a fixed number
    of grouped queries, not one view per mission.
14. **Wording stays in the web app.** `web/src/lib/status.ts` takes the digest
    for cards and the full view for the request page. Both go through the same
    functions, so a card and its page cannot disagree.
15. **The list pages.** `GET /missions?cursor=&limit=` (default 50, max 100),
    newest first, with an optional `state` filter (active, completed, stopped)
    and a title search `q`. My Work stops fetching each card's view. (Amended
    in slice 2: "needs you" depends on the digest, not the phase, so it is not
    a server filter. My Work reads every active page and splits Needs you from
    In progress in the browser. Active requests are limited by
    `maxActiveMissionsPerCompany`.)

### Drafts on the server

16. **A company-scoped table `request_drafts`.** Columns: id, companyId, userId,
    prompt, `parentMissionId` (for a follow-up draft), createdAt, updatedAt. A
    draft is private to its author. At most 50 per person per company.
17. **Routes:** `GET/POST /companies/:id/request-drafts`,
    `PUT/DELETE /companies/:id/request-drafts/:draftId`. Each checks company
    access and authorship. Create and delete go to the activity log (see board
    decision 5 for saves).
18. **The composer autosaves after a pause.** It saves 1.5 s after the last
    keystroke and on blur. Sending a request deletes its draft in the same
    transaction as the create. On first load, drafts in `localStorage` are
    uploaded once and then cleared.
19. **Company deletion removes drafts.** `request_drafts` joins the mission
    tables in `adapters/company-deletion.ts`.

## New storage

- `request_drafts` (decision 16), with an index on (companyId, userId,
  updatedAt).
- `missions.attachments_pending` (boolean) and
  `missions.attachments_pending_until` (timestamp) (decision 11).
- No change to `approvals`: `type` is free text, and `hire_agents` joins
  `APPROVAL_TYPES` in `packages/shared`.

## Phase 0 spikes

Each spike is a test in `server/src/__tests__/missions-m4-spikes.test.ts` with
embedded Postgres. A failed spike changes the decision before any code.

| Spike | Question | Decision at risk |
| --- | --- | --- |
| S15 one approval, several agents | Can one approval activate several `pending_approval` agents and set each budget in one transaction? Does a decline leave every agent inactive? | 1–3 |
| S16 spend by issue tree | Do the cost events of Strategist and task runs carry the run's `issueId`? Does the sum over the root issue's tree equal project spend for a created project? | 7, 8 |
| S17 adding to a project budget | Does raising an existing lifetime policy by an amount keep a paused project paused until the new amount is above spend, and log the change? | 5 |
| S18 the Strategist reads root files | Can the Strategist's run token list and download attachments on the mission's root issue? | 10, 12 |
| S19 the planning hold | With `attachmentsPending`, does the reconciler leave the brief step unstarted, and does `inputs_ready` (or the timeout) start it? | 11 |
| S20 list digest cost | For 100 missions, is the number of queries fixed, and how long does the list take? | 13 |

## Phase 0 results

Run on 2026-12-11 on branch `orqestra/missions-m4-plan`:
`server/src/__tests__/missions-m4-spikes.test.ts`, 11 tests, all pass.

- **S15, one approval for several hires: holds, with an amendment to
  decision 1.** A `hire_agents` approval is stored, since `approvals.type` is
  free text. Deciding it today resolves the approval and activates no agent:
  `approvalService.decide` sends only `hire_agent` to the lifecycle. Approving
  or declining each agent through the lifecycle works. Each call takes its own
  company-locked transaction, so a team decision needs the per-agent body to run
  inside one shared transaction (decision 1, amended).
- **S16, spend by task tree: holds, with an amendment to decision 7.**
  - A run's cost takes its task from the run's context
    (`resolveLedgerScopeForRun`).
  - `costService.issueTreeSummary` over the root task sums the mission's step
    and node tasks, and leaves out other work in the same project and project
    costs with no task.
  - **The finding:** an agent may nest tasks only two levels deep
    (`MAX_AGENT_TASK_HIERARCHY_DEPTH`). A sub-task requested under a mission
    task, with no `expectedParentId`, is placed at the top level (parent
    `null`), outside the tree. Such tasks keep the run's task as
    `originIssueId`, so the mission's tree also follows origins (decision 7,
    amended). Slice 5 tests this with a task created during a real run.
- **S17, adding to a project budget: holds, with an amendment to decision 5.**
  - Raising the amount above spend resumes a paused project. Spending past the
    new amount pauses it again.
  - **The finding:** for an overspent project (100 cap, 200 spent), current +
    budget (150) leaves it paused, so the mission could not start. The new
    amount is max(current, spend) + budget (decision 5, amended).
  - `upsertPolicy` records `updatedByUserId` but writes no activity entry, so
    launch logs the change itself.
- **S18, the Strategist reads the root task: holds.** The access service allows
  the mission's Strategist `issue:read` on the root task. The attachment
  download route uses the same decision; slice 6 tests the download over HTTP.
- **S19, when planning starts: holds, and decision 11 is needed.** Create queues
  the mission's work (`tx.notify`), and the first reconcile starts the brief
  step at once. Files uploaded after create would miss the first step without
  the hold.
- **S20, the cost of the list: holds.** For 10 missions, 10 full views took
  132 ms; the four grouped digest queries took 2 ms. The missions were still
  planning, with no tasks or team, so the full views are a lower bound. Each
  company has at most 10 active missions (`mission_limit_reached`); the list
  also returns finished ones, so paging still matters.

## Implementation notes

- **Slice 2, list digest and paging.**
  - `buildMissionDigest` in `application/views.ts` is the one builder. The full
    view calls it with what it already reads; `missionListPage` calls it with
    `missionDigestFacts`, which reads nodes, roles, project spend
    (`computeObservedSpends`, the same function the view uses) and paused
    projects for the whole page in four queries.
  - The cursor is the id of the last mission on the page. The next page is
    the rows before it by `(createdAt, id)`, read in the same company, so
    another company's id gives an empty page. A malformed cursor is a 422
    (`mission_list_cursor_invalid`), and a bad query is a 400.
  - The digest's `steps.withTask` keeps the staffing wording of M3: work on
    tasks shows once any step has a task.
  - The web status helpers (`requestStatus`, `attentionReason`,
    `latestUpdate`, `phaseHeadline`, `sortRequests`) take `{ phase, digest }`,
    so cards and the request page share them. Cards no longer read the full
    request. Home reads the newest 50 and Team the newest 100.
  - The admin Missions page pages with "Load more".
  - The response of `GET /missions` changed from an array to
    `{ items, nextCursor, counts }`. Both clients in this repository moved
    with it.
- **Slice 3, server drafts.** Deviations from decisions 16–18:
  - The table is `mission_drafts`, named for the module that owns it, and the
    routes are `/companies/:id/mission-drafts`. There is no POST: the page
    makes the id, so `PUT .../:draftId` creates or updates, and a retried save
    changes nothing.
  - The composer keeps its 600 ms pause and does not save on blur; a save in
    flight finishes before a send, so the send's delete comes after it.
  - Sending passes `draftId` with the create. The create deletes the sender's
    draft in its transaction and records `draftId` on `mission.created`.
    Someone else's draft id is ignored.
  - Another person's draft, or one in another company, answers 404
    (`mission_draft_not_found`), so a draft's existence is not revealed. An
    agent, or a board actor with no user id, gets 403.
  - The limit of 50 is checked in the save's transaction without a lock, so
    two first saves at the same moment can pass it by one.
  - My Work moves drafts this browser kept to the server once and removes the
    ones that saved; one that fails stays for the next visit.
  - The migration (`0539`) only creates the table, so it is online compatible.
- **Slice 4, one approval for several hires.** Deviations from decisions 1–4:
  - The agents are not created in the same transaction as the approval. Each
    hire still goes through `requestHire` and the instructions bundle, which
    take their own transactions. Each pending agent is tagged with the mission
    and role, as in M2. Once every hired role of the plan has its pending
    agent, the pass creates one `hire_agents` approval and records it on each
    role. A crash in between leaves roles waiting with no approval id; the next
    pass adopts an open team approval that lists exactly those agents, or asks
    once. No approval is asked while a role is still being hired or after one
    failed.
  - The decision is `decideTeam` in `agent-lifecycle/adapters/approvals.ts`. It
    runs under one company lock and one transaction, and calls the same record
    functions as `hire_agent` (`activatePendingApproval`, `setAgentBudget`,
    `rejectPendingHire`) for each agent. It skips an agent of another company or
    one no longer pending. The existing `hire_agent` decision is unchanged.
  - Each payload entry carries what a `hire_agent` payload carries, read from
    the pending agent.
  - `hire_agents` is a server-only type (`TEAM_HIRE_APPROVAL_TYPE`), not in
    `APPROVAL_TYPES`, so the create-approval route refuses it.
    `isHireApprovalType` keeps both hire types from being withdrawn.
  - The Orqestra request page shows one "Approve your new team" card, with the
    members named, above the team list. The admin inbox card lists the agents
    and says "Approve team"; the approval page lists them and links to the
    mission.
- **Slice 5, launch into an existing project.** Deviations from decisions 5–9:
  - Decision 6 needs no blocker. The project budget edit
    (`POST /budgets/policies`) needs only board access to the company, and
    Launch already needs budget permission, which is stricter. So
    `mission_launch_attached_project` is no longer raised, and both UIs dropped
    its text.
  - Resuming from `mission_budget_reached` takes a new `executionBudgetCents`
    on the resume route. It must be more than the current budget and the spend,
    and at most the mission's cap. The project's hard stop grows by the raise,
    and the raise is logged like a launch.
  - A follow-up round of an attached mission starts its planning baseline at
    zero, because its own task tree starts empty.
  - The tree spend is one recursive query (`treeSpends` in the missions platform
    adapter). The list digest reads all attached missions of a page in one call.
  - The Orqestra composer lists the projects the person may read
    (`GET /projects?view=summary`), archived ones left out, under More options.
    The admin form lists the company's open projects.
- **Slice 6, files on a request.** Deviations from decisions 10–12:
  - The hold is a time, `missions.inputs_held_until`, not a flag: create (or a
    change request) sets it 30 minutes ahead, `inputs-ready` clears it, and the
    reconciler wakes at it. It holds only a first brief or a revision with no
    step yet; a retry or a later step is not held.
  - `inputs-ready` needs no phase version: it only ends the hold, and a repeat
    or a late call changes nothing (logged once, as `mission.inputs_ready`).
  - The request page uploads the files after create, so a failed upload leaves
    a sent request on hold rather than an unsent one. Try again re-uploads only
    the failed files and never creates the request twice.
  - The admin Missions page has no file control; files are an Orqestra request
    box feature. Change requests accept the flag, but neither UI sends files
    with one yet.
  - S18 over HTTP: the Strategist's run downloads the file through the real
    attachment route and access check.
- **Slice 7, docs and e2e.** `tests/e2e/missions-files-team.spec.ts` runs on
  the admin e2e server, which does not serve the Orqestra web app. The file
  part is real (a request created on hold, a file uploaded to its root task,
  inputs-ready). The team approval is stubbed, because it needs Strategist
  runs and real hires. The web request box was checked by hand on an
  authenticated local instance: a file added, the request sent, the file on
  the root task and the hold ended.

## Slices

Each slice is a commit with its tests, red first.

1. **Phase 0 spikes**, and amendments to this plan.
2. **List digest and paging** (decisions 13–15): server, shared types, web
   cards. It comes first because it has the least risk and removes the most
   load.
3. **Server drafts** (decisions 16–19): table, routes, composer, the one-time
   import.
4. **One approval for several hires** (decisions 1–4): approval type, staffing,
   both UIs.
5. **Attached projects** (decisions 5–9): budget addition, spend by issue tree,
   the mission budget stop, permission check, both UIs.
6. **Attachments** (decisions 10–12): the hold, the command, the context, the
   composer file control, the Strategist instructions.
7. **Docs and e2e:** `doc/MISSIONS.md`, and one e2e test for a request with a
   file and one team approval.

## Not in M4

- Approving some members of a team and declining others in one decision.
- Moving a running mission to another project.
- Editing or replacing an attachment after planning has started (add one with a
  change request).
- Drafts shared between people.
- Mission export, publishing outside Paperclip, model choice and a billing check
  after a run (M5).

## Board decisions (approved)

1. **Hires:** one `hire_agents` approval for the whole team (decisions 1–3,
   recommended), or keep one approval per role and add an "Approve all" button
   that sends them one by one.
2. **Attached budget:** launch adds the mission's budget to the project's hard
   stop and the mission stops itself at its own budget (decisions 5–8,
   recommended), or attach is allowed only for projects with no budget policy.
3. **Who may launch into a project:** anyone who may change that project's
   budget (decision 6, recommended), or company owners and admins only.
4. **Attachments:** planning waits for uploads with a 30-minute hold
   (decision 11, recommended), or files can be added only after the brief step,
   with a change request.
5. **Draft saves in the activity log:** log create and delete only, because
   autosave would add an entry every few seconds (decision 17, recommended), or
   log every save. Logging only some mutations departs from
   `rules/api-route-expectations.mdc`, so the board decides.
