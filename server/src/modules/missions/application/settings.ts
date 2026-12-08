import {
  missionSettingsOverrideSchema,
  type MissionSettings,
  type MissionSettingsOverride,
  type MissionSettingsView,
} from "@paperclipai/shared";
import { resolveMissionSettings, touchesBudgetSettings } from "../domain/settings.js";
import { MissionError, type MissionPorts } from "./ports.js";

/** A stored override that no longer parses is ignored rather than failing every request. */
export function parseOverride(raw: unknown): MissionSettingsOverride {
  const parsed = missionSettingsOverrideSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : {};
}

export async function missionSettingsView(ports: MissionPorts, companyId: string): Promise<MissionSettingsView> {
  const [instance, company] = await Promise.all([ports.instanceMissionSettings(), ports.companySettings(companyId)]);
  const companySettings = parseOverride(company.settings);
  const { effective, sources } = resolveMissionSettings(instance, companySettings);
  return { effective, sources, company: { settings: companySettings, version: company.version }, instance };
}

export async function effectiveMissionSettings(ports: MissionPorts, companyId: string): Promise<MissionSettings> {
  return (await missionSettingsView(ports, companyId)).effective;
}

/**
 * Replaces the company override. A write that changes spending limits needs
 * budget permission, which the route checks when `requiresBudgetPermission`
 * says so.
 */
export async function updateMissionSettings(
  ports: MissionPorts,
  input: {
    companyId: string;
    settings: MissionSettingsOverride;
    expectedVersion: number;
    userId: string | null;
    canManageBudgets: boolean;
    now: Date;
  },
): Promise<MissionSettingsView> {
  const current = await ports.companySettings(input.companyId);
  if (touchesBudgetSettings(parseOverride(current.settings), input.settings) && !input.canManageBudgets) {
    throw new MissionError("forbidden", "mission_settings_budget_permission", "Changing mission spending limits needs budget permission");
  }
  const version = await ports.putCompanySettings(input.companyId, input.settings, input.expectedVersion, input.userId, input.now);
  if (version === null) {
    throw new MissionError("conflict", "mission_settings_version_conflict", "Mission settings changed since they were read", { currentVersion: current.version });
  }
  await ports.logActivity({
    companyId: input.companyId,
    actor: { type: "user", id: input.userId ?? "board" },
    action: "mission_settings.updated",
    entity: { type: "company", id: input.companyId },
    details: { version, keys: Object.keys(input.settings) },
  });
  return missionSettingsView(ports, input.companyId);
}
