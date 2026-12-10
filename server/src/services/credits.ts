import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { agents, budgetReservations, costEvents, creditLedgerEntries, fastResponseRequests, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import {
  costCentsToCreditMicro,
  creditsToMicro,
  formatMicroCredits,
  resolveCreditsSettings,
  type CompanyCreditsResponse,
  type CreditTransferResponse,
  type CreditLedgerKind,
  type CreditLedgerPage,
  type CreditRate,
  type CreditsSettings,
  type MoneyInput,
} from "@paperclipai/shared";
import { instanceSettingsService } from "./instance-settings.js";
import { findWorkspaceModelKey } from "./workspace-model-key.js";
import { isConsumerWorkspace } from "./consumer-workspace.js";
import { unprocessable } from "../errors.js";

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

export async function loadCreditsSettings(db: Db): Promise<CreditsSettings> {
  return resolveCreditsSettings((await instanceSettingsService(db).getGeneral()).credits);
}

/** Stop code for work refused because the workspace has no credits left. */
export const CREDITS_EXHAUSTED = "credits_exhausted" as const;

export const CREDITS_EXHAUSTED_MESSAGE = "This workspace is out of credits, so the work was not started.";

export interface CreditsAdmissionBlock {
  code: typeof CREDITS_EXHAUSTED;
  message: string;
  availableMicro: bigint;
  requiredMicro: bigint;
}

/**
 * The check before work charged in credits starts (credits plan, section 5).
 * Available credits are the balance less every held reservation for credit work
 * (runs of platform-key agents and quick replies on our key), each counted at
 * least at the minimum to start. New work needs its own reservation, or that
 * minimum, to fit. Callers that must not race run it under the admission lock.
 * With credits off it never blocks.
 */
export async function creditsAdmissionBlock(
  db: DbOrTx,
  companyId: string,
  options: { reservationCents?: MoneyInput | null; excludeRunId?: string | null; excludeFastResponseRequestId?: string | null;
    settings?: CreditsSettings } = {},
): Promise<CreditsAdmissionBlock | null> {
  const settings = options.settings ?? await loadCreditsSettings(db as Db);
  if (!settings.enabled) return null;
  const rate: CreditRate = { markup: settings.markup, creditValueUsdCents: settings.creditValueUsdCents };
  const minimum = creditsToMicro(settings.minimumToStartCredits);
  const atLeastMinimum = (cents: MoneyInput | null | undefined) => {
    const micro = cents == null ? 0n : costCentsToCreditMicro(cents, rate);
    return micro > minimum ? micro : minimum;
  };
  // On the workspace's own key a run costs only the platform fee (credits plan, section 5).
  const ownKey = await findWorkspaceModelKey(db as Db, companyId);
  const feeMicro = creditsToMicro(settings.ownKeyFee.runCredits);
  const platformRuns = db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
    .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
    .where(and(eq(heartbeatRuns.companyId, companyId), sql`${agents.runtimeConfig}->>'platformInference' = 'true'`));
  const platformReplies = db.select({ id: fastResponseRequests.id }).from(fastResponseRequests)
    .where(and(eq(fastResponseRequests.companyId, companyId), eq(fastResponseRequests.provider, "openrouter_platform")));
  const rows = await db.select({ amountCents: budgetReservations.amountCents, runId: budgetReservations.runId }).from(budgetReservations).where(and(
    eq(budgetReservations.companyId, companyId),
    eq(budgetReservations.state, "held"),
    or(inArray(budgetReservations.runId, platformRuns), inArray(budgetReservations.fastResponseRequestId, platformReplies)),
    options.excludeRunId ? or(isNull(budgetReservations.runId), ne(budgetReservations.runId, options.excludeRunId)) : undefined,
    options.excludeFastResponseRequestId
      ? or(isNull(budgetReservations.fastResponseRequestId), ne(budgetReservations.fastResponseRequestId, options.excludeFastResponseRequestId))
      : undefined,
  ));
  const heldMicro = rows.reduce((sum, row) => sum + (ownKey && row.runId ? feeMicro : atLeastMinimum(row.amountCents)), 0n);
  const availableMicro = (await creditBalanceMicro(db, companyId)) - heldMicro;
  // Quick replies stay on Orqestra's key, so they still need their reservation.
  const forReply = Boolean(options.excludeFastResponseRequestId);
  const requiredMicro = ownKey && !forReply ? feeMicro : atLeastMinimum(options.reservationCents);
  if (availableMicro >= requiredMicro) return null;
  return { code: CREDITS_EXHAUSTED, message: CREDITS_EXHAUSTED_MESSAGE, availableMicro, requiredMicro };
}

export const usageCreditKey = (costEventId: string) => `usage:${costEventId}`;
export const runFeeCreditKey = (runId: string) => `fee:run:${runId}`;

/**
 * The platform fee for a run on the workspace's own key (credits plan, section 4),
 * written with the run's cost. The key `fee:run:<runId>` charges a run once.
 */
export async function chargeOwnKeyRunFee(
  db: DbOrTx,
  run: { id: string; companyId: string; issueId: string | null },
  settings?: CreditsSettings,
): Promise<boolean> {
  const resolved = settings ?? await loadCreditsSettings(db as Db);
  if (!resolved.enabled || resolved.ownKeyFee.runCredits <= 0) return false;
  return writeCreditEntry(db, {
    companyId: run.companyId,
    kind: "fee",
    amountMicro: -creditsToMicro(resolved.ownKeyFee.runCredits),
    idempotencyKey: runFeeCreditKey(run.id),
    heartbeatRunId: run.id,
    issueId: run.issueId,
  });
}

/**
 * Charges a cost row that Orqestra's own key paid for, in the transaction that
 * wrote it. Rows paid any other way, or written while credits are off, are never
 * charged. The key `usage:<costEventId>` makes a replay charge nothing.
 * A zero-cost row still gets an entry, so a later correction knows its rate.
 */
export async function chargeUsageForCostEvent(
  db: Db,
  event: { id: string; companyId: string; paidBy: string; heartbeatRunId: string | null; issueId: string | null },
  costCents: MoneyInput,
  settings?: CreditsSettings,
): Promise<boolean> {
  if (event.paidBy !== "platform") return false;
  const resolved = settings ?? await loadCreditsSettings(db);
  if (!resolved.enabled) return false;
  const rate: CreditRate = { markup: resolved.markup, creditValueUsdCents: resolved.creditValueUsdCents };
  return writeCreditEntry(db, {
    companyId: event.companyId,
    kind: "usage",
    amountMicro: -costCentsToCreditMicro(costCents, rate),
    idempotencyKey: usageCreditKey(event.id),
    costEventId: event.id,
    heartbeatRunId: event.heartbeatRunId,
    issueId: event.issueId,
    rate: { ...rate, costCents: String(costCents) },
  });
}

/**
 * A corrected cost row (`cost_adjustments`) moves its charge to the corrected
 * amount, at the rate of the original charge. Rows that were never charged
 * stay uncharged. The caller holds the cost row's lock.
 */
export async function chargeCreditCorrection(
  db: Db,
  input: { companyId: string; costEventId: string; adjustmentId: string; correctedCents: MoneyInput },
): Promise<boolean> {
  const [usage] = await db.select().from(creditLedgerEntries).where(and(
    eq(creditLedgerEntries.companyId, input.companyId),
    eq(creditLedgerEntries.costEventId, input.costEventId),
    eq(creditLedgerEntries.kind, "usage"),
  ));
  if (!usage) return false;
  const stored = usage.rate ?? {};
  const rate: CreditRate = { markup: Number(stored.markup), creditValueUsdCents: Number(stored.creditValueUsdCents) };
  if (!(rate.markup > 0) || !(rate.creditValueUsdCents > 0)) return false;
  const [charged] = await db.select({ total: sql<string>`coalesce(sum(${creditLedgerEntries.amountMicro}), 0)::text` })
    .from(creditLedgerEntries).where(and(
      eq(creditLedgerEntries.companyId, input.companyId),
      eq(creditLedgerEntries.costEventId, input.costEventId),
    ));
  const delta = -costCentsToCreditMicro(input.correctedCents, rate) - BigInt(charged?.total ?? "0");
  if (delta === 0n) return false;
  return writeCreditEntry(db, {
    companyId: input.companyId,
    kind: "adjustment",
    amountMicro: delta,
    idempotencyKey: `correction:${input.adjustmentId}`,
    costEventId: input.costEventId,
    heartbeatRunId: usage.heartbeatRunId,
    issueId: usage.issueId,
    rate: { ...rate, costCents: String(input.correctedCents) },
    note: "Charge corrected",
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
        // Only consumer workspaces (personal or team) run on Orqestra's key; others use their own setup.
        canStart: !(await isConsumerWorkspace(db, companyId)) || !(await creditsAdmissionBlock(db, companyId, { settings: resolved })),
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
          usageKind: costEvents.usageKind,
          note: creditLedgerEntries.note,
          createdAt: creditLedgerEntries.createdAt,
        })
        .from(creditLedgerEntries)
        .leftJoin(issues, and(eq(issues.id, creditLedgerEntries.issueId), eq(issues.companyId, companyId)))
        .leftJoin(costEvents, and(eq(costEvents.id, creditLedgerEntries.costEventId), eq(costEvents.companyId, companyId)))
        .where(and(
          eq(creditLedgerEntries.companyId, companyId),
          // A zero charge only anchors a later correction; it is not history.
          or(ne(creditLedgerEntries.kind, "usage"), ne(creditLedgerEntries.amountMicro, 0n)),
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
          usageKind: row.usageKind ?? null,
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

    /**
     * Moves credits between two workspaces (SaaS step 3): a `transfer_out` in
     * one and a `transfer_in` in the other, in one transaction, under one key.
     * A lock on the source makes concurrent moves check the balance in turn,
     * so they cannot together spend more than it holds. The route decides who
     * may move what.
     */
    async transfer(input: {
      fromCompanyId: string; toCompanyId: string; amountCredits: number; requestId: string;
      userId: string; fromName: string; toName: string;
    }): Promise<CreditTransferResponse> {
      const amountMicro = creditsToMicro(input.amountCredits);
      const key = `transfer:${input.requestId}`;
      const moved = await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`paperclip:credits-transfer:${input.fromCompanyId}`}, 0))`);
        const [done] = await tx.select({ id: creditLedgerEntries.id }).from(creditLedgerEntries).where(and(
          eq(creditLedgerEntries.companyId, input.fromCompanyId), eq(creditLedgerEntries.idempotencyKey, key)));
        if (done) return false;
        const balance = await creditBalanceMicro(tx, input.fromCompanyId);
        if (balance < amountMicro) {
          throw unprocessable(`Your workspace has ${formatMicroCredits(balance < 0n ? 0n : balance)} credits, so it cannot move ${formatMicroCredits(amountMicro)}.`, {
            code: "insufficient_credits", balanceMicro: balance.toString(),
          });
        }
        await writeCreditEntry(tx, {
          companyId: input.fromCompanyId, kind: "transfer_out", amountMicro: -amountMicro, idempotencyKey: key,
          createdByUserId: input.userId, note: `Moved to ${input.toName}`,
        });
        await writeCreditEntry(tx, {
          companyId: input.toCompanyId, kind: "transfer_in", amountMicro, idempotencyKey: key,
          createdByUserId: input.userId, note: `Moved from ${input.fromName}`,
        });
        return true;
      });
      return {
        fromBalanceMicro: (await creditBalanceMicro(db, input.fromCompanyId)).toString(),
        toBalanceMicro: (await creditBalanceMicro(db, input.toCompanyId)).toString(),
        moved,
      };
    },
  };
}
