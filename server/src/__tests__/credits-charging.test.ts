import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agents, budgetReservations, companies, costEvents, createDb, creditLedgerEntries, heartbeatRuns, issues, projects } from "@paperclipai/db";
import { createMissionUnitOfWork } from "../modules/missions/adapters/platform.js";
import { costCentsToCreditMicro } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { withOperationAccountingTransaction } from "../services/accounting-transaction.js";
import { applyCostCorrectionInTransaction } from "../services/accounting-corrections.js";
import { costService, createCostEventInTransaction, resolveCostPaidBy } from "../services/costs.js";
import { creditBalanceMicro, creditsAdmissionBlock, creditsService, writeCreditEntry } from "../services/credits.js";
import { instanceSettingsService } from "../services/instance-settings.js";

describe("costCentsToCreditMicro", () => {
  it("applies the markup and credit value exactly, rounding up", () => {
    const rate = { markup: 2, creditValueUsdCents: 1 };
    expect(costCentsToCreditMicro("1", rate)).toBe(2_000_000n);
    expect(costCentsToCreditMicro("0.0000001", rate)).toBe(1n);
    expect(costCentsToCreditMicro("0", rate)).toBe(0n);
    expect(costCentsToCreditMicro("3", { markup: 1.5, creditValueUsdCents: 0.5 })).toBe(9_000_000n);
    // 1 cent × 1 ÷ 3 = 0.333… credits: rounded up, never down.
    expect(costCentsToCreditMicro("1", { markup: 1, creditValueUsdCents: 3 })).toBe(333_334n);
  });
});

describe("resolveCostPaidBy", () => {
  it("prefers the writer, then the run, then the billing type and AI connection", () => {
    expect(resolveCostPaidBy({ explicit: "platform", runContext: { paidBy: "workspace" } })).toBe("platform");
    expect(resolveCostPaidBy({ runContext: { paidBy: "platform" } })).toBe("platform");
    expect(resolveCostPaidBy({ runContext: { paidBy: "bogus" }, billingType: "metered_api" })).toBe("unknown");
    expect(resolveCostPaidBy({ billingType: "subscription_included" })).toBe("subscription");
    expect(resolveCostPaidBy({ runContext: { aiConnection: { method: "subscription" } } })).toBe("subscription");
    expect(resolveCostPaidBy({ runContext: { aiConnection: { method: "api_key" } } })).toBe("workspace");
    expect(resolveCostPaidBy({})).toBe("unknown");
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("credits charging", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-credits-charging-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    await instanceSettingsService(db).updateGeneral({ credits: { enabled: true, markup: 2, creditValueUsdCents: 1 } });
  });

  async function newRun(contextSnapshot: Record<string, unknown>) {
    const prefix = `C${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const [company] = await db.insert(companies).values({ name: "Charging test", issuePrefix: prefix }).returning({ id: companies.id });
    const companyId = company!.id;
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Writer", adapterType: "process" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "succeeded", contextSnapshot });
    return { companyId, agentId, runId };
  }

  function receipt(ids: { agentId: string; runId: string }, costCents: string, key = `heartbeat:${ids.runId}:final`) {
    return {
      idempotencyKey: key, agentId: ids.agentId, heartbeatRunId: ids.runId,
      provider: "openrouter", biller: "openrouter", billingType: "metered_api", costStatus: "reported",
      model: "openrouter/test-model", inputTokens: 10, outputTokens: 5, costCents, occurredAt: new Date(),
    };
  }

  async function record(companyId: string, data: ReturnType<typeof receipt>) {
    return withOperationAccountingTransaction(db, companyId, (tx, publications) =>
      createCostEventInTransaction(tx, companyId, data, publications, undefined, { deferBudgetEvaluation: true }));
  }

  const byAmount = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);

  const entriesFor = (companyId: string) =>
    db.select().from(creditLedgerEntries).where(eq(creditLedgerEntries.companyId, companyId));

  it("charges a cost our key paid for exactly once, at the configured rate", async () => {
    const ids = await newRun({ paidBy: "platform" });
    const report = receipt(ids, "12.5");
    const event = await record(ids.companyId, report);
    await record(ids.companyId, report);

    expect(event.paidBy).toBe("platform");
    expect(await entriesFor(ids.companyId)).toEqual([expect.objectContaining({
      kind: "usage", amountMicro: -25_000_000n, idempotencyKey: `usage:${event.id}`,
      costEventId: event.id, heartbeatRunId: ids.runId,
      rate: { markup: 2, creditValueUsdCents: 1, costCents: "12.5000000" },
    })]);
  });

  it("charges nothing for a workspace key, a subscription, or while credits are off", async () => {
    const own = await newRun({ aiConnection: { method: "api_key", provider: "openrouter" } });
    const ownEvent = await record(own.companyId, receipt(own, "4"));
    expect(ownEvent.paidBy).toBe("workspace");

    const sub = await newRun({ aiConnection: { method: "subscription", provider: "openrouter" } });
    expect((await record(sub.companyId, receipt(sub, "4"))).paidBy).toBe("subscription");

    await instanceSettingsService(db).updateGeneral({ credits: { enabled: false } });
    const off = await newRun({ paidBy: "platform" });
    expect((await record(off.companyId, receipt(off, "4"))).paidBy).toBe("platform");

    for (const companyId of [own.companyId, sub.companyId, off.companyId]) {
      expect(await entriesFor(companyId)).toEqual([]);
    }
  });

  it("never takes who paid from the reported receipt", async () => {
    const ids = await newRun({});
    const event = await costService(db).createEvent(ids.companyId, {
      ...receipt(ids, "3", "agent-report-1"), paidBy: "platform",
    } as Parameters<ReturnType<typeof costService>["createEvent"]>[1]);
    expect(event.paidBy).toBe("unknown");
    expect(await entriesFor(ids.companyId)).toEqual([]);
  });

  it("keeps the rate of old charges when the rate changes", async () => {
    const ids = await newRun({ paidBy: "platform" });
    await record(ids.companyId, receipt(ids, "1", `heartbeat:${ids.runId}:model:0`));
    await instanceSettingsService(db).updateGeneral({ credits: { enabled: true, markup: 3, creditValueUsdCents: 1 } });
    await record(ids.companyId, receipt(ids, "1", `heartbeat:${ids.runId}:model:1`));

    const amounts = (await entriesFor(ids.companyId)).map((entry) => entry.amountMicro).sort(byAmount);
    expect(amounts).toEqual([-3_000_000n, -2_000_000n]);
  });

  it("moves a charge to a corrected cost at its original rate, once", async () => {
    const ids = await newRun({ paidBy: "platform" });
    const event = await record(ids.companyId, receipt(ids, "10"));
    await instanceSettingsService(db).updateGeneral({ credits: { enabled: true, markup: 5, creditValueUsdCents: 1 } });

    const correct = (correctedCents: string, key: string, expectedCents: string) =>
      withOperationAccountingTransaction(db, ids.companyId, (tx, publications) => applyCostCorrectionInTransaction(tx, publications, {
        companyId: ids.companyId, eventId: event.id, idempotencyKey: key, expectedCents, correctedCents,
        reason: "Invoice", pricing: { source: "invoice" }, actorId: "cost_accounting",
      }));
    await correct("4", "fix-1", "10");
    await correct("4", "fix-1", "10");
    await correct("6", "fix-2", "4");

    // 10¢ charged 20 credits; corrected to 4¢ (8 credits), then 6¢ (12 credits), at markup 2.
    expect(await creditBalanceMicro(db, ids.companyId)).toBe(-12_000_000n);
    const corrections = (await entriesFor(ids.companyId)).filter((entry) => entry.idempotencyKey.startsWith("correction:"));
    expect(corrections.map((entry) => entry.amountMicro).sort(byAmount)).toEqual([-4_000_000n, 12_000_000n]);
    expect(corrections.every((entry) => entry.kind === "adjustment" && entry.costEventId === event.id)).toBe(true);
  });

  it("leaves a correction of an uncharged cost uncharged", async () => {
    const ids = await newRun({ aiConnection: { method: "api_key" } });
    const event = await record(ids.companyId, receipt(ids, "10"));
    await withOperationAccountingTransaction(db, ids.companyId, (tx, publications) => applyCostCorrectionInTransaction(tx, publications, {
      companyId: ids.companyId, eventId: event.id, idempotencyKey: "fix", expectedCents: "10", correctedCents: "30",
      reason: "Invoice", pricing: { source: "invoice" }, actorId: "cost_accounting",
    }));
    expect(await entriesFor(ids.companyId)).toEqual([]);
  });

  it("shows a charge in the history with what it was for, and hides zero charges", async () => {
    const ids = await newRun({ paidBy: "platform" });
    await record(ids.companyId, receipt(ids, "0", `heartbeat:${ids.runId}:model:0`));
    await record(ids.companyId, receipt(ids, "5", `heartbeat:${ids.runId}:model:1`));
    const page = await creditsService(db).ledger(ids.companyId);
    expect(page.entries).toEqual([expect.objectContaining({ kind: "usage", amountMicro: "-10000000", usageKind: "agent", heartbeatRunId: ids.runId })]);
    const [zero] = await db.select().from(creditLedgerEntries)
      .where(and(eq(creditLedgerEntries.companyId, ids.companyId), eq(creditLedgerEntries.amountMicro, 0n)));
    expect(zero?.kind).toBe("usage");
  });

  it("stores who paid on the cost row", async () => {
    const ids = await newRun({ paidBy: "platform" });
    const event = await record(ids.companyId, receipt(ids, "1"));
    const [row] = await db.select({ paidBy: costEvents.paidBy }).from(costEvents).where(eq(costEvents.id, event.id));
    expect(row?.paidBy).toBe("platform");
  });

  describe("the check before credit work starts", () => {
    async function workspace(credits: number) {
      const ids = await newRun({});
      await writeCreditEntry(db, { companyId: ids.companyId, kind: "grant", amountMicro: BigInt(credits) * 1_000_000n, idempotencyKey: "grant" });
      return ids;
    }
    async function holdRun(companyId: string, platform: boolean) {
      const agentId = randomUUID(), runId = randomUUID();
      await db.insert(agents).values({ id: agentId, companyId, name: "Runner", adapterType: "opencode_local",
        runtimeConfig: platform ? { platformInference: true } : {} });
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running" });
      await db.insert(budgetReservations).values({ companyId, runId, agentId, amountCents: "0" });
      return runId;
    }

    it("admits while the balance covers the minimum, counting held credit work against it", async () => {
      await instanceSettingsService(db).updateGeneral({ credits: { enabled: true, markup: 2, creditValueUsdCents: 1, minimumToStartCredits: 5 } });
      const { companyId } = await workspace(12);
      expect(await creditsAdmissionBlock(db, companyId)).toBeNull();
      // A held run on our key counts at least the minimum: 12 - 5 = 7 still covers 5.
      const first = await holdRun(companyId, true);
      expect(await creditsAdmissionBlock(db, companyId)).toBeNull();
      // A second one leaves 2, so the third piece of work is refused.
      await holdRun(companyId, true);
      expect(await creditsAdmissionBlock(db, companyId)).toMatchObject({
        code: "credits_exhausted", availableMicro: 2_000_000n, requiredMicro: 5_000_000n,
      });
      // A run's own hold is not counted against it.
      expect(await creditsAdmissionBlock(db, companyId, { excludeRunId: first })).toBeNull();
      // Work on another key holds no credits.
      await holdRun(companyId, false);
      expect((await creditsAdmissionBlock(db, companyId))?.availableMicro).toBe(2_000_000n);
      // A reservation larger than the minimum is what must fit. 16 - 10 held = 6 available:
      // 3 cents × 2 = 6 credits fits, 3.5 cents = 7 credits does not.
      await writeCreditEntry(db, { companyId, kind: "grant", amountMicro: 4_000_000n, idempotencyKey: "top-up" });
      expect(await creditsAdmissionBlock(db, companyId, { reservationCents: "3" })).toBeNull();
      expect(await creditsAdmissionBlock(db, companyId, { reservationCents: "3.5" })).toMatchObject({ requiredMicro: 7_000_000n });
    });

    it("never blocks while credits are off", async () => {
      await instanceSettingsService(db).updateGeneral({ credits: { enabled: false } });
      const { companyId } = await workspace(0);
      expect(await creditsAdmissionBlock(db, companyId)).toBeNull();
    });

    it("tells a personal workspace whether work can start; a team workspace always can", async () => {
      await instanceSettingsService(db).updateGeneral({ credits: { enabled: true, minimumToStartCredits: 5 } });
      const { companyId } = await workspace(3);
      // A team workspace runs on its own keys, so its balance never stops work.
      expect(await creditsService(db).summary(companyId)).toMatchObject({ canStart: true });
      await db.update(companies).set({ personalOwnerUserId: `user-${randomUUID()}` }).where(eq(companies.id, companyId));
      expect(await creditsService(db).summary(companyId)).toMatchObject({ canStart: false, balanceMicro: "3000000" });
      await writeCreditEntry(db, { companyId, kind: "grant", amountMicro: 2_000_000n, idempotencyKey: "top-up" });
      expect(await creditsService(db).summary(companyId)).toMatchObject({ canStart: true });
    });
  });

  it("counts the credits a request's work used: charges and fees on its project's tasks only", async () => {
    const { companyId } = await newRun({});
    const [project] = await db.insert(projects).values({ companyId, name: "Request project" }).returning({ id: projects.id });
    const [other] = await db.insert(projects).values({ companyId, name: "Other project" }).returning({ id: projects.id });
    const task = randomUUID(), elsewhere = randomUUID();
    await db.insert(issues).values([
      { id: task, companyId, projectId: project!.id, title: "Step", status: "done" },
      { id: elsewhere, companyId, projectId: other!.id, title: "Unrelated", status: "done" },
    ]);
    const entry = (key: string, kind: "grant" | "usage" | "fee", amountMicro: bigint, issueId: string | null) =>
      writeCreditEntry(db, { companyId, kind, amountMicro, idempotencyKey: key, issueId });
    await entry("grant", "grant", 100_000_000n, null);
    await entry("usage-1", "usage", -3_500_000n, task);
    await entry("fee-1", "fee", -2_000_000n, task);
    await entry("usage-2", "usage", -9_000_000n, elsewhere);
    const ports = createMissionUnitOfWork(db).root;
    expect(await ports.creditsUsed(companyId, project!.id)).toBe(5_500_000n);

    await instanceSettingsService(db).updateGeneral({ credits: { enabled: false } });
    expect(await ports.creditsUsed(companyId, project!.id)).toBeNull();
  });
});
