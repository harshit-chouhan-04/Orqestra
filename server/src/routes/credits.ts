import { Router } from "express";
import { and, eq } from "drizzle-orm";
import { companies, companyMemberships, type Db } from "@paperclipai/db";
import { creditAdjustmentSchema, formatMicroCredits, type WorkspaceModelKeyResponse } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { badRequest, forbidden, notFound } from "../errors.js";
import { logActivity } from "../services/index.js";
import { creditsService, decodeLedgerCursor, loadCreditsSettings } from "../services/credits.js";
import { findWorkspaceModelKey } from "../services/workspace-model-key.js";
import { recordInstanceAuditForRequest } from "../services/instance-audit.js";
import { assertCompanyAccess, assertInstancePermission, getActorInfo } from "./authz.js";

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
    assertInstancePermission(req, "admin.credits.adjust");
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
    await recordInstanceAuditForRequest(db, req, {
      action: "company.credits.adjusted", targetType: "company", targetId: companyId, companyId,
      metadata: { amountCredits: req.body.amountCredits, note: req.body.note, balanceCredits: formatMicroCredits(result.balanceMicro) },
    });
    res.status(201).json(result);
  });

  return router;
}
