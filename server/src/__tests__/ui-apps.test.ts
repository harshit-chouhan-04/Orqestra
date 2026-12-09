import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pickUiApp, resolveUiAppHostnames } from "../ui-app-hostnames.js";
import { createStaticWebUiRouter, findWebUiDist, listenHmrServer, uiAppDispatcher } from "../ui-apps.js";

describe("resolveUiAppHostnames", () => {
  it("is off without web host names, so the board UI keeps every host", () => {
    expect(resolveUiAppHostnames({})).toBeNull();
    expect(resolveUiAppHostnames({ adminFromEnv: "admin.example.com" })).toBeNull();
    expect(resolveUiAppHostnames({ webFromEnv: " , " })).toBeNull();
  });

  it("reads and normalizes the environment before the config file", () => {
    expect(resolveUiAppHostnames({
      webFromEnv: " App.Example.com ,app.example.com",
      adminFromEnv: "ADMIN.example.com",
      fromFile: { web: { hostnames: ["file.example.com"] }, admin: { hostnames: ["file-admin.example.com"] } },
    })).toEqual({ web: ["app.example.com"], admin: ["admin.example.com"] });
  });

  it("falls back to the config file", () => {
    expect(resolveUiAppHostnames({
      fromFile: { web: { hostnames: ["localhost"] }, admin: { hostnames: ["admin.localhost"] } },
    })).toEqual({ web: ["localhost"], admin: ["admin.localhost"] });
  });

  it("refuses a host name listed for both apps", () => {
    expect(() => resolveUiAppHostnames({ webFromEnv: "localhost", adminFromEnv: "localhost" }))
      .toThrow(/must not overlap: localhost/);
  });
});

describe("pickUiApp", () => {
  const apps = { web: ["localhost"], admin: ["admin.localhost"] };
  it("picks the app for a configured host, ignoring case", () => {
    expect(pickUiApp("LOCALHOST", apps)).toBe("web");
    expect(pickUiApp("admin.localhost", apps)).toBe("admin");
  });
  it("picks nothing for any other host", () => {
    expect(pickUiApp("evil.example.com", apps)).toBeNull();
    expect(pickUiApp(undefined, apps)).toBeNull();
  });
});

describe("serving two apps by host", () => {
  let root: string;
  let app: express.Express;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ui-apps-"));
    fs.mkdirSync(path.join(root, "web", "assets"), { recursive: true });
    fs.writeFileSync(path.join(root, "web", "index.html"), "<html>web app</html>");
    fs.writeFileSync(path.join(root, "web", "assets", "app-abc123.js"), "console.log('web')");
    const web = findWebUiDist([path.join(root, "missing"), path.join(root, "web")]);
    if (!web) throw new Error("web dist not found");
    const admin = express.Router();
    admin.get(/.*/, (_req, res) => { res.type("html").send("<html>admin app</html>"); });
    app = express();
    app.get("/api/health", (_req, res) => { res.json({ ok: true }); });
    app.use(uiAppDispatcher(
      { web: ["localhost"], admin: ["admin.localhost"] },
      { web: createStaticWebUiRouter(web), admin },
    ));
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it("serves the web app on a web host, with the SPA fallback for app routes", async () => {
    const home = await request(app).get("/").set("Host", "localhost:3100");
    expect(home.status).toBe(200);
    expect(home.text).toBe("<html>web app</html>");
    expect(home.headers["cache-control"]).toBe("no-cache");
    const deep = await request(app).get("/work/42").set("Host", "localhost:3100");
    expect(deep.text).toBe("<html>web app</html>");
  });

  it("serves built assets as immutable, and a missing asset as 404, not the HTML shell", async () => {
    const asset = await request(app).get("/assets/app-abc123.js").set("Host", "localhost");
    expect(asset.status).toBe(200);
    expect(asset.headers["cache-control"]).toContain("immutable");
    expect((await request(app).get("/assets/gone-000.js").set("Host", "localhost")).status).toBe(404);
    expect((await request(app).get("/favicon.ico").set("Host", "localhost")).status).toBe(404);
  });

  it("serves the admin app on an admin host", async () => {
    const res = await request(app).get("/issues").set("Host", "admin.localhost:3100");
    expect(res.text).toBe("<html>admin app</html>");
  });

  it("serves no app on an unknown host, but leaves the API alone", async () => {
    const res = await request(app).get("/").set("Host", "other.example.com");
    expect(res.status).toBe(404);
    expect(res.text).toBe("No app is served on this host.");
    expect((await request(app).get("/api/health").set("Host", "other.example.com")).body).toEqual({ ok: true });
  });

  it("answers 404 on a web host when the web app is not built", async () => {
    const withoutWeb = express();
    withoutWeb.use(uiAppDispatcher({ web: ["localhost"], admin: [] }, {}));
    expect((await request(withoutWeb).get("/").set("Host", "localhost")).status).toBe(404);
  });
});

describe("listenHmrServer", () => {
  it("takes a free port when none is set, even if the next port is held by another server", async () => {
    const other = createServer();
    const otherPort = await listenHmrServer(other, undefined, "127.0.0.1");
    const ours = createServer();
    try {
      const port = await listenHmrServer(ours, undefined, "127.0.0.1");
      expect(port).toBeGreaterThan(0);
      expect(port).not.toBe(otherPort);
    } finally {
      ours.close();
      other.close();
    }
  });

  it("fails clearly when a fixed port is taken", async () => {
    const other = createServer();
    const takenPort = await listenHmrServer(other, undefined, "127.0.0.1");
    const ours = createServer();
    try {
      await expect(listenHmrServer(ours, takenPort, "127.0.0.1")).rejects.toMatchObject({ code: "EADDRINUSE" });
    } finally {
      other.close();
    }
  });
});
