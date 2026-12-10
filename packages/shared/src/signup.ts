import { z } from "zod";

/**
 * What a new sign-up gets (doc/plans/2026-12-08-orqestra-saas-step1-accounts.md,
 * section 3). `none` keeps today's behavior: an admin creates companies. With
 * `personal`, every signed-in user gets one personal workspace (a company they own).
 */
export const SIGNUP_WORKSPACE_MODES = ["none", "personal"] as const;
export type SignupWorkspaceMode = (typeof SIGNUP_WORKSPACE_MODES)[number];

/** Instance general setting `signup`: every key optional. */
export const signupSettingsOverrideSchema = z.object({
  workspace: z.enum(SIGNUP_WORKSPACE_MODES).optional(),
}).strict();
export type SignupSettingsOverride = z.infer<typeof signupSettingsOverrideSchema>;

export interface SignupSettings {
  workspace: SignupWorkspaceMode;
}

export function resolveSignupSettings(override: SignupSettingsOverride | undefined): SignupSettings {
  return { workspace: override?.workspace ?? "none" };
}

/** `POST /api/me/workspace/ensure` answer: the caller's personal workspace. */
export interface PersonalWorkspaceResponse {
  companyId: string;
  issuePrefix: string;
  name: string;
  /** True when this call created it. */
  created: boolean;
}

/** `GET /api/auth/sign-in-options`: which sign-in buttons an app shows. Holds no secrets. */
export interface SignInOptions {
  emailPassword: boolean;
  emailSignUp: boolean;
  google: boolean;
}
