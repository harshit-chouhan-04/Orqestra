# Orqestra Missions M5: outside Orqestra

Status: decisions approved by the board on 2026-12-12, all five as
recommended. Phase 0 spikes done on 2026-12-12 (see "Phase 0 results"); they
amend decisions 1, 5, 6, 9 and 13, and "New storage". The Orqestra key fix
from S21 shipped as harshit-chouhan-04/Orqestra#15. Slice 2 (billing check) is
built; see "Implementation notes".
Builds on M1–M4. M4 is open as harshit-chouhan-04/Orqestra#14. M5 starts
after M4 is merged.

M4 removed friction inside a mission. M5 connects a mission to what is
outside it:

1. **A billing check after each run.** The mission stops when a run is billed
   in a way its approved estimate did not predict.
2. **Model choice through AI connections.** A mission can plan and hire with
   the company's AI connections, not only with keys in the server
   environment.
3. **Deliverables that point at real outputs.** Each deliverable in the brief
   links to the documents, files and work products that make it, and a
   person can download them together.
4. **Publishing through Apps connections.** A plan can end with a publish
   step that sends a deliverable to a connected app, gated by the existing
   action-request approval.
5. **Mission export.** Company export includes missions, their tasks and
   their history, in place of skipping them.
6. **The `mission-planning` skill.** The Strategist's step protocol moves
   from its instructions into a bundled skill, and hired roles get
   catalog skills.

M5 stays behind `enableMissions`, and the Orqestra pages behind
`enableOrqestraHome`. Each decision names the existing mechanism it uses.

## Before Phase 0

Run one mission end to end with a real model on the M4 code: plan with a
file, one team approval, execute, a change request and a follow-up round.
This run is still open from M4. No mission has passed planning outside tests,
and the Strategist instructions of M3 and M4 have not run against a model.
Record the result in "Implementation notes" of the M4 plan. M5 decisions 1
and 4 depend on what real runs record.

## What exists today

| Item | Today | Gap |
| --- | --- | --- |
| Billing check | `observedBillingContradicts` (`domain/spending-class.ts`) compares a run's cost events with the predicted spending class. M1 described the check after each step run. | Nothing calls it. A run billed as unpriced metered usage, when the estimate said subscription, is not noticed. |
| Model choice | `capabilitySnapshot` (`adapters/platform.ts`) lists one candidate per `adapterType:model` from the company's existing agents. `spendingClassOf` passes `connectionMethod: null`. `hireMissionAgent` copies the source agent's env secret refs. | AI connections (`tool_connections` with purpose `ai`, bindings in `runtimeConfig.aiConnection`) are not candidates. A hire sets no AI connection binding. |
| Deliverables | The brief lists deliverables. Plan nodes carry `producesDeliverableKeys`. The report names each deliverable's tasks and their document titles. The Orqestra results page lists every artifact in the project. | Nothing links a deliverable key to a document, file or work product. The results page cannot say which file is which deliverable. |
| Publishing | Apps connections run through the tool gateway. A gated call creates an action request that the board approves. Work products record external URLs. | No mission step uses an Apps connection. A deliverable stays inside Orqestra. |
| Export | Company export (`services/company-portability.ts`, `agentcompanies/v1`, `.paperclip.yaml` at schema version 7) skips mission root, step and node tasks with a warning. Goals are not exported. | A company that moves loses its missions and their tasks. |
| Skills | The Strategist's protocol is in `built-ins/agents/strategist/AGENTS.md` and the step task description. Built-in agents with skills use `materializeSkill` and `syncBundledSkillToAgent`. | `mission-planning` exists only in plan docs. Hired agents get no skills. |

## Locked decisions

### A billing check after each run

1. **The reconciler checks each finished run of the mission.** After a step
   or node run finishes, the reconciler reads the run's cost events and
   calls `observedBillingContradicts` with the role's (or Strategist's)
   expected spending class. No new pricing code. (Amended by S21: the
   predictor first learns Orqestra's key. An agent with
   `runtimeConfig.platformInference` is `live_priced`, because the proxy
   prices each call, and a mission hire keeps the source agent's
   `platformInference`. Without both, every request on Orqestra's key is
   predicted as a subscription, its hires lose the key, and the check would
   pause every mission.)
2. **A contradiction pauses the mission.** The mission stops with the new
   code `run_billing_unexpected`, and the activity log records the run, the
   expected class and the observed billing types. Running runs finish. The
   person resumes after a look, or asks for changes.
3. **Unpriced usage never passes silently.** When a run reports unpriced
   metered usage, the mission view shows it, even when the estimate
   predicted `unpriced`.
4. **The check runs once per run.** A checked run is recorded on its node or
   step (`billingCheckedAt`), so a late cost event (usage receipts settle
   after the run) is checked when it settles, and nothing is checked twice.

### Model choice through AI connections

5. **AI connections become candidates.** The capability snapshot adds one
   candidate per usable AI connection and model: an active `tool_connections`
   row with purpose `ai`, a grant the mission may use, and a provider whose
   adapter the server can run. (Amended by S22: only a connection open to
   every agent of the company. A hire bound to a connection that does not
   list it is refused at run time, and the hired agent does not exist when
   the estimate is made.) The candidate carries `connectionId`,
   `grantId` and the connection method, so `predictSpendingClass` gets a real
   `connectionMethod` (subscription or api_key).
6. **A hire binds the connection.** For a role resolved to an AI connection
   candidate, `hireMissionAgent` sets `runtimeConfig.aiConnection` to a
   `shared` binding (`connectionId`, `grantId`) and copies no env keys. The
   spending class is predicted again from the binding, with the same
   `role_spending_class_changed` check as today. (S22: the predictor already
   takes `connectionMethod`; the snapshot and the hire pass it from the
   binding, in place of `null`.)
7. **Env candidates stay.** Candidates from existing agents keep working as
   in M2. When both exist for one model, the resolver prefers the AI
   connection (it is visible to the board and can be revoked).
8. **The board sees the source.** The estimate and both UIs name each role's
   model and its source: "your OpenRouter connection" or "server key".

### Deliverables that point at real outputs

9. **An output names its deliverable.** Documents, attachments and work
   products on a mission node task can carry a `deliverableKey`. The node
   instructions tell the agent to set it. The plan validator already knows
   which node produces which key, so the server refuses a key the node does
   not produce. (Amended by S23: no new column. A document uses the
   deliverable key as its document key, since both allow the same characters
   and length. A work product keeps it in `metadata.deliverableKey`. A file
   is linked by a `paperclip` artifact work product that names it, because
   attachments have no metadata.)
10. **The report and the results page group outputs by deliverable.** Each
    deliverable shows its outputs, or "not produced yet". A required
    deliverable with no output at completion is listed in the report as
    missing.
11. **One download for the results.** `GET .../missions/:id/deliverables.zip`
    streams each deliverable's documents (as Markdown) and files, with a
    manifest. It reads through the same access checks as the attachment and
    document routes. No new storage.

### Publishing through Apps connections

12. **Publishing is a plan step.** The brief can ask for a destination
    ("post it to our Notion", "open a pull request"). The Strategist plans a
    `publish` node that names an Apps connection, a tool and the
    deliverable key it sends. The plan validator checks that the connection
    exists in the company and that its tool is available.
13. **Every publish is approved.** The publish node's run calls the tool
    through the tool gateway as a gated action. The existing action request
    goes to the person, and nothing leaves until they approve it. M5 adds no
    second approval path. (Amended by S24: the confirmation is posted on the
    publish node's task, and the mission view shows only its clarification
    question. The view and the list digest add pending confirmations on the
    mission's tasks, and both UIs show them.)
14. **The result is recorded.** A successful publish records a work product
    with the external URL and the deliverable key, so the results page links
    to where it went.

### Mission export

15. **Export includes missions.** `.paperclip.yaml` gains a `missions`
    section (schema version 8). Each mission carries its title, prompt,
    phase, settings snapshot, brief, plan, estimate, roles (by agent slug),
    nodes (by task slug), rounds and report. Mission tasks are exported as
    tasks, in place of the skip.
16. **Live references are dropped.** Approvals, interactions, proposals, run
    ids and budget policy ids are not exported. Import recreates no approval
    and no budget policy.
17. **An imported mission is history.** Import creates each mission as
    `completed`, `cancelled` or, if it was active, `stopped` with the code
    `imported`. It runs nothing until a person starts a follow-up round.
    Goals are exported only as the mission's goal title, and import creates
    a goal for it.
18. **Older bundles still import.** A bundle at version 7 or lower has no
    missions section. Import warns as it does for other features a bundle
    predates.

### The `mission-planning` skill

19. **A bundled skill holds the protocol.** `mission-planning` goes in
    `packages/skills-catalog` (bundled, Paperclip operations). It holds the
    step protocol, the proposal schemas by reference, the 422 handling and
    the file rules. The Strategist's `AGENTS.md` keeps only its role and a
    pointer to the skill. The built-in agent materializes it, as
    reflection-coach does.
20. **Hired roles get catalog skills.** The plan's roles can name catalog
    skill keys (at most 5 per role). The validator checks each key against
    the catalog. The hire attaches them with the same sync as an agent's
    skill edit. A role with no skills hires as today.

## New storage

- `mission_nodes.billing_checked_at` and `missions` run-check fields
  (decision 4), or one `mission_run_checks` table if slice 2 shows that runs
  per node are many.
- No column for deliverable keys (amended by S23).
- No new table for publishing, export or skills.

## Phase 0 spikes

Each spike is a test in `server/src/__tests__/missions-m5-spikes.test.ts`
with embedded Postgres. A failed spike changes the decision before any code.

| Spike | Question | Decision at risk |
| --- | --- | --- |
| S21 run billing | Do a step run's cost events, after usage receipts settle, carry enough (billingType, costStatus) for `observedBillingContradicts`? When do they settle relative to the run's end? | 1–4 |
| S22 AI connection hire | Can a hired agent run with only a `shared` AI connection binding and no env key? Does `predictSpendingClass` with the binding's method match what its run bills? | 5–7 |
| S23 deliverable key | Can a node run set `deliverableKey` on a document and a work product through the existing routes, and can the server refuse a key the node does not produce? | 9, 10 |
| S24 publish as a gated action | Can an agent run call an Apps connection tool through the tool gateway, does the call create an action request, and does it wait for the board? | 12–14 |
| S25 export round trip | Does a company with one completed and one active mission export and import with tasks, documents and the mission rows, and do ids remap within the new company? | 15–18 |
| S26 Strategist skill | Does a materialized bundled skill reach the Strategist's run, and does a plan step pass with the protocol only in the skill? | 19 |

## Phase 0 results

Run on 2026-12-12 on branch `orqestra/missions-m5-plan`:
`server/src/__tests__/missions-m5-spikes.test.ts`, 12 tests, all pass.

- **S21, run billing: holds, with a finding that amends decision 1.**
  - A run's cost events carry its run id, billing type and cost status, so
    the reconciler can read a run's billing in one query. A run marks its
    settlement with `costAccountedAt`; until then `costAccountingPending` is
    true.
  - **The finding:** on Orqestra's key, the capability snapshot predicts a
    `subscription`, because the predictor reads only the env, and
    `platformInference` is in `runtimeConfig`. The run settles as priced
    `metered_api` usage (`readPlatformRunUsage`), so the check would pause
    every Orqestra mission.
  - **A second finding, from M2:** `hireMissionAgent` starts the hire from an
    empty `runtimeConfig`, so a hire from an agent on Orqestra's key loses the
    key. The live run would have found this first. Both are fixed at the start
    of slice 2.
- **S22, AI connection hire: holds, with amendments to decisions 5 and 6.**
  A hire bound to a shared connection open to every agent resolves its
  credential with no env key. A connection that does not list the hire is
  refused ("This connection is not permitted for this agent"). The predictor
  gives `live_priced` with `connectionMethod: "api_key"`, but the snapshot
  passes `null` and says `subscription`.
- **S23, deliverable key: holds, with an amendment to decision 9.** A node task
  takes a document whose key is the deliverable key, and a work product keeps
  `deliverableKey` in its metadata. No migration.
- **S24, publish confirmation: holds, with an amendment to decision 13.**
  `tool-gateway-action-approvals.test.ts` shows a gated write posts a pending
  action request and a `request_confirmation` on the run's task. A pending
  confirmation on a node task does not appear in the mission view.
- **S25, export: holds.** Export skips the mission's tasks with a warning and
  has no missions section. A mission needs a goal (`goal_id` is not null), and
  goals are not exported, so import creates one (decision 17).
- **S26, skills: holds.** The Strategist has no skill today. A catalog skill
  installs into a company by its catalog id. reflection-coach shows the
  built-in path: a catalog `SKILL.md`, a fallback copy, and `bundle.skill`.

## Implementation notes

- **Slice 2, billing check.** Deviations from decisions 1–4:
  - Checked runs are rows of `mission_run_checks` (migration 0541), one per
    run, not a column on nodes: a node has many runs, and the Strategist's step
    runs have no node.
  - A run belongs to the mission when its task is the root task, or a step or
    node task the mission created. Runs of sub-tasks an agent created elsewhere
    are not checked.
  - The check runs only in the phases where mission runs happen (the same
    phases as the credits pause), and after the credits pause, which comes
    first.
  - An agent with no approved class and not the Strategist is recorded, never
    contradicting.
  - Resuming accepts every open contradiction of the mission. That agent's
    later runs no longer pause it, so a person decides once per agent.
  - Decision 3 needed no change: both UIs already say "plus unpriced usage".
    The admin page names the role, the approved class and what the run
    recorded; the request page explains the pause and offers Resume.
- **Slice 3, AI connections.** Deviations from decisions 5–8:
  - Only Anthropic connections are candidates: it is the one provider with a
    local harness (`claude_local`) that runs on a connection binding today.
    Routed connections (another provider's protocol) are skipped.
  - A connection offers the models agents of its harness already use, or the
    harness's default model when none do. Connections have no model list.
  - The preference of decision 7 is made in the snapshot, not the resolver: a
    connection candidate replaces the key candidate for the same model, and
    keeps that agent as the source of its environment.
  - The resolved model carries `connection` (`connectionId`, `name`,
    `provider`), and `missionModelSourceLabel` in shared words it for both UIs.
- **Slice 4, deliverables.** Deviations from decisions 9–11:
  - The refusal lives in the issue routes (document PUT, work product POST and
    PATCH) and asks the missions module only for tasks whose origin is
    `mission_node`, so other tasks pay no lookup.
  - A work product names a file through `metadata.attachmentId`, an attachment
    of the same task; any other work product is a link.
  - The download reads every object into memory and writes a STOREd zip
    (`createStoredZipArchive` in `@paperclipai/shared/portability-zip`). A
    mission's results are small; streaming can come later if they are not.
  - The report no longer lists each task's documents under a deliverable, only
    the outputs linked to it.
- **Slice 5, publish steps.** Deviations from decisions 12–14:
  - `publish` is a new node kind with a `publish` field (`connectionId`,
    `toolName`, `deliverableKey`). Rule `G16` checks it against the snapshot's
    `publishTools`, read when the snapshot is taken, not when the plan is
    submitted. A tool removed in between fails when the publish task calls it.
  - The server does not call the tool. The publish task's agent calls it
    through the tool gateway, whose gated action is the confirmation (decision
    13), and records the work product itself (decision 14).
  - Pending confirmations cover every `request_confirmation` on a node task,
    not only publishes, since a person owes each of them.
  - A frozen node keeps its publish target in a revision.
- **Slice 6, export and import.** Deviations from decisions 15–18:
  - Each mission is a JSON file (`missions/<slug>.json`) and the `missions`
    section only indexes them: the YAML writer drops nulls and empty lists,
    which the brief and plan schemas need.
  - An active mission imports as `cancelled` with stop code `imported`, not as
    a stopped mission, so nothing resumes it; a follow-up round may start from
    it as from a completed one.
  - `mission_proposals.run_id` and `agent_id` are nullable (migration 0542):
    an imported brief or plan has no run.
  - Imported tasks do not keep their mission origin kind, since task export
    does not carry origin kinds. An imported task that was in progress is an
    ordinary task in progress.
- **Slice 7, skills.** Deviations from decisions 19–20:
  - The Strategist is not given a built-in `bundle`: that path needs a
    routine. Reconcile installs `mission-planning` from the catalog and adds it
    to the Strategist's desired skills instead, the same way a hire gets its
    skills.
  - Roles name catalog ids (`paperclipai:bundled:…`), checked by rule `W8`
    against the snapshot's `catalogSkills`. A snapshot taken before M5 lists
    none, so a plan for such a mission names none.
  - A skill that fails to install is left out of the hire; the hire goes on.

## Slices

Each slice is a commit with its tests, red first.

1. **Phase 0 spikes**, and amendments to this plan.
2. **Billing check** (decisions 1–4). Smallest, and it closes a gap from M1.
   It starts with Orqestra's key: the predictor reads `platformInference`,
   and a hire keeps it (S21).
3. **AI connection candidates and hires** (decisions 5–8): snapshot,
   resolver, hire, estimate wording, both UIs.
4. **Deliverable links and the download** (decisions 9–11).
5. **Publish steps** (decisions 12–14). After slice 4, because a publish
   sends a linked deliverable.
6. **Mission export and import** (decisions 15–18).
7. **The `mission-planning` skill and role skills** (decisions 19–20).
8. **Docs and e2e:** `doc/MISSIONS.md`, and one e2e test for a deliverable
   download and an export round trip.

## Not in M5

- Publishing without a person's approval.
- Exporting approvals, interactions, proposals or budget policies.
- Resuming an imported mission where it stopped.
- Changing a hired agent's model or connection after hire.
- From M4: approving part of a team, moving a running mission to another
  project, editing a file after planning starts, shared drafts, files with a
  change request in the UIs, and a file control on the admin page.

## Board decisions (approved)

1. **Billing check outcome:** pause the mission with
   `run_billing_unexpected` (decision 2, recommended), or only warn on the
   request page and keep running.
2. **AI connections versus server keys:** prefer the AI connection when both
   exist (decision 7, recommended), or prefer the server key, or let the
   board pick per role.
3. **Publishing scope:** publish steps through Apps connections with an
   action request each time (decisions 12–14, recommended), or only the
   download in M5 and publishing in M6.
4. **Imported missions:** import as history only (decision 17, recommended),
   or skip missions on import and export them only as a report.
5. **Role skills:** the Strategist picks catalog skills per role
   (decision 20, recommended), or hired roles keep no skills in M5.
