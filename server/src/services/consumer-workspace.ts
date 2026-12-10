import { eq } from "drizzle-orm";
import { companies, type Db } from "@paperclipai/db";

/**
 * A consumer workspace is one that people use through the consumer app: a
 * personal workspace, or a team someone created there (SaaS steps 1 and 3).
 * These run on Orqestra's key and spend credits. A company an admin created is
 * neither, and keeps its own AI setup.
 */
export function isConsumerWorkspaceRow(row: { personalOwnerUserId: string | null; teamCreatorUserId: string | null }): boolean {
  return Boolean(row.personalOwnerUserId || row.teamCreatorUserId);
}

export async function isConsumerWorkspace(db: Db, companyId: string): Promise<boolean> {
  const [row] = await db
    .select({ personalOwnerUserId: companies.personalOwnerUserId, teamCreatorUserId: companies.teamCreatorUserId })
    .from(companies)
    .where(eq(companies.id, companyId));
  return row ? isConsumerWorkspaceRow(row) : false;
}
