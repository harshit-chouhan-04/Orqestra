import { companyMissionSettings, missionProposals, missions } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import type { CompanyDeletionParticipant } from "../../../lib/company-deletion.js";

/**
 * Removes every mission record. Missions reference the company's issues,
 * projects, goals and agents, so this runs before any of those are deleted.
 * Mission issues, documents and interactions are deleted with the issues.
 */
export const missionsCompanyDeletion: CompanyDeletionParticipant = {
  async deleteCompanyData(tx, companyId) {
    if (!("nestedIndex" in tx)) throw new Error("Company deletion requires a database transaction");
    await tx.delete(missionProposals).where(eq(missionProposals.companyId, companyId));
    await tx.delete(missions).where(eq(missions.companyId, companyId));
    await tx.delete(companyMissionSettings).where(eq(companyMissionSettings.companyId, companyId));
  },
};
