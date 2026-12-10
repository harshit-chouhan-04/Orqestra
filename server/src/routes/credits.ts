import { Router } from "express";
import { and, eq } from "drizzle-orm";
import { companies, companyMemberships, type Db } from "@paperclipai/db";
import { creditAdjustmentSchema, creditTransferSchema, formatMicroCredits, type WorkspaceModelKeyResponse } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { badRequest, forbidden, notFound } from "../errors.js";
import { logActivity } from "../services/index.js";
import { creditsService, decodeLedgerCursor, loadCreditsSettings } from "../services/credits.js";
import { findWorkspaceModelKey } from "../services/workspace-model-key.js";
import { assertCompanyAccess, assertInstanceAdmin, getActorInfo } from "./authz.js";

/**
 * A workspace's credits (doc/plans/2026-12-09-orqestra-saas-step2-credits.md):
 * the balance and history for its members, and adjustments by instance admins.
 */
export function creditRoutes(db: Db) {
  const router = Router();
  const credits = creditsService(db);

  async function assertCompanyExists(companyId: string) {
    const [row] = await db.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId));
    if (!row) throw notFound("Company not found");
  }

  router.get("/companies/:companyId/credits", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.set("Cache-Control", "no-store");
    res.json(await credits.summary(companyId));
  });

  router.get("/companies/:companyId/credits/ledger", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const rawCursor = req.query.cursor;
    const cursor = rawCursor === undefined ? null : decodeLedgerCursor(rawCursor);
    if (rawCursor !== undefined && !cursor) throw badRequest("Invalid cursor");
    const rawLimit = req.query.limit;
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
      throw badRequest("limit must be a whole number from 1 to 200");
    }
    res.set("Cache-Control", "no-store");
    res.json(await credits.ledger(companyId, { cursor, limit }));
  });

  router.get("/companies/:companyId/model-key", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const [key, settings] = await Promise.all([findWorkspaceModelKey(db, companyId), loadCreditsSettings(db)]);
    const body: WorkspaceModelKeyResponse = {
      key: key ? { connectionId: key.connectionId, name: key.name, status: key.status, message: key.message, addedAt: key.createdAt.toISOString() } : null,
      runFeeCredits: settings.ownKeyFee.runCredits,
      creditsEnabled: settings.enabled,
    };
    res.set("Cache-Control", "no-store");
    res.json(body);
  });

  router.post("/companies/:companyId/credits/adjustments", validate(creditAdjustmentSchema), async (req, res) => {
    assertInstanceAdmin(req);
    const companyId = req.params.companyId as string;
    await assertCompanyExists(companyId);
    const actor = getActorInfo(req);
    const userId = req.actor.type === "board" ? req.actor.userId ?? null : null;
    const result = await credits.adjust(companyId, { amountCredits: req.body.amountCredits, note: req.body.note, userId });
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "company.credits.adjusted",
      entityType: "company",
      entityId: companyId,
      details: { amountCredits: req.body.amountCredits, note: req.body.note, balanceCredits: formatMicroCredits(result.balanceMicro) },
    });
    res.status(201).json(result);
  });

  /**
   * Move credits from the caller's personal workspace (`:companyId`) into a
   * team they are an active member of (SaaS step 3). Logged in both.
   */
  router.post("/companies/:companyId/credits/transfers", validate(creditTransferSchema), async (req, res) => {
    const fromCompanyId = req.params.companyId as string;
    assertCompanyAccess(req, fromCompanyId);
    const userId = req.actor.type === "board" ? req.actor.userId ?? null : null;
    if (!userId) throw forbidden("Only a signed-in person can move credits");
    if (!(await loadCreditsSettings(db)).enabled) throw badRequest("Credits are off on this instance", { code: "credits_disabled" });
    const { toCompanyId, amountCredits, requestId } = req.body as { toCompanyId: string; amountCredits: number; requestId: string };
    const [from] = await db.select({ name: companies.name, owner: companies.personalOwnerUserId }).from(companies).where(eq(companies.id, fromCompanyId));
    if (!from) throw notFound("Company not found");
    if (from.owner !== userId) throw forbidden("Credits move only from your own personal workspace", { code: "not_your_workspace" });
    const [to] = await db.select({ name: companies.name, teamCreatorUserId: companies.teamCreatorUserId, status: companies.status })
      .from(companies)
      .innerJoin(companyMemberships, and(
        eq(companyMemberships.companyId, companies.id), eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId), eq(companyMemberships.status, "active")))
      .where(eq(companies.id, toCompanyId));
    // The same answer for a team that does not exist and one the caller is not in.
    if (!to || !to.teamCreatorUserId || to.status === "archived") throw notFound("Team not found");
    const result = await credits.transfer({
      fromCompanyId, toCompanyId, amountCredits, requestId, userId, fromName: from.name, toName: to.name,
    });
    if (result.moved) {
      const actor = getActorInfo(req);
      const details = { fromCompanyId, toCompanyId, amountCredits, requestId };
      for (const companyId of [fromCompanyId, toCompanyId]) {
        await logActivity(db, {
          companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId, runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId, action: "company.credits.transferred", entityType: "company", entityId: companyId, details,
        });
      }
    }
    res.status(result.moved ? 201 : 200).json(result);
  });

  return router;
}
