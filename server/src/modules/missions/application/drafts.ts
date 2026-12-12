import { MISSION_DRAFT_LIMIT, type MissionDraft, type SaveMissionDraft } from "@paperclipai/shared";
import { MissionError, type MissionDraftRecord, type MissionPorts, type MissionUnitOfWork } from "./ports.js";

/**
 * M4 decision 9: drafts live on the server, private to the person who wrote
 * them. Autosave is an upsert by a client-made id. A draft that is not yours,
 * or is in another company, is "not found": its existence is not revealed.
 * Creating and deleting a draft are logged; each autosave is not.
 */
export function draftView(draft: MissionDraftRecord): MissionDraft {
  return {
    id: draft.id,
    prompt: draft.prompt,
    parentMissionId: draft.parentMissionId,
    createdAt: draft.createdAt.toISOString(),
    updatedAt: draft.updatedAt.toISOString(),
  };
}

const notFound = () => new MissionError("not_found", "mission_draft_not_found", "Draft not found");

export async function listDrafts(ports: MissionPorts, companyId: string, userId: string): Promise<MissionDraft[]> {
  return (await ports.listDrafts(companyId, userId)).map(draftView);
}

async function requireParent(ports: MissionPorts, companyId: string, parentMissionId: string | null) {
  if (parentMissionId && !(await ports.getMission(companyId, parentMissionId))) {
    throw new MissionError("not_found", "mission_parent_not_found", "The mission to follow up was not found");
  }
}

export async function saveDraft(
  uow: MissionUnitOfWork,
  input: { companyId: string; userId: string; draftId: string; body: SaveMissionDraft; now: Date },
): Promise<MissionDraft> {
  const { companyId, userId, draftId } = input;
  const prompt = input.body.prompt;
  const parentMissionId = input.body.parentMissionId ?? null;
  return uow.transaction(async (tx) => {
    const existing = await tx.getDraft(companyId, draftId);
    if (existing) {
      if (existing.userId !== userId) throw notFound();
      await requireParent(tx, companyId, parentMissionId);
      const updated = await tx.updateDraft(companyId, userId, draftId, { prompt, parentMissionId, updatedAt: input.now });
      if (!updated) throw notFound();
      return draftView(updated);
    }
    // A soft limit: two first saves at the same moment can pass it by one.
    if ((await tx.countDrafts(companyId, userId)) >= MISSION_DRAFT_LIMIT) {
      throw new MissionError("conflict", "mission_draft_limit_reached", `At most ${MISSION_DRAFT_LIMIT} drafts can be kept; send or delete one first`, { limit: MISSION_DRAFT_LIMIT });
    }
    await requireParent(tx, companyId, parentMissionId);
    // An id already used in another company is refused the same way as someone else's draft.
    const inserted = await tx.insertDraft({ id: draftId, companyId, userId, prompt, parentMissionId, now: input.now });
    if (!inserted) throw notFound();
    await tx.logActivity({
      companyId,
      actor: { type: "user", id: userId },
      action: "mission.draft_created",
      entity: { type: "mission_draft", id: draftId },
      details: parentMissionId ? { parentMissionId } : {},
    });
    return draftView(inserted);
  });
}

export async function deleteDraft(uow: MissionUnitOfWork, input: { companyId: string; userId: string; draftId: string }): Promise<void> {
  await uow.transaction(async (tx) => {
    if (!(await tx.deleteDraft(input.companyId, input.userId, input.draftId))) throw notFound();
    await tx.logActivity({
      companyId: input.companyId,
      actor: { type: "user", id: input.userId },
      action: "mission.draft_deleted",
      entity: { type: "mission_draft", id: input.draftId },
    });
  });
}
