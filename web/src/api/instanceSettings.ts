import type { InstanceExperimentalSettings } from "@paperclipai/shared";
import { api } from "./client";

export const instanceSettingsApi = {
  getExperimental: () => api.get<InstanceExperimentalSettings>("/instance/settings/experimental"),
};
