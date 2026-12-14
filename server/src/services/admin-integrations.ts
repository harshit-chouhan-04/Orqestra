import { and, asc, desc, eq, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import {
  agentApiKeys,
  agents,
  authUsers,
  boardApiKeys,
  companies,
  connectionEventDeliveries,
  plugins,
  pluginWebhookDeliveries,
  toolApplications,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  TOOL_CONNECTION_ATTENTION_HEALTH_STATUSES,
  type AdminApiKeyKind,
  type AdminApiKeyListQuery,
  type AdminApiKeyPage,
  type AdminApiKeyState,
  type AdminConnectionListQuery,
  type AdminConnectionPage,
  type AdminDeliveryListQuery,
  type AdminDeliveryPage,
  type AdminDeliverySource,
  type AdminIntegrationsSummary,
} from "@paperclipai/shared";
import { redactSensitiveText } from "../redaction.js";
import { escapeLikePattern } from "./admin-people.js";
import { decodeWorkCursor, encodeWorkCursor, InvalidWorkCursorError } from "./admin-work.js";

/**
 * Read models for the Admin Console's integrations page
 * (doc/plans/2026-12-13-orqestra-admin-console.md §4.5 phase 5, §6). Metadata
 * only: never a key, its hash or scopes, a connection's config or credential
 * references, or a delivery's payload or headers. Instance-wide by nature; see
 * rules/company-scope-exceptions.mdc.
 */

const DAY_MS = 86_400_000;
const ERROR_MAX_CHARS = 300;

const iso = (value: Date | string | null | undefined) => (value ? new Date(value).toISOString() : null);
const timestamptz = (value: Date) => sql`${value.toISOString()}::timestamptz`;

/** An error a person may read: secrets removed first, then cut. */
export function adminErrorText(value: string | null | undefined): string | null {
  return value ? redactSensitiveText(value).slice(0, ERROR_MAX_CHARS) || null : null;
}

/** The last row of the previous page, or null. Throws InvalidWorkCursorError on a cursor this server did not issue. */
export function readCursor(cursor: string | undefined) {
  if (!cursor) return null;
  const decoded = decodeWorkCursor(cursor);
  if (!decoded) throw new InvalidWorkCursorError("Invalid cursor");
  return decoded;
}

/** The first `limit` of `limit + 1` rows, and the cursor of the last one when more exist. */
export function toPage<T extends { id: string; cursorAt: string }>(rows: T[], limit: number) {
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return { page, nextCursor: rows.length > limit && last ? encodeWorkCursor(last.cursorAt, last.id) : null };
}

// An archived connection is a removed one: the company's own needs-attention
// aggregation (tool-access/catalog/attention.ts) leaves it out, so it is neither
// listed nor counted here. A disabled connection stays in, as it does there.
const keptConnection = ne(toolConnections.status, "archived");
const unhealthyConnection = inArray(toolConnections.healthStatus, [...TOOL_CONNECTION_ATTENTION_HEALTH_STATUSES]);

export function adminIntegrationsService(db: Db) {
  async function connectionCounts(): Promise<AdminIntegrationsSummary["connections"]> {
    const [row] = await db.select({
      total: sql<number>`count(*)::int`,
      enabled: sql<number>`count(*) filter (where ${toolConnections.enabled})::int`,
      needingAttention: sql<number>`count(*) filter (where ${unhealthyConnection})::int`,
    }).from(toolConnections).where(keptConnection);
    return { total: row?.total ?? 0, enabled: row?.enabled ?? 0, needingAttention: row?.needingAttention ?? 0 };
  }

  /** Failed app events and plugin webhooks received in the last seven days. */
  async function failedDeliveries7d(now = new Date()): Promise<number> {
    const since = timestamptz(new Date(now.getTime() - 7 * DAY_MS));
    const [[events], [webhooks]] = await Promise.all([
      db.select({ count: sql<number>`count(*)::int` }).from(connectionEventDeliveries)
        .where(and(eq(connectionEventDeliveries.status, "failed"), sql`${connectionEventDeliveries.createdAt} >= ${since}`)),
      db.select({ count: sql<number>`count(*)::int` }).from(pluginWebhookDeliveries)
        .where(and(eq(pluginWebhookDeliveries.status, "failed"), sql`${pluginWebhookDeliveries.createdAt} >= ${since}`)),
    ]);
    return (events?.count ?? 0) + (webhooks?.count ?? 0);
  }

  /** Revoked wins over expired: a person ended it, whatever its date says. */
  const keyState = (revokedAt: typeof agentApiKeys.revokedAt | typeof boardApiKeys.revokedAt, expiresAt: typeof agentApiKeys.expiresAt | typeof boardApiKeys.expiresAt) =>
    sql<AdminApiKeyState>`case when ${revokedAt} is not null then 'revoked' when ${expiresAt} <= now() then 'expired' else 'active' end`;

  async function apiKeyCounts(): Promise<Record<AdminApiKeyState, number>> {
    const rows = await db.execute<{ state: AdminApiKeyState; count: number }>(sql`
      select state, count(*)::int as count from (
        select ${keyState(agentApiKeys.revokedAt, agentApiKeys.expiresAt)} as state from ${agentApiKeys}
        union all
        select ${keyState(boardApiKeys.revokedAt, boardApiKeys.expiresAt)} as state from ${boardApiKeys}
      ) keys group by state`);
    const counts: Record<AdminApiKeyState, number> = { active: 0, expired: 0, revoked: 0 };
    for (const row of rows) counts[row.state] = row.count;
    return counts;
  }

  async function summary(now = new Date()): Promise<AdminIntegrationsSummary> {
    const [connections, failed, apiKeys, pluginRows] = await Promise.all([
      connectionCounts(),
      failedDeliveries7d(now),
      apiKeyCounts(),
      // The plugin manager's own rule: an uninstalled plugin is not listed.
      db.select({
        id: plugins.id, pluginKey: plugins.pluginKey, version: plugins.version, status: plugins.status,
        lastError: plugins.lastError, updatedAt: plugins.updatedAt,
      }).from(plugins).where(ne(plugins.status, "uninstalled")).orderBy(asc(plugins.pluginKey)),
    ]);
    return {
      connections,
      failedDeliveries7d: failed,
      apiKeys,
      plugins: pluginRows.map((row) => ({ ...row, lastError: adminErrorText(row.lastError), updatedAt: row.updatedAt.toISOString() })),
    };
  }

  async function listConnections(query: AdminConnectionListQuery): Promise<AdminConnectionPage> {
    const conditions: SQL[] = [keptConnection];
    const search = query.query?.trim();
    if (search) {
      const pattern = `%${escapeLikePattern(search)}%`;
      conditions.push(or(
        sql`${toolConnections.name} ilike ${pattern} escape '\\'`,
        sql`${toolApplications.name} ilike ${pattern} escape '\\'`,
        sql`${companies.name} ilike ${pattern} escape '\\'`,
      )!);
    }
    if (query.attention === "true") conditions.push(unhealthyConnection);
    if (query.companyId) conditions.push(eq(toolConnections.companyId, query.companyId));
    const cursor = readCursor(query.cursor);
    if (cursor) conditions.push(sql`(${toolConnections.createdAt}, ${toolConnections.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`);
    const limit = query.limit ?? 50;
    // Explicit columns: never config, transport config or credential references.
    const rows = await db.select({
      id: toolConnections.id,
      name: toolConnections.name,
      applicationName: toolApplications.name,
      companyId: toolConnections.companyId,
      companyName: companies.name,
      status: toolConnections.status,
      enabled: toolConnections.enabled,
      healthStatus: toolConnections.healthStatus,
      needsAttention: sql<boolean>`${unhealthyConnection}`,
      healthMessage: toolConnections.healthMessage,
      healthCheckedAt: toolConnections.healthCheckedAt,
      createdAt: toolConnections.createdAt,
      cursorAt: sql<string>`${toolConnections.createdAt}::text`,
    }).from(toolConnections)
      .innerJoin(toolApplications, eq(toolApplications.id, toolConnections.applicationId))
      .innerJoin(companies, eq(companies.id, toolConnections.companyId))
      .where(and(...conditions))
      .orderBy(desc(toolConnections.createdAt), desc(toolConnections.id))
      .limit(limit + 1);
    const { page, nextCursor } = toPage(rows, limit);
    return {
      items: page.map(({ cursorAt: _cursorAt, ...row }) => ({
        ...row,
        healthMessage: adminErrorText(row.healthMessage),
        healthCheckedAt: iso(row.healthCheckedAt),
        createdAt: row.createdAt.toISOString(),
      })),
      nextCursor,
    };
  }

  /**
   * Run `branches` as one newest-first keyset page. Each branch is limited on
   * its own, so a page reads at most `limit + 1` rows of each table.
   */
  async function unionPage<T extends { id: string; cursorAt: string }>(branches: SQL[], limit: number) {
    const limited = branches.map((branch) => sql`(${branch} order by created_at desc, id desc limit ${limit + 1})`);
    const rows = await db.execute<T & Record<string, unknown>>(sql`
      select *, created_at::text as "cursorAt" from (${sql.join(limited, sql` union all `)}) merged
      order by created_at desc, id desc limit ${limit + 1}`);
    return toPage([...rows] as T[], limit);
  }

  async function listFailedDeliveries(query: AdminDeliveryListQuery): Promise<AdminDeliveryPage> {
    const cursor = readCursor(query.cursor);
    const filters = (table: typeof connectionEventDeliveries | typeof pluginWebhookDeliveries) => {
      const conditions: SQL[] = [sql`${table.status} = 'failed'`];
      if (query.companyId) conditions.push(sql`${table.companyId} = ${query.companyId}::uuid`);
      if (cursor) conditions.push(sql`(${table.createdAt}, ${table.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`);
      return sql.join(conditions, sql` and `);
    };
    const branches: SQL[] = [];
    if (query.source !== "plugin_webhook") {
      branches.push(sql`select ${connectionEventDeliveries.id} as id, 'app_event' as source, ${connectionEventDeliveries.provider} as provider,
          ${connectionEventDeliveries.event} as event, ${connectionEventDeliveries.companyId} as company_id, ${companies.name} as company_name,
          ${connectionEventDeliveries.attempts} as attempts, ${connectionEventDeliveries.lastError} as error, ${connectionEventDeliveries.createdAt} as created_at
        from ${connectionEventDeliveries} inner join ${companies} on ${companies.id} = ${connectionEventDeliveries.companyId}
        where ${filters(connectionEventDeliveries)}`);
    }
    if (query.source !== "app_event") {
      branches.push(sql`select ${pluginWebhookDeliveries.id} as id, 'plugin_webhook' as source, ${plugins.pluginKey} as provider,
          ${pluginWebhookDeliveries.webhookKey} as event, ${pluginWebhookDeliveries.companyId} as company_id, ${companies.name} as company_name,
          null::integer as attempts, ${pluginWebhookDeliveries.error} as error, ${pluginWebhookDeliveries.createdAt} as created_at
        from ${pluginWebhookDeliveries} inner join ${plugins} on ${plugins.id} = ${pluginWebhookDeliveries.pluginId}
        left join ${companies} on ${companies.id} = ${pluginWebhookDeliveries.companyId}
        where ${filters(pluginWebhookDeliveries)}`);
    }
    const { page, nextCursor } = await unionPage<{
      id: string; source: AdminDeliverySource; provider: string; event: string; company_id: string | null; company_name: string | null;
      attempts: number | null; error: string | null; cursorAt: string;
    }>(branches, query.limit ?? 50);
    return {
      items: page.map((row) => ({
        id: row.id,
        source: row.source,
        provider: row.provider,
        event: row.event,
        companyId: row.company_id,
        companyName: row.company_name,
        attempts: row.attempts,
        error: adminErrorText(row.error),
        createdAt: new Date(row.cursorAt).toISOString(),
      })),
      nextCursor,
    };
  }

  async function listApiKeys(query: AdminApiKeyListQuery): Promise<AdminApiKeyPage> {
    const cursor = readCursor(query.cursor);
    const filters = (table: typeof agentApiKeys | typeof boardApiKeys) => {
      const conditions: SQL[] = [sql`true`];
      if (query.state) conditions.push(sql`${keyState(table.revokedAt, table.expiresAt)} = ${query.state}`);
      if (query.companyId) conditions.push(sql`${table.companyId} = ${query.companyId}::uuid`);
      if (cursor) conditions.push(sql`(${table.createdAt}, ${table.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`);
      return sql.join(conditions, sql` and `);
    };
    // Explicit columns: never key_hash, scopes or scope_config.
    const columns = (table: typeof agentApiKeys | typeof boardApiKeys) => sql`${table.id} as id, ${table.name} as name,
      ${table.companyId} as company_id, ${companies.name} as company_name, ${keyState(table.revokedAt, table.expiresAt)} as state,
      ${table.createdAt} as created_at, ${table.lastUsedAt}::text as last_used_at, ${table.expiresAt}::text as expires_at`;
    const branches: SQL[] = [];
    if (query.kind !== "person") {
      branches.push(sql`select ${columns(agentApiKeys)}, 'agent' as kind, ${agentApiKeys.agentId}::text as owner_id, ${agents.name} as owner_name
        from ${agentApiKeys} inner join ${agents} on ${agents.id} = ${agentApiKeys.agentId}
        inner join ${companies} on ${companies.id} = ${agentApiKeys.companyId}
        where ${filters(agentApiKeys)}`);
    }
    if (query.kind !== "agent") {
      branches.push(sql`select ${columns(boardApiKeys)}, 'person' as kind, ${boardApiKeys.userId} as owner_id, ${authUsers.name} as owner_name
        from ${boardApiKeys} inner join ${authUsers} on ${authUsers.id} = ${boardApiKeys.userId}
        left join ${companies} on ${companies.id} = ${boardApiKeys.companyId}
        where ${filters(boardApiKeys)}`);
    }
    const { page, nextCursor } = await unionPage<{
      id: string; kind: AdminApiKeyKind; name: string; owner_id: string; owner_name: string | null; company_id: string | null;
      company_name: string | null; state: AdminApiKeyState; last_used_at: string | null; expires_at: string | null; cursorAt: string;
    }>(branches, query.limit ?? 50);
    return {
      items: page.map((row) => ({
        id: row.id,
        kind: row.kind,
        name: row.name,
        ownerId: row.owner_id,
        ownerName: row.owner_name,
        companyId: row.company_id,
        companyName: row.company_name,
        state: row.state,
        createdAt: new Date(row.cursorAt).toISOString(),
        lastUsedAt: iso(row.last_used_at),
        expiresAt: iso(row.expires_at),
      })),
      nextCursor,
    };
  }

  return { connectionCounts, failedDeliveries7d, summary, listConnections, listFailedDeliveries, listApiKeys };
}
