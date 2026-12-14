import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  adminAgentListQuerySchema,
  adminRequestListQuerySchema,
  adminRunControlSchema,
  adminRunListQuerySchema,
  type AdminRunControlInput,
} from "@paperclipai/shared";
import { badRequest, conflict, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/activity-log.js";
import {
  ADMIN_CANCELLABLE_RUN_STATUSES,
  InvalidWorkCursorError,
  adminWorkService,
} from "../services/admin-work.js";
import { returnStoppedWaitingTaskToTodo } from "../services/heartbeat/stopped-waiting-task.js";
import type { heartbeatService } from "../services/heartbeat.js";
import { recordInstanceAuditForRequest } from "../services/instance-audit.js";
import { assertInstancePermission, getActorInfo } from "./authz.js";

type HeartbeatControl = Pick<ReturnType<typeof heartbeatService>, "cancelRun" | "wakeup">;

/**
 * The Admin Console's work pages (doc/plans/2026-12-13-orqestra-admin-console.md
 * §4.5, phase 3): requests, the AI workforce, and run monitoring with cancel
 * and retry. Metadata only (§6). Instance-wide by nature; see
 * rules/company-scope-exceptions.mdc. Cancel and retry go through the same
 * heartbeat service calls and company activity rows the board's run controls
 * use (routes/agents.ts), plus one instance audit row per attempt.
 */
export function instanceAdminWorkRoutes(db: Db, opts: { heartbeat: HeartbeatControl }) {
  const router = Router();
  const work = adminWorkService(db);
  const { heartbeat } = opts;

  function parseQuery<T>(schema: { safeParse: (input: unknown) => { success: true; data: T } | { success: false; error: { issues: unknown } } }, req: Request, label: string): T {
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) throw badRequest(`Invalid ${label} query`, parsed.error.issues);
    return parsed.data;
  }

  async function withCursor<T>(load: () => Promise<T>): Promise<T> {
    try {
      return await load();
    } catch (err) {
      if (err instanceof InvalidWorkCursorError) throw badRequest("Invalid cursor");
      throw err;
    }
  }

  async function runDetailOr404(runId: string) {
    const detail = await work.getRunDetail(runId);
    if (!detail) throw notFound("Run not found");
    return detail;
  }

  async function refuse(req: Request, input: {
    action: string; runId: string; companyId: string; agentId: string; previousStatus: string; reason: string;
    code: string; message: string; details?: Record<string, unknown>;
  }): Promise<never> {
    await recordInstanceAuditForRequest(db, req, {
      action: input.action,
      targetType: "heartbeat_run",
      targetId: input.runId,
      companyId: input.companyId,
      outcome: "refused",
      metadata: { reason: input.reason, agentId: input.agentId, previousStatus: input.previousStatus, refusal: input.code },
    });
    throw conflict(input.message, { ...input.details, code: input.code });
  }

  /* ---------------- Requests ---------------- */

  router.get("/instance/admin/requests/summary", async (req, res) => {
    assertInstancePermission(req, "admin.runs.read");
    res.set("Cache-Control", "no-store");
    res.json(await work.requestSummary());
  });

  router.get("/instance/admin/requests", async (req, res) => {
    assertInstancePermission(req, "admin.runs.read");
    const query = parseQuery(adminRequestListQuerySchema, req, "request");
    res.set("Cache-Control", "no-store");
    res.json(await withCursor(() => work.listRequests(query)));
  });

  router.get("/instance/admin/requests/:id", async (req, res) => {
    assertInstancePermission(req, "admin.runs.read");
    const detail = await work.getRequestDetail(req.params.id as string);
    if (!detail) throw notFound("Request not found");
    res.set("Cache-Control", "no-store");
    res.json(detail);
  });

  /* ---------------- Agents ---------------- */

  router.get("/instance/admin/agents/summary", async (req, res) => {
    assertInstancePermission(req, "admin.runs.read");
    res.set("Cache-Control", "no-store");
    res.json(await work.agentSummary());
  });

  router.get("/instance/admin/agents", async (req, res) => {
    assertInstancePermission(req, "admin.runs.read");
    const query = parseQuery(adminAgentListQuerySchema, req, "agent");
    res.set("Cache-Control", "no-store");
    res.json(await withCursor(() => work.listAgents(query)));
  });

  /* ---------------- Runs ---------------- */

  router.get("/instance/admin/runs/summary", async (req, res) => {
    assertInstancePermission(req, "admin.runs.read");
    res.set("Cache-Control", "no-store");
    res.json(await work.runSummary());
  });

  router.get("/instance/admin/runs", async (req, res) => {
    assertInstancePermission(req, "admin.runs.read");
    const query = parseQuery(adminRunListQuerySchema, req, "run");
    res.set("Cache-Control", "no-store");
    res.json(await withCursor(() => work.listRuns(query)));
  });

  router.get("/instance/admin/runs/:id", async (req, res) => {
    assertInstancePermission(req, "admin.runs.read");
    res.set("Cache-Control", "no-store");
    res.json(await runDetailOr404(req.params.id as string));
  });

  router.post("/instance/admin/runs/:id/cancel", validate(adminRunControlSchema), async (req, res) => {
    assertInstancePermission(req, "admin.runs.control");
    const runId = req.params.id as string;
    const { reason } = req.body as AdminRunControlInput;
    const existing = await work.getRunState(runId);
    if (!existing) throw notFound("Run not found");
    const event = {
      action: "admin.run.cancel", runId, companyId: existing.companyId, agentId: existing.agentId,
      previousStatus: existing.status, reason,
    };
    if (!(ADMIN_CANCELLABLE_RUN_STATUSES as readonly string[]).includes(existing.status)) {
      await refuse(req, { ...event, code: "run_not_active", message: "This run has already stopped.", details: { status: existing.status } });
    }
    const userId = req.actor.userId ?? null;
    // The board's Stop (POST /heartbeat-runs/:runId/cancel), stamped as an
    // operator cancellation so recovery stands down, plus the admin marker.
    const run = await heartbeat.cancelRun(runId, "Cancelled by an instance admin", {
      resultJson: {
        cancelledByActorType: "user",
        cancelledByUserId: userId,
        cancelledByInstanceAdmin: true,
      },
    });
    if (run) {
      await logActivity(db, {
        companyId: run.companyId,
        actorType: "user",
        actorId: userId ?? "board",
        action: "heartbeat.cancelled",
        entityType: "heartbeat_run",
        entityId: run.id,
        details: { agentId: run.agentId, source: "instance_admin" },
      });
      if (existing.status === "queued") {
        await returnStoppedWaitingTaskToTodo(db, run, { userId });
      }
    }
    await recordInstanceAuditForRequest(db, req, {
      action: "admin.run.cancel",
      targetType: "heartbeat_run",
      targetId: runId,
      companyId: existing.companyId,
      metadata: { reason, agentId: existing.agentId, previousStatus: existing.status },
    });
    res.json(await runDetailOr404(runId));
  });

  router.post("/instance/admin/runs/:id/retry", validate(adminRunControlSchema), async (req, res) => {
    assertInstancePermission(req, "admin.runs.control");
    const runId = req.params.id as string;
    const { reason } = req.body as AdminRunControlInput;
    const existing = await work.getRunState(runId);
    if (!existing) throw notFound("Run not found");
    const event = {
      action: "admin.run.retry", runId, companyId: existing.companyId, agentId: existing.agentId,
      previousStatus: existing.status, reason,
    };
    const eligibility = await work.retryEligibility(runId);
    if (!eligibility) throw notFound("Run not found");
    if (!eligibility.ok) {
      await refuse(req, { ...event, code: eligibility.code, message: eligibility.message, details: eligibility.details });
      return;
    }
    const userId = req.actor.userId ?? null;
    let skipReason: string | null = null;
    // The non-chat branch of the board's exact failed-run retry
    // (handleWakeupRoute in routes/agents.ts). The retry stays billed to the
    // person responsible for the failed run, not to the admin.
    const run = await heartbeat.wakeup(eligibility.agentId, {
      failedRunId: runId,
      onSkip: (reasonCode) => {
        skipReason = reasonCode;
      },
      source: "on_demand",
      triggerDetail: "manual",
      reason: "retry_failed_run",
      payload: eligibility.payload,
      requestedByActorType: "user",
      requestedByActorId: userId,
      contextSnapshot: {
        triggeredBy: "board",
        responsibleUserId: eligibility.responsibleUserId,
        actorId: userId,
        forceFreshSession: false,
      },
    });
    if (run) {
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: existing.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: run.id,
        action: "heartbeat.invoked",
        entityType: "heartbeat_run",
        entityId: run.id,
        details: { agentId: eligibility.agentId, source: "instance_admin", retryOfRunId: runId },
      });
    }
    await recordInstanceAuditForRequest(db, req, {
      action: "admin.run.retry",
      targetType: "heartbeat_run",
      targetId: runId,
      companyId: existing.companyId,
      metadata: {
        reason, agentId: existing.agentId, previousStatus: existing.status,
        newRunId: run?.id ?? null, ...(run ? {} : { skipped: skipReason ?? "skipped" }),
      },
    });
    res.status(202).json(run ? { runId: run.id } : { runId: null, skipped: skipReason ?? "skipped" });
  });

  return router;
}
