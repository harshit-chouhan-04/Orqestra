# Branding

The board UI shows the product as **Orqestra**. The name lives in one constant,
`BRAND_NAME` in `ui/src/lib/brand.ts`; visible UI copy reads it from there.
`ui/index.html` and `ui/public/site.webmanifest` repeat the name because they
load before any script runs.
The server draws the name into images it renders (the org chart) from
`BRAND_NAME` in `server/src/brand.ts`, and draws the same ring mark in the
worktree dev favicon (`server/src/ui-branding.ts`).

Internal identifiers keep their upstream names so upstream merges stay simple:
`@paperclipai/*` packages, the `paperclipai` CLI, `PAPERCLIP_*` env vars, API
paths, HTTP headers, database tables, and component and file names (for
example `PaperclipLockup`, which now renders the Orqestra wordmark).

## Product links

Outbound product links are build-time settings. When a setting is unset, the UI
hides that link.

| Setting | Link |
| --- | --- |
| `VITE_BRAND_DOCS_URL` | "Documentation" in the account menu, and the HTTPS and low-trust guides (resolved under this root with upstream's docs layout) |
| `VITE_BRAND_FEEDBACK_URL` | "Share feedback" in the sidebar |
| `VITE_FEEDBACK_TERMS_URL` | Terms link next to AI feedback sharing |
| `VITE_BRAND_PRIVACY_POLICY_URL` | Privacy policy in the Google Workspace connect dialog |
| `VITE_BRAND_ANNOUNCEMENTS_ENABLED=true` | Shows the sidebar announcements feed (see [ANNOUNCEMENTS.md](ANNOUNCEMENTS.md)) |

## Names kept on purpose

Some copy still names Paperclip because it describes a service this fork does
not run: Paperclip Cloud (enrollment, managed sign-in, starter inference), the
Paperclip GitHub app, and Paperclip Labs, which receives shared AI feedback
votes (the server default is `telemetry.paperclip.ing`; see
`PAPERCLIP_FEEDBACK_EXPORT_BACKEND_URL`). Text produced by the server, such as
system notices and skill source labels, is not covered by the UI constant.
