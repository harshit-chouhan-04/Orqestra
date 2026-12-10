import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  agents, budgetReservations, companies, companyMemberships, connectionGrants, costEvents, createDb, creditLedgerEntries,
  heartbeatRuns, toolConnections,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { chargeOwnKeyRunFee, creditBalanceMicro, creditsAdmissionBlock, creditsService, writeCreditEntry } from "../services/credits.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { accountRunCost } from "../services/run-cost-accounting.js";
import { findWorkspaceModelKey, workspaceModelKeyBinding } from "../services/workspace-model-key.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("the workspace's own OpenRouter key", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-model-key-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    await instanceSettingsService(db).updateGeneral({ credits: {
      enabled: true, markup: 2, creditValueUsdCents: 1, minimumToStartCredits: 5, ownKeyFee: { runCredits: 2, chatReplyCredits: 1 },
    } });
  });

  async function workspace({ personal = true, credits = 0 } = {}) {
    const prefix = `K${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const owner = `user-${randomUUID()}`;
    const [company] = await db.insert(companies).values({
      name: "Model key test", issuePrefix: prefix, personalOwnerUserId: personal ? owner : null,
    }).returning({ id: companies.id });
    const companyId = company!.id;
    await db.insert(companyMemberships).values({ companyId, principalId: owner, principalType: "user", status: "active", membershipRole: "owner" });
    if (credits) await writeCreditEntry(db, { companyId, kind: "grant", amountMicro: BigInt(credits) * 1_000_000n, idempotencyKey: "grant" });
    return { companyId, owner };
  }

  const addKey = (companyId: string, owner: string, name = "My OpenRouter key") => aiConnectionService(db).save(companyId, owner, {
    provider: "openrouter", method: "api_key", name, ownership: "shared", apiKey: "fixture-key", agentIds: [], allAgents: true,
  }, "fixture-key");

  async function platformRun(companyId: string, contextSnapshot: Record<string, unknown> = {}, status = "running") {
    const agentId = randomUUID(), runId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Writer", adapterType: "opencode_local",
      adapterConfig: { model: "openrouter/test-model" }, runtimeConfig: { platformInference: true } });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status, contextSnapshot });
    return { agentId, runId };
  }

  it("finds a personal workspace's shared OpenRouter key, newest first, and says when it was refused", async () => {
    const team = await workspace({ personal: false });
    await addKey(team.companyId, team.owner);
    // Team workspaces run on their own keys already; this is only for personal ones.
    expect(await findWorkspaceModelKey(db, team.companyId)).toBeNull();

    const { companyId, owner } = await workspace();
    expect(await findWorkspaceModelKey(db, companyId)).toBeNull();
    await addKey(companyId, owner, "Old key");
    const newest = await addKey(companyId, owner, "New key");
    const found = await findWorkspaceModelKey(db, companyId);
    expect(found).toMatchObject({ connectionId: newest.connectionId, grantId: newest.grantId, name: "New key", status: "ok" });
    expect(workspaceModelKeyBinding(found!)).toEqual({
      mode: "shared", provider: "openrouter", method: "api_key", connectionId: newest.connectionId, grantId: newest.grantId,
    });

    // A refused key stays the workspace's key, so work stops instead of moving to ours.
    await db.update(connectionGrants).set({ status: "needs_reauthorization" }).where(eq(connectionGrants.id, newest.grantId));
    await db.update(toolConnections).set({ healthStatus: "error", healthMessage: "Sign in again to restore this AI connection." })
      .where(eq(toolConnections.id, newest.connectionId));
    expect(await findWorkspaceModelKey(db, companyId)).toMatchObject({
      connectionId: newest.connectionId, status: "refused", message: "Sign in again to restore this AI connection.",
    });

    // Removing both keys switches the workspace back to Orqestra's key.
    await db.update(toolConnections).set({ status: "archived" }).where(eq(toolConnections.companyId, companyId));
    expect(await findWorkspaceModelKey(db, companyId)).toBeNull();
  });

  it("asks a run on the workspace's key only for the fee; quick replies still need their reservation", async () => {
    const { companyId, owner } = await workspace({ credits: 3 });
    // Without a key, 3 credits do not cover the 5-credit minimum.
    expect(await creditsAdmissionBlock(db, companyId)).toMatchObject({ requiredMicro: 5_000_000n });
    await addKey(companyId, owner);
    expect(await creditsAdmissionBlock(db, companyId)).toBeNull();
    expect(await creditsService(db).summary(companyId)).toMatchObject({ canStart: true });
    // A held run on the key counts its fee: 3 - 2 = 1 no longer covers another fee.
    const held = await platformRun(companyId, { workspaceModelKey: true });
    await db.insert(budgetReservations).values({ companyId, runId: held.runId, agentId: held.agentId, amountCents: "40" });
    expect(await creditsAdmissionBlock(db, companyId)).toMatchObject({ availableMicro: 1_000_000n, requiredMicro: 2_000_000n });
    expect(await creditsAdmissionBlock(db, companyId, { excludeRunId: held.runId })).toBeNull();
    expect(await creditsAdmissionBlock(db, companyId, { excludeFastResponseRequestId: randomUUID() }))
      .toMatchObject({ requiredMicro: 5_000_000n });
  });

  it("charges the fee once per run, and nothing while credits are off", async () => {
    const { companyId } = await workspace();
    const { runId } = await platformRun(companyId, { workspaceModelKey: true });
    expect(await chargeOwnKeyRunFee(db, { id: runId, companyId, issueId: null })).toBe(true);
    expect(await chargeOwnKeyRunFee(db, { id: runId, companyId, issueId: null })).toBe(false);
    expect(await creditBalanceMicro(db, companyId)).toBe(-2_000_000n);

    await instanceSettingsService(db).updateGeneral({ credits: { enabled: false } });
    const other = await platformRun(companyId, { workspaceModelKey: true });
    expect(await chargeOwnKeyRunFee(db, { id: other.runId, companyId, issueId: null })).toBe(false);
  });

  it("settles a run on the workspace's key as paid by the workspace, with the fee and no usage charge", async () => {
    const { companyId, owner } = await workspace({ credits: 10 });
    const key = await addKey(companyId, owner);
    const { runId } = await platformRun(companyId, {
      workspaceModelKey: true,
      aiConnection: { provider: "openrouter", method: "api_key", connectionId: key.connectionId, grantId: key.grantId },
    }, "succeeded");
    await db.update(heartbeatRuns).set({
      finishedAt: new Date(), costAccountingPending: true,
      usageJson: { accountingReceiptReady: true, provider: "openrouter", model: "test-model", billingType: "metered_api",
        costUsd: 0.03, inputTokens: 200, outputTokens: 60 },
    }).where(eq(heartbeatRuns.id, runId));

    expect(await accountRunCost(db, runId)).toBe(true);
    expect(await db.select({ paidBy: costEvents.paidBy }).from(costEvents).where(eq(costEvents.heartbeatRunId, runId)))
      .toEqual([{ paidBy: "workspace" }]);
    const entries = await db.select({ kind: creditLedgerEntries.kind, amountMicro: creditLedgerEntries.amountMicro })
      .from(creditLedgerEntries).where(and(eq(creditLedgerEntries.companyId, companyId), eq(creditLedgerEntries.heartbeatRunId, runId)));
    expect(entries).toEqual([{ kind: "fee", amountMicro: -2_000_000n }]);
    expect(await creditBalanceMicro(db, companyId)).toBe(8_000_000n);
  });
});
