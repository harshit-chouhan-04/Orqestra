import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { companies, connectionGrants, toolConnections, type Db } from "@paperclipai/db";
import type { AiConnectionBinding } from "@paperclipai/shared";

/**
 * A workspace's own OpenRouter key (credits plan, section 4): the newest shared
 * OpenRouter API-key connection of a personal workspace. It is an ordinary AI
 * connection; this module only finds it, so runs that would use Orqestra's key
 * use it instead, and the apps can show its state.
 */
export interface WorkspaceModelKey {
  connectionId: string;
  grantId: string;
  name: string;
  /** `refused` once OpenRouter turned the key down during a run. */
  status: "ok" | "refused";
  message: string | null;
  createdAt: Date;
}

export async function findWorkspaceModelKey(db: Db, companyId: string): Promise<WorkspaceModelKey | null> {
  const [company] = await db.select({ owner: companies.personalOwnerUserId }).from(companies).where(eq(companies.id, companyId));
  if (!company?.owner) return null;
  const [row] = await db
    .select({
      connectionId: toolConnections.id,
      grantId: connectionGrants.id,
      name: toolConnections.name,
      grantStatus: connectionGrants.status,
      healthStatus: toolConnections.healthStatus,
      healthMessage: toolConnections.healthMessage,
      createdAt: toolConnections.createdAt,
    })
    .from(toolConnections)
    .innerJoin(connectionGrants, and(
      eq(connectionGrants.connectionId, toolConnections.id),
      eq(connectionGrants.companyId, toolConnections.companyId),
    ))
    .where(and(
      eq(toolConnections.companyId, companyId),
      eq(toolConnections.connectionPurpose, "ai"),
      eq(toolConnections.credentialPolicy, "shared"),
      ne(toolConnections.status, "archived"),
      sql`${toolConnections.config}->'ai'->>'provider' = 'openrouter'`,
      sql`${toolConnections.config}->'ai'->>'method' = 'api_key'`,
      sql`${toolConnections.config}->'ai'->'routing' is null`,
      eq(connectionGrants.kind, "organization"),
      inArray(connectionGrants.status, ["active", "needs_reauthorization"]),
    ))
    .orderBy(desc(toolConnections.createdAt))
    .limit(1);
  if (!row) return null;
  const refused = row.grantStatus !== "active" || row.healthStatus === "error";
  return {
    connectionId: row.connectionId,
    grantId: row.grantId,
    name: row.name,
    status: refused ? "refused" : "ok",
    message: refused ? row.healthMessage : null,
    createdAt: row.createdAt,
  };
}

/** The binding a run on Orqestra's key takes instead, when the workspace has its own key. */
export function workspaceModelKeyBinding(key: Pick<WorkspaceModelKey, "connectionId" | "grantId">): AiConnectionBinding {
  return { mode: "shared", provider: "openrouter", method: "api_key", connectionId: key.connectionId, grantId: key.grantId };
}
