import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import {
  cancelMissionSchema,
  createMissionSchema,
  launchMissionSchema,
  missionBriefProposalSchema,
  missionPhaseCommandSchema,
  missionPlanProposalSchema,
  resumeMissionSchema,
  undoMissionAgentChangeSchema,
  changeMissionRoleSchema,
  moveMissionSchema,
  continueMissionSchema,
  missionChangeRequestSchema,
  missionListQuerySchema,
  saveMissionDraftSchema,
  updateMissionSettingsSchema,
} from "@paperclipai/shared";
import { createStoredZipArchive } from "@paperclipai/shared/portability-zip";
import type { StorageService } from "../storage/types.js";
import { validate } from "../middleware/validate.js";
import { badRequest, conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { accessService } from "../services/index.js";
import { createMissions, MissionError, type StepActor } from "../modules/missions/index.js";
import { assertBoard, assertCompanyAccess, COMPANY_BUDGETS_PAGE } from "./authz.js";

function toHttpError(error: unknown): unknown {
  if (!(error instanceof MissionError)) return error;
  const details = { code: error.code, ...error.details };
  switch (error.kind) {
    case "not_found":
    case "unavailable":
      return notFound(error.message, details);
    case "conflict":
      return conflict(error.message, details);
    case "forbidden":
      return forbidden(error.message, details);
    case "invalid":
      return unprocessable(error.message, details);
  }
}

/** Wraps a handler so module errors become HTTP errors. */
const handle = (fn: (req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response) => {
  try {
    await fn(req, res);
  } catch (error) {
    throw toHttpError(error);
  }
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function boardUserId(req: Request): string | null {
  const actor = req.actor as { type?: string; userId?: string | null };
  return actor.type === "board" ? actor.userId ?? null : null;
}

function canManageBudgets(req: Request): boolean {
  try {
    assertBoard(req, COMPANY_BUDGETS_PAGE);
    return true;
  } catch {
    return false;
  }
}

function stepActor(req: Request): StepActor {
  const actor = req.actor as { type?: string; agentId?: string; companyId?: string; runId?: string | null; source?: string };
  if (actor.type !== "agent" || !actor.agentId || !actor.companyId) throw forbidden("Mission steps are worked by the mission's Strategist");
  return { companyId: actor.companyId, agentId: actor.agentId, runId: actor.runId ?? null, source: actor.source ?? "" };
}

/** Reads a stored object whole; a results download is small documents and files. */
async function readObject(storage: Pick<StorageService, "getObject">, companyId: string, objectKey: string): Promise<Uint8Array> {
  const object = await storage.getObject(companyId, objectKey);
  const chunks: Buffer[] = [];
  for await (const chunk of object.stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return new Uint8Array(Buffer.concat(chunks));
}

export function missionRoutes(db: Db, storage?: Pick<StorageService, "getObject">) {
  const router = Router();
  const missions = createMissions(db);
  const access = accessService(db);

  async function assertEnabled() {
    if (!(await missions.missionsEnabled())) throw notFound("Missions are not enabled");
  }

  async function boardScope(req: Request, options: { write?: boolean } = {}) {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    await assertEnabled();
    if (options.write) assertBoard(req);
    return companyId;
  }

  router.get("/companies/:companyId/mission-settings", handle(async (req, res) => {
    res.json(await missions.settings(await boardScope(req)));
  }));

  router.put("/companies/:companyId/mission-settings", validate(updateMissionSettingsSchema), handle(async (req, res) => {
    const companyId = await boardScope(req, { write: true });
    res.json(await missions.updateSettings({
      companyId,
      settings: req.body.settings,
      expectedVersion: req.body.expectedVersion,
      userId: boardUserId(req),
      canManageBudgets: canManageBudgets(req),
    }));
  }));

  router.get("/companies/:companyId/missions", handle(async (req, res) => {
    const companyId = await boardScope(req);
    const query = missionListQuerySchema.safeParse(req.query);
    if (!query.success) throw badRequest("Invalid mission list query", query.error.issues);
    res.json(await missions.list(companyId, query.data));
  }));

  router.post("/companies/:companyId/missions", validate(createMissionSchema), handle(async (req, res) => {
    const companyId = await boardScope(req, { write: true });
    // The Strategist is provisioned with the requester's own permission to add agents.
    const decision = await access.decide({ actor: req.actor, action: "agents:create", resource: { type: "company", companyId } });
    const { mission, replayed } = await missions.create({ companyId, body: req.body, userId: boardUserId(req), canProvisionAgents: decision.allowed });
    res.status(replayed ? 200 : 201).json(mission);
  }));

  /** M4: drafts belong to a signed-in person; an agent or an anonymous board has none. */
  function draftAuthor(req: Request): string {
    const userId = boardUserId(req);
    if (!userId) throw forbidden("Drafts belong to a signed-in person");
    return userId;
  }

  router.get("/companies/:companyId/mission-drafts", handle(async (req, res) => {
    const companyId = await boardScope(req, { write: true });
    res.json(await missions.drafts.list(companyId, draftAuthor(req)));
  }));

  router.put("/companies/:companyId/mission-drafts/:draftId", validate(saveMissionDraftSchema), handle(async (req, res) => {
    const companyId = await boardScope(req, { write: true });
    const draftId = req.params.draftId as string;
    if (!UUID.test(draftId)) throw badRequest("A draft id is a UUID");
    res.json(await missions.drafts.save({ companyId, userId: draftAuthor(req), draftId, ...req.body }));
  }));

  router.delete("/companies/:companyId/mission-drafts/:draftId", handle(async (req, res) => {
    const companyId = await boardScope(req, { write: true });
    const draftId = req.params.draftId as string;
    if (!UUID.test(draftId)) throw badRequest("A draft id is a UUID");
    await missions.drafts.delete({ companyId, userId: draftAuthor(req), draftId });
    res.status(204).end();
  }));

  router.get("/companies/:companyId/missions/:missionId", handle(async (req, res) => {
    const companyId = await boardScope(req);
    res.json(await missions.get(companyId, req.params.missionId as string));
  }));

  // M5 decision 11: the results as one zip: each deliverable's documents and files, and a manifest.
  router.get("/companies/:companyId/missions/:missionId/deliverables.zip", handle(async (req, res) => {
    const companyId = await boardScope(req);
    if (!storage) throw notFound("File storage is not configured");
    const archive = await missions.deliverablesArchive(companyId, req.params.missionId as string);
    const encoder = new TextEncoder();
    const entries = [];
    for (const entry of archive.entries) {
      entries.push({ path: entry.path, bytes: "text" in entry ? encoder.encode(entry.text) : await readObject(storage, entry.object.companyId, entry.object.objectKey) });
    }
    const zip = createStoredZipArchive(entries);
    res.attachment(archive.filename);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Length", String(zip.length));
    res.setHeader("Cache-Control", "private, no-store");
    res.end(Buffer.from(zip.buffer, zip.byteOffset, zip.length));
  }));

  router.post("/companies/:companyId/missions/:missionId/cancel", validate(cancelMissionSchema), handle(async (req, res) => {
    const companyId = await boardScope(req, { write: true });
    res.json(await missions.cancel({ companyId, missionId: req.params.missionId as string, expectedPhaseVersion: req.body.expectedPhaseVersion, userId: boardUserId(req) }));
  }));

  router.post("/companies/:companyId/missions/:missionId/retry", validate(missionPhaseCommandSchema), handle(async (req, res) => {
    const companyId = await boardScope(req, { write: true });
    res.json(await missions.retry({ companyId, missionId: req.params.missionId as string, expectedPhaseVersion: req.body.expectedPhaseVersion, userId: boardUserId(req) }));
  }));

  router.post("/companies/:companyId/missions/:missionId/launch", validate(launchMissionSchema), handle(async (req, res) => {
    const companyId = await boardScope(req, { write: true });
    res.json(await missions.launch({
      companyId,
      missionId: req.params.missionId as string,
      expectedPhaseVersion: req.body.expectedPhaseVersion,
      executionBudgetCents: req.body.executionBudgetCents,
      acknowledgeUnpricedWork: req.body.acknowledgeUnpricedWork,
      userId: boardUserId(req),
      canManageBudgets: canManageBudgets(req),
    }));
  }));

  // M3: ask a launched mission for changes; the Strategist revises its plan.
  router.post("/companies/:companyId/missions/:missionId/changes", validate(missionChangeRequestSchema), handle(async (req, res) => {
    const companyId = await boardScope(req, { write: true });
    res.json(await missions.requestChanges({
      companyId,
      missionId: req.params.missionId as string,
      expectedPhaseVersion: req.body.expectedPhaseVersion,
      text: req.body.text,
      attachmentsPending: req.body.attachmentsPending,
      userId: boardUserId(req),
    }));
  }));

  // M4 decision 11: the request's files are on its root task; planning may start.
  router.post("/companies/:companyId/missions/:missionId/inputs-ready", handle(async (req, res) => {
    const companyId = await boardScope(req, { write: true });
    res.json(await missions.inputsReady({ companyId, missionId: req.params.missionId as string, userId: boardUserId(req) }));
  }));

  router.post("/companies/:companyId/missions/:missionId/resume", validate(resumeMissionSchema), handle(async (req, res) => {
    const companyId = await boardScope(req, { write: true });
    res.json(await missions.resume({
      companyId,
      missionId: req.params.missionId as string,
      expectedPhaseVersion: req.body.expectedPhaseVersion,
      planningBudgetCents: req.body.planningBudgetCents,
      executionBudgetCents: req.body.executionBudgetCents,
      userId: boardUserId(req),
      canManageBudgets: canManageBudgets(req),
    }));
  }));

  // M6 decision 8: continue a mission imported while it ran; answers with the new round.
  router.post("/companies/:companyId/missions/:missionId/continue", validate(continueMissionSchema), handle(async (req, res) => {
    const companyId = await boardScope(req, { write: true });
    res.json(await missions.continueImported({ companyId, missionId: req.params.missionId as string, userId: boardUserId(req) }));
  }));

  // M6 decision 7: move a stopped mission to another project the person can open.
  router.post("/companies/:companyId/missions/:missionId/move", validate(moveMissionSchema), handle(async (req, res) => {
    const companyId = await boardScope(req, { write: true });
    const decision = await access.decide({ actor: req.actor, action: "project:read", resource: { type: "project", companyId, projectId: req.body.projectId } });
    if (!decision.allowed) throw forbidden("You cannot open that project");
    res.json(await missions.move({
      companyId,
      missionId: req.params.missionId as string,
      expectedPhaseVersion: req.body.expectedPhaseVersion,
      projectId: req.body.projectId,
      userId: boardUserId(req),
      canManageBudgets: canManageBudgets(req),
    }));
  }));

  // M6 decision 3: what a role can change to, and the change.
  router.get("/companies/:companyId/missions/:missionId/roles/:roleKey/options", handle(async (req, res) => {
    const companyId = await boardScope(req);
    res.json(await missions.roleOptions(companyId, req.params.missionId as string, req.params.roleKey as string));
  }));

  router.post("/companies/:companyId/missions/:missionId/roles/:roleKey/change", validate(changeMissionRoleSchema), handle(async (req, res) => {
    const companyId = await boardScope(req, { write: true });
    res.json(await missions.changeRole({
      companyId,
      missionId: req.params.missionId as string,
      roleKey: req.params.roleKey as string,
      expectedPhaseVersion: req.body.expectedPhaseVersion,
      adapterType: req.body.adapterType,
      model: req.body.model,
      connectionId: req.body.connectionId,
      skills: req.body.skills,
      userId: boardUserId(req),
      canManageBudgets: canManageBudgets(req),
    }));
  }));

  // M6 decision 2: put back the agent whose edit paused the mission.
  router.post("/companies/:companyId/missions/:missionId/agent-changes/undo", validate(undoMissionAgentChangeSchema), handle(async (req, res) => {
    const companyId = await boardScope(req, { write: true });
    res.json(await missions.undoAgentChange({
      companyId,
      missionId: req.params.missionId as string,
      expectedPhaseVersion: req.body.expectedPhaseVersion,
      roleKey: req.body.roleKey,
      userId: boardUserId(req),
    }));
  }));

  // The Strategist's step endpoints: run-scoped agent token, live run on the step task.
  router.get("/missions/:missionId/context", handle(async (req, res) => {
    const actor = stepActor(req);
    await assertEnabled();
    res.json(await missions.context(actor, req.params.missionId as string));
  }));

  router.post("/missions/:missionId/brief-proposals", validate(missionBriefProposalSchema), handle(async (req, res) => {
    const actor = stepActor(req);
    await assertEnabled();
    const result = await missions.submitBrief(actor, req.params.missionId as string, req.body);
    if (result.status === "rejected") {
      res.status(422).json({ error: "The brief does not meet the mission rules", code: "mission_proposal_invalid", issues: result.issues });
      return;
    }
    res.status(201).json(result);
  }));

  router.post("/missions/:missionId/plan-proposals", validate(missionPlanProposalSchema), handle(async (req, res) => {
    const actor = stepActor(req);
    await assertEnabled();
    const result = await missions.submitPlan(actor, req.params.missionId as string, req.body);
    if (result.status === "rejected") {
      res.status(422).json({ error: "The plan does not meet the mission rules", code: "mission_proposal_invalid", issues: result.issues });
      return;
    }
    res.status(201).json(result);
  }));

  return router;
}
