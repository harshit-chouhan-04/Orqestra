import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { getDefaultPlatformInferenceProxy, type PlatformInferenceProxy } from "../services/platform-inference-proxy.js";

/**
 * Internal OpenRouter proxy for runs on Orqestra's own key, mounted at
 * `/api/internal/platform-inference`. It authenticates only with the signed
 * per-run token the run was given, never with a board session, and the real
 * key never leaves the server.
 */
export function platformInferenceProxyRoutes(db: Db, proxy: PlatformInferenceProxy = getDefaultPlatformInferenceProxy()) {
  const router = Router();
  router.all("/v1/*subpath", async (req, res) => {
    const raw = (req.params as Record<string, string | string[]>).subpath;
    await proxy.handle(db, req, res, Array.isArray(raw) ? raw.join("/") : raw ?? "");
  });
  return router;
}
