import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { toolConnectionInstalls, toolConnections, type Db } from "@paperclipai/db";
import {
  APP_STORE_DEFINITIONS,
  consumerConnectMethod,
  isConnectorFeatureEnabled,
  isMemoryConnectorId,
  isToolConnectionAttentionHealth,
  type AppDefinition,
  type ConsumerAppView,
  type ConsumerAppsView,
  type ConsumerConnectApp,
  type ConsumerConnectResult,
} from "@paperclipai/shared";
import { conflict, HttpError, notFound, unprocessable } from "../../errors.js";
import { instanceSettingsService } from "../instance-settings.js";
import { appWithPaperclipCloudConnectorAvailability } from "../paperclip-cloud-connector.js";
import type { toolAccessService } from "../tool-access.js";
import { oauthClientConfig } from "./oauth/client-settings.js";
import type { ActorInfo } from "./types.js";

type ToolAccess = ReturnType<typeof toolAccessService>;

export interface ConsumerAppsDeps {
  /** Cloud connector profiles this deployment offers, as the gallery reads them. */
  cloudConnectorProfiles: () => Promise<readonly string[]>;
  cloudHosted: () => boolean;
}

/**
 * Apps a person connects from the consumer app
 * (doc/plans/2026-12-11-orqestra-saas-app-connections.md). Every connection
 * made here is the workspace's shared account (an organization grant) and is
 * offered to every agent with the app's recommended tool defaults. It drives
 * the tool-access service; it adds no rules of its own.
 */
export function consumerAppsService(db: Db, toolAccess: ToolAccess, deps: ConsumerAppsDeps) {
  async function catalog(): Promise<AppDefinition[]> {
    const [settings, profiles] = await Promise.all([
      instanceSettingsService(db).getExperimental(),
      deps.cloudConnectorProfiles(),
    ]);
    const cloudHosted = deps.cloudHosted();
    return APP_STORE_DEFINITIONS
      // Only apps an agent calls as tools: chat channels, model providers and
      // sandboxes are not apps a person connects here.
      .filter((app) => app.methods.some((method) => method.transport === "mcp_remote" && (method.purpose ?? "tool") === "tool"))
      .filter((app) => (settings.enableMemoryConnectors || !isMemoryConnectorId(app.slug)) && isConnectorFeatureEnabled(app, settings))
      .map((app) => appWithPaperclipCloudConnectorAvailability(app, profiles, cloudHosted));
  }

  const capabilities = { oauthClientConfigured: (slug: string) => Boolean(oauthClientConfig(slug).clientId) };

  /** The workspace's shared, active connection per app, newest first. */
  async function sharedConnections(companyId: string, slugs?: string[]) {
    const slugExpr = sql<string>`${toolConnections.config} ->> 'sourceTemplateKey'`;
    const rows = await db
      .select({
        id: toolConnections.id,
        slug: slugExpr,
        healthStatus: toolConnections.healthStatus,
        createdAt: toolConnections.createdAt,
      })
      .from(toolConnections)
      .where(and(
        eq(toolConnections.companyId, companyId),
        eq(toolConnections.status, "active"),
        eq(toolConnections.connectionPurpose, "tool"),
        eq(toolConnections.credentialPolicy, "shared"),
        ...(slugs ? [inArray(slugExpr, slugs)] : []),
      ))
      .orderBy(desc(toolConnections.createdAt));
    const bySlug = new Map<string, (typeof rows)[number]>();
    for (const row of rows) if (row.slug && !bySlug.has(row.slug)) bySlug.set(row.slug, row);
    return bySlug;
  }

  function view(app: AppDefinition, connection: { id: string; healthStatus: string; createdAt: Date } | undefined): ConsumerAppView {
    return {
      slug: app.slug,
      name: app.name,
      description: app.description,
      categories: app.categories,
      logoUrl: app.branding.logoUrl,
      darkLogoUrl: app.branding.darkLogoUrl ?? null,
      featured: app.featured === true,
      method: consumerConnectMethod(app, capabilities),
      connection: connection
        ? {
          id: connection.id,
          needsAttention: isToolConnectionAttentionHealth(connection.healthStatus as never),
          connectedAt: connection.createdAt.toISOString(),
        }
        : null,
    };
  }

  async function appFor(slug: string) {
    const app = (await catalog()).find((entry) => entry.slug === slug);
    if (!app) throw notFound("App not found");
    return app;
  }

  return {
    async list(companyId: string, canManage: boolean): Promise<ConsumerAppsView> {
      const [apps, connections] = await Promise.all([catalog(), sharedConnections(companyId)]);
      return { canManage, apps: apps.map((app) => view(app, connections.get(app.slug))) };
    },

    /**
     * OAuth: makes the draft connection, offers it to every agent before
     * sign-in (the callback otherwise leaves remote MCP apps with no agents),
     * and returns the provider's address. A key or URL: connects and finishes
     * at once.
     */
    async connect(
      companyId: string,
      slug: string,
      body: ConsumerConnectApp,
      actor: ActorInfo,
      oauth: { redirectUri: () => string; returnTo: string | null },
    ): Promise<ConsumerConnectResult> {
      const app = await appFor(slug);
      const method = consumerConnectMethod(app, capabilities);
      if (!method) throw unprocessable("This app isn't available on this Orqestra yet", { code: "app_not_available" });
      if (method.kind === "api_key") {
        const missing = method.fields.filter((field) => !body.credentialValues?.[field.key]?.trim());
        if (missing.length > 0) throw unprocessable(`Enter ${missing.map((field) => field.label).join(" and ")}`, { code: "app_fields_missing" });
      }
      if (method.linkRequired && !body.link) throw unprocessable("Paste the address the app gave you", { code: "app_fields_missing" });
      const existing = (await sharedConnections(companyId, [slug])).get(slug);
      if (existing && method.kind === "none" && !isToolConnectionAttentionHealth(existing.healthStatus as never)) {
        throw conflict(`${app.name} is already connected`, { code: "app_already_connected" });
      }
      const result = await toolAccess.connectGalleryApp(companyId, {
        galleryKey: slug,
        connectionMethodKey: method.methodKey,
        grantKind: "organization",
        ...(method.kind === "api_key" ? { credentialValues: body.credentialValues } : {}),
        ...(method.linkRequired ? { link: body.link } : {}),
        ...(existing ? { reconnectConnectionId: existing.id } : {}),
      }, actor);

      if (result.auth?.kind === "oauth") {
        await db.insert(toolConnectionInstalls).values({
          companyId,
          connectionId: result.connectionId,
          targetType: "company",
          targetId: companyId,
          createdByUserId: actor.actorType === "user" ? actor.actorId : null,
        }).onConflictDoNothing();
        try {
          const start = await toolAccess.startOAuth(companyId, result.connectionId, {
            redirectUri: oauth.redirectUri(),
            actor,
            ...(oauth.returnTo ? { returnTo: oauth.returnTo } : {}),
          });
          return { status: "authorize", authorizeUrl: start.authorizationUrl, connectionId: result.connectionId };
        } catch (error) {
          const code = error instanceof HttpError ? String((error.details as { code?: unknown } | undefined)?.code ?? "") : "";
          if (code.startsWith("oauth_manual_client") || code === "oauth_instance_client_endpoint_mismatch") {
            throw unprocessable("This app isn't available on this Orqestra yet", { code: "app_not_available" });
          }
          throw error;
        }
      }

      const askFirst = new Set(Array.isArray(result.suggestedDefaults?.askFirstRiskLevels)
        ? result.suggestedDefaults.askFirstRiskLevels
        : []);
      const offered = result.catalog.filter((entry) => entry.status === "active");
      await toolAccess.finishGalleryAppConnection(companyId, result.connectionId, {
        enabledCatalogEntryIds: offered.map((entry) => entry.id),
        askFirstCatalogEntryIds: offered.filter((entry) => askFirst.has(entry.riskLevel)).map((entry) => entry.id),
        access: "all_agents",
      }, actor);
      const connection = (await sharedConnections(companyId, [slug])).get(slug);
      return { status: "connected", app: view(app, connection) };
    },

    /** The shared connection to remove, or a 404 when the app isn't connected. */
    async connectionFor(companyId: string, slug: string) {
      await appFor(slug);
      const connection = (await sharedConnections(companyId, [slug])).get(slug);
      if (!connection) throw notFound("This app isn't connected");
      return connection.id;
    },

    async view(companyId: string, slug: string) {
      const app = await appFor(slug);
      return view(app, (await sharedConnections(companyId, [slug])).get(slug));
    },
  };
}

