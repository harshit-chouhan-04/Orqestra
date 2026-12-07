import type { createDeliveryWorkCoordinator } from "../../../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../../../services/delivery-work-notifications.js";
import { registerDeadlineWork } from "../../../services/deadline-work.js";
import { logger } from "../../../middleware/logger.js";
import type { MissionUnitOfWork } from "../application/ports.js";
import { reconcileMission } from "../application/reconcile.js";

const BATCH = 50;

/** Hints are `{ companyId, missionId? }` JSON (mission writes and company recovery changes). */
function parseHint(hint: string): { companyId: string | null; missionId: string | null; reload: boolean } | null {
  try {
    const value = JSON.parse(hint) as { companyId?: unknown; missionId?: unknown; reload?: unknown };
    return {
      companyId: typeof value.companyId === "string" && value.companyId ? value.companyId : null,
      missionId: typeof value.missionId === "string" ? value.missionId : null,
      reload: value.reload === true,
    };
  } catch {
    return null;
  }
}

/**
 * The mission reconciler: woken by mission writes and by company recovery
 * signals (run endings, interaction resolutions, task changes), and by the
 * earliest mission deadline. No interval polling.
 */
export function registerMissionWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  uow: MissionUnitOfWork,
  canRun: () => boolean,
) {
  const missionIds = new Set<string>();
  const companyIds = new Set<string>();
  let reloadAll = true;
  return registerDeadlineWork(coordinator, DELIVERY_QUEUES.missions, {
    retryMs: 5_000,
    minimumSpacingMs: 500,
    canRun,
    onSettled: (hints) => {
      for (const hint of hints ?? []) {
        const parsed = parseHint(hint);
        if (!parsed || parsed.reload) reloadAll = true;
        else if (parsed.missionId) missionIds.add(parsed.missionId);
        else if (parsed.companyId) companyIds.add(parsed.companyId);
      }
    },
    run: async (signal) => {
      const now = new Date();
      const targets = new Set(missionIds.values());
      missionIds.clear();
      const companies = [...companyIds];
      companyIds.clear();
      const all = reloadAll;
      reloadAll = false;
      for (const mission of await uow.root.dueMissions(now, BATCH)) targets.add(mission.id);
      for (const companyId of companies) {
        for (const mission of await uow.root.activeMissions(companyId, BATCH)) targets.add(mission.id);
      }
      if (all) for (const mission of await uow.root.activeMissions(null, BATCH * 4)) targets.add(mission.id);
      for (const id of targets) {
        if (signal.aborted) {
          missionIds.add(id);
          return;
        }
        try {
          await reconcileMission(uow, id, new Date());
        } catch (error) {
          logger.warn({ err: error, missionId: id }, "Mission reconciliation failed; it will be retried");
          missionIds.add(id);
        }
      }
    },
    next: async () => {
      if (missionIds.size || companyIds.size || reloadAll) return Date.now() + 5_000;
      return (await uow.root.nextDeadline())?.getTime() ?? null;
    },
  });
}
