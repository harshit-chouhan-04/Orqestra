import type { Db } from "@paperclipai/db";
import type { CreateMission, MissionListQuery, MissionSettingsOverride, SaveMissionDraft } from "@paperclipai/shared";
import type { createDeliveryWorkCoordinator } from "../../services/delivery-work-coordinator.js";
import { createMissionUnitOfWork } from "./adapters/platform.js";
import { registerMissionWork } from "./adapters/worker.js";
import { cancelMission, inputsReady, moveMission, requestChanges, resumeMission, retryMission, undoAgentChange } from "./application/commands.js";
import { changeRole, roleChangeOptions, type ChangeRoleInput } from "./application/role-change.js";
import { continueImported } from "./application/continue.js";
import { createMission } from "./application/create-mission.js";
import { deleteDraft, listDrafts, saveDraft } from "./application/drafts.js";
import { launchMission } from "./application/launch.js";
import { MissionError } from "./application/ports.js";
import { missionContext, submitBriefProposal, submitPlanProposal, type StepActor } from "./application/proposals.js";
import { reconcileMission } from "./application/reconcile.js";
import { missionSettingsView, updateMissionSettings } from "./application/settings.js";
import { missionListPage, missionView } from "./application/views.js";

import { deliverableKeyRefusal, deliverablesArchive } from "./application/deliverables.js";
export { MissionError } from "./application/ports.js";
// M5 decisions 15-18: company portability reads and writes missions through these.
export { exportMissionHistory, importMissionHistory } from "./adapters/portability.js";
export type { MissionErrorKind } from "./application/ports.js";
export type { StepActor } from "./application/proposals.js";

/** The missions module: planning (M1) and execution (M2). Routes and the worker use only this factory. */
export function createMissions(db: Db) {
  const uow = createMissionUnitOfWork(db);
  const now = () => new Date();
  const requireMission = async (companyId: string, missionId: string) => {
    const mission = await uow.root.getMission(companyId, missionId);
    if (!mission) throw new MissionError("not_found", "mission_not_found", "Mission not found");
    return mission;
  };
  return {
    missionsEnabled: () => uow.root.missionsEnabled(),
    settings: (companyId: string) => missionSettingsView(uow.root, companyId),
    updateSettings: (input: { companyId: string; settings: MissionSettingsOverride; expectedVersion: number; userId: string | null; canManageBudgets: boolean }) =>
      updateMissionSettings(uow.root, { ...input, now: now() }),
    async create(input: { companyId: string; body: CreateMission; userId: string | null; canProvisionAgents: boolean }) {
      const { mission, replayed } = await createMission(uow, { ...input, now: now() });
      return { mission: await missionView(uow.root, mission), replayed };
    },
    list: (companyId: string, query: MissionListQuery) => missionListPage(uow.root, companyId, query),
    drafts: {
      list: (companyId: string, userId: string) => listDrafts(uow.root, companyId, userId),
      save: (input: { companyId: string; userId: string; draftId: string } & SaveMissionDraft) =>
        saveDraft(uow, { companyId: input.companyId, userId: input.userId, draftId: input.draftId,
          body: { prompt: input.prompt, parentMissionId: input.parentMissionId ?? null }, now: now() }),
      delete: (input: { companyId: string; userId: string; draftId: string }) => deleteDraft(uow, input),
    },
    async get(companyId: string, missionId: string) {
      return missionView(uow.root, await requireMission(companyId, missionId));
    },
    async cancel(input: { companyId: string; missionId: string; expectedPhaseVersion: number; userId: string | null }) {
      return missionView(uow.root, await cancelMission(uow, { ...input, now: now() }));
    },
    async retry(input: { companyId: string; missionId: string; expectedPhaseVersion: number; userId: string | null }) {
      return missionView(uow.root, await retryMission(uow, { ...input, now: now() }));
    },
    async launch(input: { companyId: string; missionId: string; expectedPhaseVersion: number; executionBudgetCents: number; acknowledgeUnpricedWork: boolean; userId: string | null; canManageBudgets: boolean }) {
      return missionView(uow.root, await launchMission(uow, { ...input, now: now() }));
    },
    /** M4: the request's files are uploaded; planning may start. */
    async inputsReady(input: { companyId: string; missionId: string; userId: string | null }) {
      return missionView(uow.root, await inputsReady(uow, { ...input, now: now() }));
    },
    async requestChanges(input: { companyId: string; missionId: string; expectedPhaseVersion: number; text: string; userId: string | null; attachmentsPending?: boolean }) {
      return missionView(uow.root, await requestChanges(uow, { ...input, now: now() }));
    },
    async resume(input: { companyId: string; missionId: string; expectedPhaseVersion: number; userId: string | null; planningBudgetCents?: number; executionBudgetCents?: number; canManageBudgets: boolean }) {
      return missionView(uow.root, await resumeMission(uow, { ...input, now: now() }));
    },
    /** M6 decision 8: carries on a mission imported while it ran, as a new round; returns that round. */
    async continueImported(input: { companyId: string; missionId: string; userId: string | null }) {
      return missionView(uow.root, await continueImported(uow, { ...input, now: now() }));
    },
    /** M6 decision 7: moves a stopped mission, or one not launched yet, to another project. */
    async move(input: { companyId: string; missionId: string; expectedPhaseVersion: number; projectId: string; userId: string | null; canManageBudgets: boolean }) {
      return missionView(uow.root, await moveMission(uow, { ...input, now: now() }));
    },
    /** M6 decision 3: what a role can change to, from a fresh capability snapshot. */
    roleOptions: (companyId: string, missionId: string, roleKey: string) => roleChangeOptions(uow.root, companyId, missionId, roleKey, now()),
    /** M6 decisions 3-4: moves a hired role to another model candidate, and sets its mission skills. */
    async changeRole(input: Omit<ChangeRoleInput, "now">) {
      return missionView(uow.root, await changeRole(uow, { ...input, now: now() }));
    },
    /** M6 decision 2: puts back the agent of a role whose edit paused the mission. */
    async undoAgentChange(input: { companyId: string; missionId: string; expectedPhaseVersion: number; roleKey: string; userId: string | null }) {
      return missionView(uow.root, await undoAgentChange(uow, { ...input, now: now() }));
    },
    context: (actor: StepActor, missionId: string) => missionContext(uow, actor, missionId),
    submitBrief: (actor: StepActor, missionId: string, body: { stepSequence: number; brief: unknown }) =>
      submitBriefProposal(uow, actor, missionId, body, now()),
    submitPlan: (actor: StepActor, missionId: string, body: { stepSequence: number; workforce: unknown; graph: unknown; narrativeMarkdown?: string }) =>
      submitPlanProposal(uow, actor, missionId, body, now()),
    reconcile: (missionId: string) => reconcileMission(uow, missionId, now()),
    /** M5 decision 9: why a task may not link an output to `key`, or null. */
    deliverableKeyRefusal: (companyId: string, issueId: string, key: string) => deliverableKeyRefusal(uow.root, companyId, issueId, key),
    /** M5 decision 11: the results download's entries. */
    async deliverablesArchive(companyId: string, missionId: string) {
      return deliverablesArchive(uow.root, await requireMission(companyId, missionId), now());
    },
    registerWorker: (coordinator: ReturnType<typeof createDeliveryWorkCoordinator>, canRun: () => boolean) =>
      registerMissionWork(coordinator, uow, canRun),
  };
}

export type Missions = ReturnType<typeof createMissions>;
