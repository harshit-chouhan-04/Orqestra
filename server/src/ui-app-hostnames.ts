/**
 * Which UI app a request host gets: the consumer app (`web/`) or the board UI
 * (`ui/`, served as the admin app). Pure configuration parsing, kept apart from
 * the Express wiring in `ui-apps.ts` so `config.ts` stays dependency-light.
 */

export type UiAppName = "web" | "admin";

export type UiAppHostnames = { web: string[]; admin: string[] };

function parseList(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  return raw.split(",").map((value) => value.trim()).filter(Boolean);
}

function normalize(hostnames: readonly string[]): string[] {
  return Array.from(new Set(hostnames.map((value) => value.trim().toLowerCase()).filter(Boolean)));
}

/**
 * Environment (`PAPERCLIP_WEB_HOSTNAMES`, `PAPERCLIP_ADMIN_HOSTNAMES`, comma
 * separated) wins over the config file (`server.apps`). Returns null, meaning
 * "board UI on every host as before", when no web host name is configured.
 */
export function resolveUiAppHostnames(input: {
  webFromEnv?: string;
  adminFromEnv?: string;
  fromFile?: { web?: { hostnames?: string[] }; admin?: { hostnames?: string[] } };
}): UiAppHostnames | null {
  const web = normalize(parseList(input.webFromEnv) ?? input.fromFile?.web?.hostnames ?? []);
  if (web.length === 0) return null;
  const admin = normalize(parseList(input.adminFromEnv) ?? input.fromFile?.admin?.hostnames ?? []);
  const shared = web.filter((hostname) => admin.includes(hostname));
  if (shared.length > 0) {
    throw new Error(`UI app host names must not overlap: ${shared.join(", ")} is listed for both web and admin`);
  }
  return { web, admin };
}

/** The app for a request host name, or null for a host no app is configured for. */
export function pickUiApp(hostname: string | undefined, apps: UiAppHostnames): UiAppName | null {
  const host = (hostname ?? "").trim().toLowerCase();
  if (apps.web.includes(host)) return "web";
  if (apps.admin.includes(host)) return "admin";
  return null;
}
