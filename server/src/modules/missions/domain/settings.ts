import {
  MISSION_MODEL_TIERS,
  MISSION_SETTINGS_DEFAULTS,
  type MissionSettingKey,
  type MissionSettings,
  type MissionSettingSource,
  type MissionSettingsOverride,
} from "@paperclipai/shared";

export interface ResolvedMissionSettings {
  effective: MissionSettings;
  sources: Record<MissionSettingKey, MissionSettingSource>;
}

const SCALAR_KEYS = (Object.keys(MISSION_SETTINGS_DEFAULTS) as MissionSettingKey[])
  .filter((key) => key !== "modelPreferences");

/**
 * Code defaults < instance < company. Model preferences are replaced per tier,
 * never concatenated: a company list for a tier replaces the instance list.
 */
export function resolveMissionSettings(
  instance: MissionSettingsOverride | null | undefined,
  company: MissionSettingsOverride | null | undefined,
): ResolvedMissionSettings {
  const effective = structuredClone(MISSION_SETTINGS_DEFAULTS) as MissionSettings;
  const sources = Object.fromEntries(
    (Object.keys(MISSION_SETTINGS_DEFAULTS) as MissionSettingKey[]).map((key) => [key, "code"]),
  ) as Record<MissionSettingKey, MissionSettingSource>;
  const layers: Array<[MissionSettingSource, MissionSettingsOverride | null | undefined]> = [
    ["instance", instance],
    ["company", company],
  ];
  for (const [source, layer] of layers) {
    if (!layer) continue;
    for (const key of SCALAR_KEYS) {
      const value = layer[key as keyof MissionSettingsOverride];
      if (value === undefined) continue;
      (effective as unknown as Record<string, unknown>)[key] = value;
      sources[key] = source;
    }
    for (const tier of MISSION_MODEL_TIERS) {
      const list = layer.modelPreferences?.[tier];
      if (list === undefined) continue;
      effective.modelPreferences[tier] = list.map((entry) => ({ ...entry }));
      sources.modelPreferences = source;
    }
  }
  // A misconfigured layer must not produce a default above its own ceiling.
  if (effective.planningBudgetDefaultCents > effective.planningBudgetMaxCents) {
    effective.planningBudgetDefaultCents = effective.planningBudgetMaxCents;
  }
  return { effective, sources };
}

export type PlanningBudgetResolution =
  | { ok: true; cents: number }
  | { ok: false; code: "planning_budget_exceeds_max"; maxCents: number };

/** A request may lower or raise the planning cap up to the effective maximum. */
export function resolvePlanningBudget(settings: MissionSettings, requested: number | undefined): PlanningBudgetResolution {
  if (requested === undefined) return { ok: true, cents: settings.planningBudgetDefaultCents };
  if (requested > settings.planningBudgetMaxCents) {
    return { ok: false, code: "planning_budget_exceeds_max", maxCents: settings.planningBudgetMaxCents };
  }
  return { ok: true, cents: requested };
}

/** Keys that change spending limits; writing them needs budget permission. */
export const MISSION_BUDGET_SETTING_KEYS: readonly MissionSettingKey[] = [
  "planningBudgetDefaultCents",
  "planningBudgetMaxCents",
  "strategistMonthlyBudgetCents",
  "strategistRunReservationCents",
  "strategistMaxDailyCostCents",
];

export function touchesBudgetSettings(previous: MissionSettingsOverride, next: MissionSettingsOverride): boolean {
  return MISSION_BUDGET_SETTING_KEYS.some(
    (key) => previous[key as keyof MissionSettingsOverride] !== next[key as keyof MissionSettingsOverride],
  );
}
