import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const companyId = "22222222-2222-4222-8222-222222222222";
const otherCompanyId = "33333333-3333-4333-8333-333333333333";
const missionId = "44444444-4444-4444-8444-444444444444";
const agentId = "11111111-1111-4111-8111-111111111111";

const mockAccessService = vi.hoisted(() => ({ decide: vi.fn() }));
const mockMissions = vi.hoisted(() => ({
  missionsEnabled: vi.fn(),
  settings: vi.fn(),
  updateSettings: vi.fn(),
  create: vi.fn(),
  list: vi.fn(),
  drafts: { list: vi.fn(), save: vi.fn(), delete: vi.fn() },
  get: vi.fn(),
  cancel: vi.fn(),
  retry: vi.fn(),
  resume: vi.fn(),
  launch: vi.fn(),
  inputsReady: vi.fn(),
  requestChanges: vi.fn(),
  context: vi.fn(),
  submitBrief: vi.fn(),
  submitPlan: vi.fn(),
  deliverablesArchive: vi.fn(),
}));
const mockStorage = vi.hoisted(() => ({ getObject: vi.fn() }));

const board = (companyIds = [companyId]) => ({ type: "board", userId: "board-user", companyIds, source: "session", isInstanceAdmin: false });
const agentActor = (source = "agent_jwt") => ({ type: "agent", agentId, companyId, runId: "run-1", source });

async function createApp(actor: Record<string, unknown>) {
  vi.doMock("../services/index.js", () => ({ accessService: () => mockAccessService }));
  vi.doMock("../modules/missions/index.js", async () => {
    const { MissionError } = await vi.importActual<typeof import("../modules/missions/application/ports.js")>("../modules/missions/application/ports.js");
    return { createMissions: () => mockMissions, MissionError };
  });
  const [{ missionRoutes }, { errorHandler }] = await Promise.all([
    import("../routes/missions.js"),
    vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", missionRoutes({} as any, mockStorage as any));
  app.use(errorHandler);
  return app;
}

const createBody = { prompt: "Build a landing page for the spring launch", idempotencyKey: "mission-key-0001", project: { mode: "create" } };

describe("mission routes", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mockMissions.missionsEnabled.mockResolvedValue(true);
    mockAccessService.decide.mockResolvedValue({ allowed: true });
    mockMissions.list.mockResolvedValue({ items: [], nextCursor: null, counts: { active: 0, completed: 0, stopped: 0 } });
    mockMissions.create.mockResolvedValue({ mission: { id: missionId }, replayed: false });
  });

  it("hides missions while the flag is off", async () => {
    mockMissions.missionsEnabled.mockResolvedValue(false);
    const res = await request(await createApp(board())).get(`/api/companies/${companyId}/missions`);
    expect(res.status).toBe(404);
    expect(mockMissions.list).not.toHaveBeenCalled();
  });

  it("refuses another company's missions", async () => {
    const res = await request(await createApp(board([otherCompanyId]))).get(`/api/companies/${companyId}/missions`);
    expect(res.status).toBe(403);
    expect(mockMissions.list).not.toHaveBeenCalled();
  });

  it("passes the list query through, with the limit as a number (M4)", async () => {
    const res = await request(await createApp(board())).get(`/api/companies/${companyId}/missions`)
      .query({ state: "active", q: "pricing", cursor: missionId, limit: "20" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ items: [], nextCursor: null, counts: { active: 0, completed: 0, stopped: 0 } });
    expect(mockMissions.list).toHaveBeenCalledWith(companyId, { state: "active", q: "pricing", cursor: missionId, limit: 20 });
  });

  it("rejects an unknown list state or a limit over 100 before the module runs", async () => {
    for (const query of [{ state: "paused" }, { limit: "101" }, { sort: "title" }]) {
      const res = await request(await createApp(board())).get(`/api/companies/${companyId}/missions`).query(query);
      expect(res.status, JSON.stringify(query)).toBe(400);
    }
    expect(mockMissions.list).not.toHaveBeenCalled();
  });

  describe("files on a request (M4)", () => {
    it("ends the hold for a board member, and passes attachmentsPending through create and change requests", async () => {
      mockMissions.inputsReady.mockResolvedValue({ id: missionId, inputsHeldUntil: null });
      mockMissions.requestChanges.mockResolvedValue({ id: missionId });
      const app = await createApp(board());
      const ready = await request(app).post(`/api/companies/${companyId}/missions/${missionId}/inputs-ready`).send({});
      expect(ready.status, JSON.stringify(ready.body)).toBe(200);
      expect(mockMissions.inputsReady).toHaveBeenCalledWith({ companyId, missionId, userId: "board-user" });

      const created = await request(app).post(`/api/companies/${companyId}/missions`).send({ ...createBody, attachmentsPending: true });
      expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
      expect(mockMissions.create).toHaveBeenCalledWith(expect.objectContaining({ body: expect.objectContaining({ attachmentsPending: true }) }));

      const changes = await request(app).post(`/api/companies/${companyId}/missions/${missionId}/changes`)
        .send({ expectedPhaseVersion: 3, text: "Use the attached logo", attachmentsPending: true });
      expect(changes.status, JSON.stringify(changes.body)).toBe(200);
      expect(mockMissions.requestChanges).toHaveBeenCalledWith(expect.objectContaining({ attachmentsPending: true, text: "Use the attached logo" }));
    });

    it("refuses inputs-ready from an agent or another company", async () => {
      const fromAgent = await request(await createApp(agentActor())).post(`/api/companies/${companyId}/missions/${missionId}/inputs-ready`).send({});
      expect(fromAgent.status).toBe(403);
      const elsewhere = await request(await createApp(board([otherCompanyId]))).post(`/api/companies/${companyId}/missions/${missionId}/inputs-ready`).send({});
      expect(elsewhere.status).toBe(403);
      expect(mockMissions.inputsReady).not.toHaveBeenCalled();
    });
  });

  describe("drafts (M4)", () => {
    const draftId = "55555555-5555-4555-8555-555555555555";

    it("lists, saves and deletes the signed-in person's drafts", async () => {
      mockMissions.drafts.list.mockResolvedValue([]);
      mockMissions.drafts.save.mockResolvedValue({ id: draftId, prompt: "Plan a launch email" });
      const app = await createApp(board());
      expect((await request(app).get(`/api/companies/${companyId}/mission-drafts`)).status).toBe(200);
      expect(mockMissions.drafts.list).toHaveBeenCalledWith(companyId, "board-user");

      const saved = await request(app).put(`/api/companies/${companyId}/mission-drafts/${draftId}`).send({ prompt: "  Plan a launch email  ", parentMissionId: missionId });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(mockMissions.drafts.save).toHaveBeenCalledWith({ companyId, userId: "board-user", draftId, prompt: "Plan a launch email", parentMissionId: missionId });

      expect((await request(app).delete(`/api/companies/${companyId}/mission-drafts/${draftId}`)).status).toBe(204);
      expect(mockMissions.drafts.delete).toHaveBeenCalledWith({ companyId, userId: "board-user", draftId });
    });

    it("keeps drafts from agents, other companies and people with no user id", async () => {
      for (const actor of [agentActor(), board([otherCompanyId]), { ...board(), userId: null }]) {
        const res = await request(await createApp(actor)).get(`/api/companies/${companyId}/mission-drafts`);
        expect(res.status, JSON.stringify(actor)).toBe(403);
      }
      expect(mockMissions.drafts.list).not.toHaveBeenCalled();
    });

    it("rejects an empty prompt, an unknown key or a malformed id before the module runs", async () => {
      const app = await createApp(board());
      for (const [id, body] of [[draftId, { prompt: "   " }], [draftId, { prompt: "Plan", title: "x" }], ["not-a-uuid", { prompt: "Plan" }]] as const) {
        const res = await request(app).put(`/api/companies/${companyId}/mission-drafts/${id}`).send(body);
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
      expect(mockMissions.drafts.save).not.toHaveBeenCalled();
    });

    it("answers someone else's draft as not found", async () => {
      const { MissionError } = await import("../modules/missions/application/ports.js");
      mockMissions.drafts.delete.mockRejectedValue(new MissionError("not_found", "mission_draft_not_found", "Draft not found"));
      const res = await request(await createApp(board())).delete(`/api/companies/${companyId}/mission-drafts/${draftId}`);
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ details: { code: "mission_draft_not_found" } });
    });
  });

  it("creates a mission for a board user and passes the add-agent decision through", async () => {
    mockAccessService.decide.mockResolvedValue({ allowed: false });
    const res = await request(await createApp(board())).post(`/api/companies/${companyId}/missions`).send(createBody);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockMissions.create).toHaveBeenCalledWith(expect.objectContaining({ companyId, userId: "board-user", canProvisionAgents: false }));

    mockMissions.create.mockResolvedValue({ mission: { id: missionId }, replayed: true });
    const replay = await request(await createApp(board())).post(`/api/companies/${companyId}/missions`).send(createBody);
    expect(replay.status).toBe(200);
  });

  it("keeps mission writes to board users", async () => {
    const res = await request(await createApp(agentActor())).post(`/api/companies/${companyId}/missions`).send(createBody);
    expect(res.status).toBe(403);
    expect(mockMissions.create).not.toHaveBeenCalled();
  });

  it("rejects an invalid body before the module runs", async () => {
    const res = await request(await createApp(board())).post(`/api/companies/${companyId}/missions`).send({ ...createBody, prompt: "short" });
    expect(res.status).toBe(400);
    expect(mockMissions.create).not.toHaveBeenCalled();
  });

  it("maps module errors to HTTP errors with their code", async () => {
    const { MissionError } = await import("../modules/missions/application/ports.js");
    mockMissions.cancel.mockRejectedValue(new MissionError("conflict", "mission_phase_stale", "The mission changed"));
    const res = await request(await createApp(board())).post(`/api/companies/${companyId}/missions/${missionId}/cancel`).send({ expectedPhaseVersion: 1 });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ details: { code: "mission_phase_stale" } });
  });

  it("launches an approved mission for a board user and validates the execution budget first", async () => {
    mockMissions.launch.mockResolvedValue({ id: missionId, phase: "staffing" });
    const body = { expectedPhaseVersion: 7, executionBudgetCents: 2_000 };
    const res = await request(await createApp(board())).post(`/api/companies/${companyId}/missions/${missionId}/launch`).send(body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockMissions.launch).toHaveBeenCalledWith(expect.objectContaining({
      companyId, missionId, expectedPhaseVersion: 7, executionBudgetCents: 2_000, acknowledgeUnpricedWork: false,
      userId: "board-user", canManageBudgets: expect.any(Boolean),
    }));

    mockMissions.launch.mockClear();
    const zero = await request(await createApp(board())).post(`/api/companies/${companyId}/missions/${missionId}/launch`).send({ ...body, executionBudgetCents: 0 });
    expect(zero.status).toBe(400);
    const agentRes = await request(await createApp(agentActor())).post(`/api/companies/${companyId}/missions/${missionId}/launch`).send(body);
    expect(agentRes.status).toBe(403);
    const other = await request(await createApp(board([otherCompanyId]))).post(`/api/companies/${companyId}/missions/${missionId}/launch`).send(body);
    expect(other.status).toBe(403);
    expect(mockMissions.launch).not.toHaveBeenCalled();
  });

  it("accepts step proposals only from an agent, and answers a rejected one with 422 and its issues", async () => {
    const boardRes = await request(await createApp(board())).post(`/api/missions/${missionId}/brief-proposals`).send({ stepSequence: 1, brief: {} });
    expect(boardRes.status).toBe(403);
    expect(mockMissions.submitBrief).not.toHaveBeenCalled();

    const issues = [{ code: "B1", path: "deliverables", message: "Add a deliverable" }];
    mockMissions.submitBrief.mockResolvedValue({ status: "rejected", issues });
    const res = await request(await createApp(agentActor())).post(`/api/missions/${missionId}/brief-proposals`).send({ stepSequence: 1, brief: {} });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: "mission_proposal_invalid", issues });
    expect(mockMissions.submitBrief).toHaveBeenCalledWith({ companyId, agentId, runId: "run-1", source: "agent_jwt" }, missionId, { stepSequence: 1, brief: {} });
  });

  describe("deliverables download (M5)", () => {
    it("zips the documents and the stored files for the board", async () => {
      const { Readable } = await import("node:stream");
      const { readZipArchive } = await import("@paperclipai/shared/portability-zip");
      mockMissions.deliverablesArchive.mockResolvedValue({ filename: "launch-deliverables.zip", entries: [
        { path: "site/site.md", text: "# Site" },
        { path: "site/files/hero.png", object: { companyId, objectKey: "k/hero.png" } },
        { path: "manifest.json", text: "{}" },
      ] });
      mockStorage.getObject.mockResolvedValue({ stream: Readable.from([Buffer.from([1, 2, 3])]) });
      const app = await createApp(board());
      const response = await request(app).get(`/api/companies/${companyId}/missions/${missionId}/deliverables.zip`)
        .buffer(true).parse((res, done) => { const chunks: Buffer[] = []; res.on("data", (chunk: Buffer) => chunks.push(chunk)); res.on("end", () => done(null, Buffer.concat(chunks))); });
      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toBe("application/zip");
      expect(response.headers["content-disposition"]).toContain("launch-deliverables.zip");
      expect(mockMissions.deliverablesArchive).toHaveBeenCalledWith(companyId, missionId);
      expect(mockStorage.getObject).toHaveBeenCalledWith(companyId, "k/hero.png");
      const zip = await readZipArchive(new Uint8Array(response.body as Buffer));
      expect(Object.keys(zip.files).sort()).toEqual(["manifest.json", "site/files/hero.png", "site/site.md"]);
    });

    it("refuses another company", async () => {
      const app = await createApp(board([otherCompanyId]));
      const response = await request(app).get(`/api/companies/${companyId}/missions/${missionId}/deliverables.zip`);
      expect(response.status).toBe(403);
      expect(mockMissions.deliverablesArchive).not.toHaveBeenCalled();
    });
  });
});
