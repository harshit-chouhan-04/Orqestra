import { Router } from "express";
import { companies, type Db } from "@paperclipai/db";
import { logActivity } from "../services/index.js";
import type { OpenRouterPriceService } from "../services/openrouter-prices.js";
import { assertInstanceAdmin, getActorInfo } from "./authz.js";

/**
 * The OpenRouter price list (doc/plans/2026-12-08-openrouter-pricing.md):
 * its status, and a refresh an instance admin asks for. Instance-wide public
 * catalog data; see rules/company-scope-exceptions.mdc.
 */
export function instanceModelPriceRoutes(db: Db, prices: OpenRouterPriceService) {
  const router = Router();

  router.get("/instance/model-prices/openrouter", async (req, res) => {
    assertInstanceAdmin(req);
    res.set("Cache-Control", "no-store");
    res.json(await prices.status());
  });

  router.post("/instance/model-prices/openrouter/refresh", async (req, res) => {
    assertInstanceAdmin(req);
    const status = await prices.refresh();
    const actor = getActorInfo(req);
    const companyIds = (await db.select({ id: companies.id }).from(companies)).map((row) => row.id);
    await Promise.all(companyIds.map((companyId) => logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "instance.model_prices.refreshed",
      entityType: "model_price_list",
      entityId: "openrouter",
      details: { state: status.state, version: status.version, modelCount: status.modelCount, error: status.lastError },
    })));
    res.json(status);
  });

  return router;
}
