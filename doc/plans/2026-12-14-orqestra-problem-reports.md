# Problem reports (Admin Console phase 6, first item)

Date: 2026-12-14. Status: approved and built with the defaults in §11.

Parent plan: `doc/plans/2026-12-13-orqestra-admin-console.md`, §4.7 "user-reported
issues". The other items in §4.7 are not part of this plan.

## 1. Goal

A person using Orqestra can tell us that something is wrong, from the place where
it went wrong. Staff can see every report, work through them, and answer. The
person can read the answer in the app.

**Done means:** a signed-in person sends a report in under a minute, staff with
the right role find it in the admin console with enough context to act, and the
person sees its status and the answer in Settings.

### Not in this version

- Email or push messages. Orqestra has no service for sending email to people;
  the existing email tables belong to AI workers.
- Screenshots or other files. They need storage, scanning and a deletion rule.
- A back-and-forth conversation. There is one report and one answer.
- Reports from people who are signed out or suspended. Both are refused before
  they reach the API. A contact address on the sign-in page would cover them.
- Assigning a report to a staff member, priorities, and deadlines.

## 2. What exists today

| Thing | What it gives us |
| --- | --- |
| `web/` | The app people use. It has no help, feedback or contact link |
| `feedback_votes` | Votes on AI output inside a workspace. A different purpose, so it is not reused |
| `missions` | A request. A report can point to one |
| Approvals & safety page, and the overview's "Needs attention" list | Places to show the number of new reports |
| `instance_audit_events` | The record of staff actions |
| Admin Console lists | `DataTable`, filters, cursor paging, the reason dialog |
| `admin.content.read` | Defined in the role map, but no route uses it yet |

## 3. What people see (`web/`)

**Where it opens**

- "Report a problem" in the sidebar, above the person's name. It is on every
  signed-in page.
- The same link on a request's page. There, the form is already tied to that request.

**The form** (a dialog)

1. *What went wrong?* One choice: something is broken, the result was wrong or
   poor, billing or credits, harmful or unsafe content, something else.
2. *Tell us what happened.* Text, 10 to 4,000 characters.
3. *About this request.* Only when opened from a request. The person can remove it.
4. A plain list of what else is sent: the page, the workspace and the app version.
   A line says that Orqestra staff will read the message, and not to include
   passwords or keys.

After sending, the dialog confirms it and links to the reports list. If sending
fails, the text stays in the form.

**Your reports** (a new Settings section)

The person's own reports, newest first: date, kind, status, their message, and the
answer when there is one. Status is *Sent*, *Being looked at* or *Closed*.

Reports are personal. Other members of a team workspace cannot see them.

## 4. What staff see (`ui/`)

**People → Problem reports**, `/admin/problem-reports`

- Cards: new, being looked at, and the age of the oldest open report.
- Table: date, kind, status, person, workspace, whether it names a request.
  Filters: status (open by default), kind, workspace, date.
- The table does not show message text. That appears only on the report's page.

**Report page**, `/admin/problem-reports/:id`

- The message, the person, the workspace, the page, the app version.
- A link to the request's admin page, which shows status, timing and cost only.
  A report does **not** unlock prompts, files or results.
- Actions: start looking at it, close it with or without an answer, reopen it.
  The dialog shows that the person will read the answer.

The overview's "Needs attention" list and the Approvals & safety page get a count
of new reports. The count links to the filtered list. It is null for a viewer
without permission, as payment figures are today.

## 5. Data

One new table, `problem_reports`:

| Column | Notes |
| --- | --- |
| `id` | uuid |
| `company_id` | required. Reports are deleted with the workspace |
| `reporter_user_id` | required. Reports are deleted with the account |
| `mission_id` | optional. Set to null if the request is deleted |
| `kind` | `broken`, `bad_result`, `billing`, `harmful`, `other` |
| `message` | text, at most 4,000 characters |
| `page` | a route pattern such as `/work/:missionId`, never a full address |
| `app_version` | text. The server fills it in; the app does not send it |
| `status` | `new`, `in_progress`, `closed` |
| `answer` | optional, at most 2,000 characters |
| `answered_by_user_id`, `answered_at`, `closed_at` | set by staff actions |
| `created_at`, `updated_at` | |

Indexes: `(status, created_at, id)` for the admin list, `(company_id, created_at)`
for its workspace filter, and `(reporter_user_id, created_at)` for a person's own
list and the sending limit.

The migration only adds a table, so the previous release keeps working.

**Keys and passwords:** the message goes through `redactSensitiveText` before it
is stored, so a key that is pasted by mistake is not kept. Redaction finds known
patterns only, so the form also asks people not to include them.

**Keeping reports:** closed reports are deleted 400 days after closing, the same
period as the audit log. This uses the shared deadline scheduler, as the audit log
does, so an idle instance has no timer. Open reports are kept.

## 6. API

| Route | Who |
| --- | --- |
| `POST /companies/:companyId/problem-reports` | a signed-in person with access to the workspace |
| `GET /companies/:companyId/problem-reports/mine` | the same person, own reports only |
| `GET /instance/admin/problem-reports/summary` | `admin.support.read` |
| `GET /instance/admin/problem-reports` | `admin.support.read` |
| `GET /instance/admin/problem-reports/:id` | `admin.support.read` |
| `PATCH /instance/admin/problem-reports/:id` | `admin.support.manage` |

Rules:

- Only a person can send a report. AI workers and their keys are refused.
- A request named in a report must belong to the same workspace. Otherwise the
  answer is 404, the same as for a request that does not exist.
- At most 10 reports per person per 24 hours, counted in the database so that it
  holds across servers and restarts. Over the limit: 429 with a clear message.
  The count and the insert run under a per-person lock, so parallel requests
  cannot pass it.
- A status change names the status the staff member saw. If someone else changed
  it first, the answer is 409 and the page reloads.
- Each response says only what its reader may know. The person never sees who on
  the staff answered.

**Two new permissions**

| Role | `admin.support.read` | `admin.support.manage` |
| --- | --- | --- |
| Super Admin, Platform Admin | yes | yes |
| Support Admin | yes | yes |
| Operations Admin | yes | no |
| Finance Admin, Analyst | no | no |

No existing permission fits. `admin.users.read` is held by Finance, who do not
need these messages, and `admin.content.read` is for a person's own content, which
they did not send to us.

## 7. Privacy and records

- The message is written to Orqestra staff, so reading it needs no reason prompt.
  This differs from a person's requests, files and chats, which stay closed.
- The workspace activity log records that a person sent a report, with the report
  ID only. Team members can read that log, so it leaves out the kind and the
  message. They can see that someone sent a report, but not what it was about.
- Every staff change writes an instance audit row with the report ID and the old
  and new status. It never contains the message or the answer.
- Messages are not in the CSV exports, server logs or analytics.
- `rules/company-scope-exceptions.mdc` gets an entry, because staff read reports
  across workspaces.

## 8. Build order

One pull request, based on phase 5.

1. Contract, table, migration, permissions.
2. Person routes, with the limit and the ownership checks.
3. Staff routes, audit rows, retention.
4. `web/`: the dialog, the sidebar and request links, the Settings section.
5. `ui/`: list, report page, navigation, counts on two existing pages.
6. Update `openapi.ts`, the company-scope rule, and the parent plan.

## 9. Tests

- **Routes:** each new route with and without permission. Another workspace's
  request is refused. One person cannot read another's report in the same team.
  AI worker keys are refused.
- **Limit:** the 11th report is refused, including when 11 arrive at once.
- **Privacy:** a seeded key is not stored. The message text is absent from the
  staff list, audit rows, activity log and exports.
- **Conflict:** two staff changes from the same starting status give one 409.
- **Deletion:** deleting a workspace deletes its reports. Retention deletes old
  closed reports and keeps old open ones.
- **`web/`:** sending, a failure that keeps the text, removing the request, and
  the list with an answer.
- **`ui/`:** filters, the answer warning, hidden actions for a read-only role.
- **By hand:** send a report from a request, answer it in the console, and read
  the answer in Settings, at desktop and phone width.

## 10. Risks

- **Nobody reads them.** The form promises that staff will look. Someone needs to
  own the list before this is turned on.
- **No alert for harmful content.** Staff see these only when they open the
  console. Urgent alerts need an email service.
- **The limit is per person.** Someone with many accounts can send more. The
  existing sign-up limit is the only other guard.

## 11. Decisions

Each has a default, used unless you say otherwise.

1. **Can staff answer in the app?** Default: yes, one answer per report. Without
   it, people get a status only.
2. **Who can read reports?** Default: the table in §6.
3. **How long are closed reports kept?** Default: 400 days. Check this against
   your privacy policy before launch.
4. **What is the link called?** Default: "Report a problem".
