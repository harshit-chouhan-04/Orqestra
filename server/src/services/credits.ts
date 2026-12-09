import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { creditLedgerEntries, issues, type Db } from "@paperclipai/db";
import {
  creditsToMicro,
  resolveCreditsSettings,
  type CompanyCreditsResponse,
  type CreditLedgerKind,
  type CreditLedgerPage,
  type CreditsSettings,
} from "@paperclipai/shared";
import { instanceSettingsService } from "./instance-settings.js";

/**
 * Workspace credits (doc/plans/2026-12-09-orqestra-saas-step2-credits.md).
 * The ledger is append-only, and the balance is the sum of a company's entries.
 * Every write carries an idempotency key that is unique per company, so writing
 * the same grant, charge or fee twice changes nothing.
 */

type DbOrTx = Pick<Db, "select" | "insert" | "execute">;

export interface CreditEntryInput {
  companyId: string;
  kind: CreditLedgerKind;
  amountMicro: bigint;
  idempotencyKey: string;
  costEventId?: string | null;
  heartbeatRunId?: string | null;
  issueId?: string | null;
  rate?: Record<string, unknown> | null;
  createdByUserId?: string | null;
  note?: string | null;
}

/** Writes one entry; a second write with the same key is a no-op. True when this call wrote it. */
export async function writeCreditEntry(db: DbOrTx, input: CreditEntryInput): Promise<boolean> {
  const rows = await db
    .insert(creditLedgerEntries)
    .values({
      companyId: input.companyId,
      kind: input.kind,
      amountMicro: input.amountMicro,
      idempotencyKey: input.idempotencyKey,
      costEventId: input.costEventId ?? null,
      heartbeatRunId: input.heartbeatRunId ?? null,
      issueId: input.issueId ?? null,
      rate: input.rate ?? null,
      createdByUserId: input.createdByUserId ?? null,
      note: input.note ?? null,
    })
    .onConflictDoNothing({ target: [creditLedgerEntries.companyId, creditLedgerEntries.idempotencyKey] })
    .returning({ id: creditLedgerEntries.id });
  return rows.length > 0;
}

export async function creditBalanceMicro(db: DbOrTx, companyId: string): Promise<bigint> {
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${creditLedgerEntries.amountMicro}), 0)::text` })
    .from(creditLedgerEntries)
    .where(eq(creditLedgerEntries.companyId, companyId));
  return BigInt(row?.total ?? "0");
}

export const SIGNUP_GRANT_KEY = "signup-grant";

/**
 * The starting grant for a personal workspace. Safe to call on every visit:
 * the key makes it happen once. With credits off, or a zero grant, it writes nothing.
 */
export async function ensureSignupGrant(db: DbOrTx, companyId: string, settings: CreditsSettings): Promise<boolean> {
  if (!settings.enabled || settings.signupGrantCredits <= 0) return false;
  return writeCreditEntry(db, {
    companyId,
    kind: "grant",
    amountMicro: creditsToMicro(settings.signupGrantCredits),
    idempotencyKey: SIGNUP_GRANT_KEY,
    note: "Starting credits",
  });
}

/** A ledger page cursor is the id of the last entry shown. */
export function decodeLedgerCursor(raw: unknown): string | null {
  return typeof raw === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw) ? raw : null;
}

export function creditsService(db: Db) {
  const settingsService = instanceSettingsService(db);

  async function settings(): Promise<CreditsSettings> {
    return resolveCreditsSettings((await settingsService.getGeneral()).credits);
  }

  return {
    settings,

    async summary(companyId: string): Promise<CompanyCreditsResponse> {
      const resolved = await settings();
      return {
        enabled: resolved.enabled,
        balanceMicro: (await creditBalanceMicro(db, companyId)).toString(),
        creditValueUsdCents: resolved.creditValueUsdCents,
        signupGrantCredits: resolved.signupGrantCredits,
      };
    },

    async ledger(companyId: string, options: { cursor?: string | null; limit?: number } = {}): Promise<CreditLedgerPage> {
      const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
      const cursor = options.cursor;
      const rows = await db
        .select({
          id: creditLedgerEntries.id,
          kind: creditLedgerEntries.kind,
          amountMicro: creditLedgerEntries.amountMicro,
          issueId: creditLedgerEntries.issueId,
          issueTitle: issues.title,
          heartbeatRunId: creditLedgerEntries.heartbeatRunId,
          note: creditLedgerEntries.note,
          createdAt: creditLedgerEntries.createdAt,
        })
        .from(creditLedgerEntries)
        .leftJoin(issues, and(eq(issues.id, creditLedgerEntries.issueId), eq(issues.companyId, companyId)))
        .where(and(
          eq(creditLedgerEntries.companyId, companyId),
          // Compared in the database, at full timestamp precision.
          cursor
            ? sql`(${creditLedgerEntries.createdAt}, ${creditLedgerEntries.id}) < (
                select c.created_at, c.id from credit_ledger_entries c
                where c.id = ${cursor} and c.company_id = ${companyId})`
            : undefined,
        ))
        .orderBy(desc(creditLedgerEntries.createdAt), desc(creditLedgerEntries.id))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        entries: page.map((row) => ({
          id: row.id,
          kind: row.kind as CreditLedgerKind,
          amountMicro: row.amountMicro.toString(),
          issueId: row.issueId,
          issueTitle: row.issueTitle ?? null,
          heartbeatRunId: row.heartbeatRunId,
          note: row.note,
          createdAt: row.createdAt.toISOString(),
        })),
        nextCursor: rows.length > limit && last ? last.id : null,
      };
    },

    /** An instance admin adds or removes credits. Each call is a new entry. */
    async adjust(companyId: string, input: { amountCredits: number; note: string; userId: string | null }) {
      const id = randomUUID();
      await writeCreditEntry(db, {
        companyId,
        kind: "adjustment",
        amountMicro: creditsToMicro(input.amountCredits),
        idempotencyKey: `adjustment:${id}`,
        createdByUserId: input.userId,
        note: input.note,
      });
      return { balanceMicro: (await creditBalanceMicro(db, companyId)).toString() };
    },
  };
}
