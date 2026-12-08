import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, budgetPolicies, companies, costEvents, createDb, projects, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { budgetService, computeObservedSpend, flushBudgetEvaluationWork } from "../services/budgets.js";

const support = await getEmbeddedPostgresTestSupport();

/**
 * OpenRouter pricing, phase 0, spike P5
 * (doc/plans/2026-12-08-openrouter-pricing.md). Decision 7 records OpenRouter
 * list-price costs as `estimated`. This pins that an estimated cost counts
 * toward a project hard stop like a reported one, and is not treated as
 * unpriced. It adds no behavior.
 */
(support.supported ? describe : describe.skip)("openrouter pricing phase 0", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstance = process.env.PAPERCLIP_INSTANCE_ID;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "openrouter-pricing-home-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "openrouter-pricing-spikes";
    database = await startEmbeddedPostgresTestDatabase("openrouter-pricing-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterEach(async () => {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL client_min_messages = warning`);
      await tx.execute(sql`TRUNCATE companies CASCADE`);
    });
  });
  afterAll(async () => {
    await database?.cleanup();
    await rm(home, { recursive: true, force: true });
    if (originalHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = originalHome;
    if (originalInstance === undefined) delete process.env.PAPERCLIP_INSTANCE_ID; else process.env.PAPERCLIP_INSTANCE_ID = originalInstance;
  });

  async function seedProject() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "OpenRouter pricing", issuePrefix: `R${companyId.slice(0, 4).toUpperCase()}` });
    const agentId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Writer", role: "engineer", status: "idle", adapterType: "opencode_local", adapterConfig: {} });
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId, name: "Mission project", status: "in_progress" });
    const [policy] = await db.insert(budgetPolicies).values({
      companyId, scopeType: "project", scopeId: projectId, metric: "billed_cents", windowKind: "lifetime",
      amount: 100, hardStopEnabled: true, notifyEnabled: true, isActive: true,
    }).returning();
    return { companyId, agentId, projectId, policy: policy! };
  }

  async function recordOpenRouterCost(companyId: string, agentId: string, projectId: string, costCents: number) {
    const service = budgetService(db, { cancelWorkForScope: vi.fn().mockResolvedValue(undefined) });
    const [event] = await db.insert(costEvents).values({
      companyId, agentId, projectId, provider: "openrouter", biller: "openrouter", billingType: "metered_api",
      model: "openrouter/anthropic/claude-sonnet-5", inputTokens: 1000, cachedInputTokens: 200, outputTokens: 500,
      costCents, costStatus: "estimated", occurredAt: new Date(),
    }).returning();
    await service.evaluateCostEvent(event!);
    await flushBudgetEvaluationWork(db, { companyId });
  }

  it("counts estimated cost in the observed spend, and not as unpriced", async () => {
    const { companyId, agentId, projectId, policy } = await seedProject();
    await recordOpenRouterCost(companyId, agentId, projectId, 40);
    const observed = await computeObservedSpend(db, policy);
    expect(Number(observed.totalExact)).toBe(40);
    expect(observed.unpricedEventCount).toBe(0);
    const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
    expect(project!.pauseReason).toBeNull();
  });

  it("pauses the project when estimated cost reaches the hard stop", async () => {
    const { companyId, agentId, projectId } = await seedProject();
    await recordOpenRouterCost(companyId, agentId, projectId, 60);
    await recordOpenRouterCost(companyId, agentId, projectId, 60);
    const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
    expect(project!.pauseReason).toBe("budget");
  });
});
