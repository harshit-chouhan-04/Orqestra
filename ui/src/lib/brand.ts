/**
 * The product name and outbound product links shown to users in the board UI.
 *
 * Internal identifiers (package names, the `paperclipai` CLI, `PAPERCLIP_*`
 * env vars, API paths, component names) keep their upstream names; only
 * visible copy reads from here. `ui/index.html` repeats the name in its static
 * markup because it renders before any module loads.
 *
 * Product links come from build-time settings. A link whose setting is unset
 * is hidden, so the UI never points users at another product's site.
 */
export const BRAND_NAME = "Orqestra";

function configuredUrl(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export const BRAND_LINKS = {
  /** Documentation site root, laid out like the upstream docs (`VITE_BRAND_DOCS_URL`). */
  docs: configuredUrl(import.meta.env.VITE_BRAND_DOCS_URL),
  /** "Share feedback" destination in the sidebar (`VITE_BRAND_FEEDBACK_URL`). */
  feedback: configuredUrl(import.meta.env.VITE_BRAND_FEEDBACK_URL),
  /** Terms for AI feedback sharing (`VITE_FEEDBACK_TERMS_URL`). */
  feedbackTerms: configuredUrl(import.meta.env.VITE_FEEDBACK_TERMS_URL),
  /** Privacy policy shown when connecting Google Workspace (`VITE_BRAND_PRIVACY_POLICY_URL`). */
  privacyPolicy: configuredUrl(import.meta.env.VITE_BRAND_PRIVACY_POLICY_URL),
} as const;

/** A page under the configured docs site, or null when no docs site is set. */
export function brandDocsUrl(path: string): string | null {
  if (!BRAND_LINKS.docs) return null;
  try {
    return new URL(path.replace(/^\/+/, ""), BRAND_LINKS.docs.endsWith("/") ? BRAND_LINKS.docs : `${BRAND_LINKS.docs}/`).toString();
  } catch {
    return null;
  }
}

/**
 * The sidebar announcements feed is off unless `VITE_BRAND_ANNOUNCEMENTS_ENABLED`
 * is "true". The server's default feed is upstream's; point
 * `PAPERCLIP_ANNOUNCEMENTS_FEED_URL` at your own feed before turning this on.
 */
export const BRAND_ANNOUNCEMENTS_ENABLED = import.meta.env.VITE_BRAND_ANNOUNCEMENTS_ENABLED?.trim() === "true";
