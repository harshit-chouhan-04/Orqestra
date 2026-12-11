import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import { forbidden } from "../errors.js";
import { logActivity } from "../services/index.js";
import { designerAutomationService, type DesignerAutomationDeps } from "../services/designer-automations.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";

/**
 * Automations made from chat drafts (doc/plans/2026-12-11-orqestra-saas-automations.md).
 * Trying or approving a draft needs the conversation's owner; running,
 * pausing, resuming and deleting need the automation's owner or a team owner
 * or admin.
 */
export function designerAutomationRoutes(db: Db, deps: DesignerAutomationDeps = {}) {
  const router = Router();
  const automations = designerAutomationService(db, deps);

  function person(req: Request): { companyId: string; userId: string } {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (req.actor.type !== "board" || !req.actor.userId) throw forbidden("Sign in to use automations");
    return { companyId, userId: req.actor.userId };
  }

  async function log(req: Request, companyId: string, action: string, entityId: string, details: Record<string, unknown> = {}) {
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action,
      entityType: "designer_automation",
      entityId,
      details,
    });
  }

  function fromDraft(mode: "try" | "approve") {
    return async (req: Request, res: Response) => {
      const { companyId, userId } = person(req);
      const automation = await automations.fromDraft(companyId, userId, req.params.conversationId as string, req.params.messageId as string, mode);
      await log(req, companyId, mode === "try" ? "automation.tried" : "automation.approved", automation.id, {
        routineId: automation.routineId, draftMessageId: automation.draftMessageId,
      });
      res.json(automation);
    };
  }

  function act(action: "run" | "pause" | "resume" | "archive", activity: string) {
    return async (req: Request, res: Response) => {
      const { companyId, userId } = person(req);
      const automation = await automations.act(companyId, userId, req.params.automationId as string, action);
      await log(req, companyId, activity, automation.id, { routineId: automation.routineId });
      res.json(automation);
    };
  }

  router.post("/companies/:companyId/chat/conversations/:conversationId/drafts/:messageId/try", fromDraft("try"));
  router.post("/companies/:companyId/chat/conversations/:conversationId/drafts/:messageId/approve", fromDraft("approve"));

  router.get("/companies/:companyId/automations", async (req, res) => {
    const { companyId, userId } = person(req);
    res.set("Cache-Control", "no-store");
    res.json(await automations.list(companyId, userId));
  });

  router.get("/companies/:companyId/automations/:automationId", async (req, res) => {
    const { companyId, userId } = person(req);
    res.set("Cache-Control", "no-store");
    res.json(await automations.detail(companyId, userId, req.params.automationId as string));
  });

  router.post("/companies/:companyId/automations/:automationId/run", act("run", "automation.run"));
  router.post("/companies/:companyId/automations/:automationId/pause", act("pause", "automation.paused"));
  router.post("/companies/:companyId/automations/:automationId/resume", act("resume", "automation.resumed"));
  router.delete("/companies/:companyId/automations/:automationId", act("archive", "automation.deleted"));

  return router;
}
