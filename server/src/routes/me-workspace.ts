import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { resolveSignupSettings } from "@paperclipai/shared";
import { forbidden, notFound, unauthorized } from "../errors.js";
import { isCloudManagedInstance } from "../services/cloud-instance.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { personalWorkspaceService } from "../services/personal-workspace.js";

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

  return router;
}
