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
  /** Let people with a personal workspace create teams (SaaS step 3). Off by default. */
  teams: z.boolean().optional(),
  /** How many teams one person may create. */
  maxTeamsPerUser: z.number().int().min(1).max(50).optional(),
}).strict();
export type SignupSettingsOverride = z.infer<typeof signupSettingsOverrideSchema>;

export interface SignupSettings {
  workspace: SignupWorkspaceMode;
  /** True only while personal workspaces are on as well. */
  teams: boolean;
  maxTeamsPerUser: number;
}

export const DEFAULT_MAX_TEAMS_PER_USER = 5;

export function resolveSignupSettings(override: SignupSettingsOverride | undefined): SignupSettings {
  const workspace = override?.workspace ?? "none";
  return {
    workspace,
    teams: workspace === "personal" && override?.teams === true,
    maxTeamsPerUser: override?.maxTeamsPerUser ?? DEFAULT_MAX_TEAMS_PER_USER,
  };
}

/** `POST /api/me/workspace/ensure` answer: the caller's personal workspace. */
export interface PersonalWorkspaceResponse {
  companyId: string;
  issuePrefix: string;
  name: string;
  /** True when this call created it. */
  created: boolean;
}

export const TEAM_NAME_MAX_LENGTH = 80;

/** `POST /api/me/workspaces/teams` body. */
export const createTeamSchema = z.object({
  name: z.string().trim().min(1).max(TEAM_NAME_MAX_LENGTH),
}).strict();
export type CreateTeamRequest = z.infer<typeof createTeamSchema>;

export type WorkspaceKind = "personal" | "team";

/** `GET /api/me/workspaces`: one workspace the caller can use, personal first. */
export interface WorkspaceSummary {
  companyId: string;
  name: string;
  issuePrefix: string;
  kind: WorkspaceKind;
  /** The caller's membership role: owner, admin, member or viewer. */
  role: string;
}

export interface MyWorkspacesResponse {
  workspaces: WorkspaceSummary[];
  /** Whether the caller may create a team now (the setting is on and they are under the limit). */
  canCreateTeam: boolean;
  maxTeamsPerUser: number;
}

/** Roles a person can hold in a team. `operator` is shown as "Member". */
export const TEAM_ROLES = ["owner", "admin", "operator", "viewer"] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

export const setTeamRoleSchema = z.object({ role: z.enum(TEAM_ROLES) }).strict();

/** `GET /api/me/workspaces/:companyId/members`: one active person in a team. */
export interface TeamMember {
  memberId: string;
  userId: string;
  name: string | null;
  email: string | null;
  role: TeamRole;
  isYou: boolean;
}

export interface TeamMembersResponse {
  members: TeamMember[];
  /** The caller's role, which decides what the page offers. */
  yourRole: TeamRole;
}

/** `GET /api/auth/sign-in-options`: which sign-in buttons an app shows. Holds no secrets. */
export interface SignInOptions {
  emailPassword: boolean;
  emailSignUp: boolean;
  google: boolean;
}
