import { Router } from "express";
import type { Db } from "@paperclipai/db";
import type { Request } from "express";
import { createTeamSchema, resolveSignupSettings } from "@paperclipai/shared";
import { forbidden, notFound, unauthorized } from "../errors.js";
import { isCloudManagedInstance } from "../services/cloud-instance.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { personalWorkspaceService } from "../services/personal-workspace.js";
import { teamWorkspaceService } from "../services/team-workspaces.js";
import { validate } from "../middleware/validate.js";

/**
 * `POST /api/me/workspace/ensure`: the signed-in user's personal workspace,
 * created on first call (instance setting `signup.workspace` = "personal").
 * The consumer app calls it after sign-in; the sign-up hook calls the same
 * service as a best-effort speed-up. The company scope is the caller's own:
 * the route only ever touches the workspace that `personal_owner_user_id` ties
 * to `req.actor.userId`.
 */
export function meWorkspaceRoutes(db: Db) {
  const router = Router();
  const settings = instanceSettingsService(db);
  const workspaces = personalWorkspaceService(db);
  const teams = teamWorkspaceService(db);

  /** The signed-in person behind a request; agents and API keys have no workspaces of their own. */
  function signedInUserId(req: Request): string {
    if (req.actor.type === "none") throw unauthorized("Sign in first");
    if (req.actor.type !== "board" || !req.actor.userId) {
      throw forbidden("Only a signed-in person has workspaces");
    }
    return req.actor.userId;
  }

  router.post("/me/workspace/ensure", async (req, res) => {
    if (req.actor.type === "none") throw unauthorized("Sign in first");
    if (req.actor.type !== "board" || !req.actor.userId) {
      throw forbidden("Only a signed-in person has a personal workspace");
    }
    if (isCloudManagedInstance()) {
      throw forbidden("Company creation is managed by Paperclip Cloud", { code: "cloud_managed" });
    }
    const { workspace } = resolveSignupSettings((await settings.getGeneral()).signup);
    if (workspace !== "personal") {
      throw notFound("Personal workspaces are off on this instance", { code: "personal_workspace_disabled" });
    }
    const result = await workspaces.ensure({
      userId: req.actor.userId,
      userName: req.actor.userName,
      userEmail: req.actor.userEmail,
    });
    res.status(result.created ? 201 : 200).json(result);
  });

  /**
   * `GET /api/me/workspaces`: the caller's personal workspace and the teams
   * they belong to (SaaS step 3). Only rows with the caller's own active
   * membership, so it reveals no other company.
   */
  router.get("/me/workspaces", async (req, res) => {
    const userId = signedInUserId(req);
    res.set("Cache-Control", "no-store");
    res.json(await teams.listForUser(userId));
  });

  /** `POST /api/me/workspaces/teams`: create a team the caller owns. Logged as `team.created`. */
  router.post("/me/workspaces/teams", validate(createTeamSchema), async (req, res) => {
    const userId = signedInUserId(req);
    if (isCloudManagedInstance()) {
      throw forbidden("Company creation is managed by Paperclip Cloud", { code: "cloud_managed" });
    }
    res.status(201).json(await teams.create({ userId }, req.body.name));
  });

  return router;
}
