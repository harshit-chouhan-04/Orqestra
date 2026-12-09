import fs from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import path from "node:path";
import express, { type RequestHandler, type Router } from "express";
import { staticUiFiles } from "./middleware/static-ui.js";
import { staticUiCompression } from "./middleware/static-ui-compression.js";
import { staticUiCacheControl } from "./static-ui-cache.js";
import { pickUiApp, type UiAppHostnames, type UiAppName } from "./ui-app-hostnames.js";

/**
 * Serves the consumer app (`web/`) next to the board UI (`ui/`, the admin app)
 * when `server.apps` names their host names. The board UI router is built in
 * `app.ts` as before; this module adds the web router and the host dispatcher.
 */

/** A request for a file path (`/x.js`), not an app route (`/work/42`). */
function looksLikeFile(requestPath: string): boolean {
  return path.posix.basename(requestPath).includes(".");
}

/** Static mode: serves `web/dist` (or the published `server/web-dist`). */
export function createStaticWebUiRouter(webDist: string): Router {
  const router = express.Router();
  const indexHtml = () => fs.readFileSync(path.join(webDist, "index.html"), "utf-8");
  router.use(staticUiCompression());
  router.use("/assets", staticUiFiles(path.join(webDist, "assets"), { maxAge: "1y", immutable: true }));
  router.get(["/", "/index.html"], (_req, res) => {
    res.type("html").set("Cache-Control", "no-cache").send(indexHtml());
  });
  router.use(staticUiFiles(webDist, {
    maxAge: "1h",
    setHeaders(res, filePath) {
      const override = staticUiCacheControl(filePath);
      if (override) res.set("Cache-Control", override);
    },
  }));
  // SPA fallback for app routes only: a missing asset must be a 404, never the
  // HTML shell, or the browser caches HTML as a broken module.
  router.get(/.*/, (req, res) => {
    if (req.path.startsWith("/assets/") || looksLikeFile(req.path)) {
      res.status(404).end();
      return;
    }
    res.status(200).type("html").set("Cache-Control", "no-cache").end(indexHtml());
  });
  return router;
}

/** The first candidate holding a built web app, or null. */
export function findWebUiDist(candidates: readonly string[]): string | null {
  return candidates.find((candidate) => fs.existsSync(path.join(candidate, "index.html"))) ?? null;
}

export type ViteDevWebUi = {
  router: Router;
  close(): Promise<void>;
};

/**
 * Binds the web app's HMR server. With no port it takes a free one from the
 * system, so a second dev server on a nearby port cannot collide with it.
 * Returns the port it bound.
 */
export async function listenHmrServer(server: HttpServer, port: number | undefined, host: string): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port ?? 0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("HMR server has no TCP port");
  return address.port;
}

/** Vite dev mode: its own Vite server and HMR port, so both apps reload independently. */
export async function createViteDevWebUiRouter(input: {
  webRoot: string;
  /** A fixed HMR port; leave it out to take any free port from the system. */
  hmrPort?: number;
  bindHost: string;
  hmrHost?: string;
  allowedHosts?: string[];
  cacheDir?: string;
}): Promise<ViteDevWebUi> {
  const hmrServer: HttpServer = createHttpServer((_req, res) => {
    res.writeHead(426, { "Content-Type": "text/plain" });
    res.end("Upgrade Required");
  });
  const hmrPort = await listenHmrServer(hmrServer, input.hmrPort, input.bindHost);
  const { createServer: createViteServer } = await import("vite");
  const vite = await createViteServer({
    root: input.webRoot,
    configFile: path.join(input.webRoot, "vite.config.ts"),
    ...(input.cacheDir ? { cacheDir: input.cacheDir } : {}),
    appType: "custom",
    optimizeDeps: { entries: [path.join(input.webRoot, "index.html")] },
    server: {
      host: input.bindHost,
      middlewareMode: true,
      hmr: {
        server: hmrServer,
        ...(input.hmrHost ? { host: input.hmrHost } : {}),
        port: hmrPort,
        clientPort: hmrPort,
      },
      allowedHosts: input.allowedHosts,
    },
  });
  const router = express.Router();
  router.get(/.*/, async (req, res, next) => {
    const isDocument = !looksLikeFile(req.path) && !req.path.startsWith("/@") && req.accepts("html") === "html";
    if (!isDocument) {
      next();
      return;
    }
    try {
      const raw = await fs.promises.readFile(path.join(input.webRoot, "index.html"), "utf-8");
      const html = await vite.transformIndexHtml(req.originalUrl, raw);
      res.status(200).type("html").set("Cache-Control", "no-cache").end(html);
    } catch (error) {
      next(error);
    }
  });
  router.use(vite.middlewares);
  return {
    router,
    async close() {
      hmrServer.close();
      await vite.close();
    },
  };
}

/**
 * Routes each request to the app its host is configured for. A host listed for
 * neither app gets 404 for UI requests; API routes are mounted before this and
 * are not affected.
 */
export function uiAppDispatcher(apps: UiAppHostnames, routers: Partial<Record<UiAppName, RequestHandler>>): RequestHandler {
  return (req, res, next) => {
    const app = pickUiApp(req.hostname, apps);
    const handler = app ? routers[app] : undefined;
    if (!handler) {
      res.status(404).type("text/plain").end("No app is served on this host.");
      return;
    }
    handler(req, res, next);
  };
}
