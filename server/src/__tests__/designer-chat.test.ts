import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog, authUsers, companies, companyMemberships, costEvents, createDb, creditLedgerEntries, designerMessages,
} from "@paperclipai/db";
import { designerChatTitle, type DesignerStreamEvent } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { designerChatRoutes } from "../routes/designer-chat.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { creditBalanceMicro, writeCreditEntry } from "../services/credits.js";
import type { ChatModelCall, ChatModelCaller, ChatModelUsage } from "../services/designer-chat.js";
import { instanceSettingsService } from "../services/instance-settings.js";

describe("chat titles", () => {
  it("uses the first line of the first message, cut at a word near 60 characters", () => {
    expect(designerChatTitle("Plan a launch\nwith details")).toBe("Plan a launch");
    expect(designerChatTitle("   ")).toBe("New chat");
    const long = designerChatTitle("Write a launch plan for our ceramics shop's spring collection with emails and a calendar");
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith("…")).toBe(true);
    expect(long).toBe("Write a launch plan for our ceramics shop's spring…");
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

/** A fake model: streams the given chunks and reports the given usage. */
function fakeModel(
  chunks: string[],
  usage: ChatModelUsage | null,
  options: { failAfter?: number; waitFor?: Promise<void>; toolCalls?: Array<{ name: string; input: unknown }> } = {},
) {
  const calls: ChatModelCall[] = [];
  const toolResults: string[] = [];
  const caller: ChatModelCaller = (call) => {
    calls.push(call);
    async function* stream() {
      // Tool calls come first, as a model's first step; then the text step.
      for (const toolCall of options.toolCalls ?? []) {
        const entry = call.tools?.[toolCall.name];
        if (!entry) throw new Error(`no tool ${toolCall.name}`);
        toolResults.push(await entry.execute(toolCall.input));
      }
      for (const [index, chunk] of chunks.entries()) {
        if (options.failAfter !== undefined && index >= options.failAfter) throw new Error("provider down");
        if (index === 1 && options.waitFor) await options.waitFor;
        if (call.signal.aborted) throw new Error("aborted");
        yield chunk;
      }
    }
    return { textStream: stream(), usage: Promise.resolve(usage) };
  };
  return { caller, calls, toolResults };
}

const USAGE: ChatModelUsage = { providerRequestId: "gen-1", inputTokens: 1000, cachedInputTokens: 0, outputTokens: 500, reportedCostUsd: 0.04 };
const ENV = { PAPERCLIP_PLATFORM_OPENROUTER_API_KEY: "platform-fixture-key" };

function events(text: string): DesignerStreamEvent[] {
  return text.split("\n\n").filter((block) => block.startsWith("data: ")).map((block) => JSON.parse(block.slice(6)) as DesignerStreamEvent);
}

describeEmbeddedPostgres("chat with the Designer", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-designer-chat-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    await instanceSettingsService(db).updateGeneral({
      credits: { enabled: true, markup: 2, creditValueUsdCents: 1, minimumToStartCredits: 5, ownKeyFee: { runCredits: 2, chatReplyCredits: 1 } },
      chat: { model: "openai/gpt-test", maxReplyTokens: 800, historyMessages: 10 },
    });
  });

  async function person(credits = 100, role = "owner") {
    const userId = `user-${randomUUID()}`;
    await db.insert(authUsers).values({ id: userId, name: "Ada", email: `${userId}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    const prefix = `D${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const [company] = await db.insert(companies).values({ name: "Chat test", issuePrefix: prefix, personalOwnerUserId: userId }).returning({ id: companies.id });
    const companyId = company!.id;
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "owner" });
    if (credits) await writeCreditEntry(db, { companyId, kind: "grant", amountMicro: BigInt(credits) * 1_000_000n, idempotencyKey: "grant" });
    const actor: Express.Request["actor"] = {
      type: "board", userId, source: "session", isInstanceAdmin: false,
      companyIds: [companyId], memberships: [{ companyId, membershipRole: role as "owner", status: "active" }],
    };
    return { companyId, userId, actor };
  }

  function appAs(actor: Express.Request["actor"], caller: ChatModelCaller, env: Record<string, string | undefined> = ENV) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", designerChatRoutes(db, { streamModel: caller, env }));
    app.use(errorHandler);
    return app;
  }

  async function newConversation(app: express.Express, companyId: string) {
    const created = await request(app).post(`/api/companies/${companyId}/chat/conversations`).send({});
    expect(created.status).toBe(201);
    return created.body.id as string;
  }

  it("streams a reply, stores both messages, titles the chat and charges the usage once", async () => {
    const { companyId, userId, actor } = await person();
    const model = fakeModel(["Hello", ", Ada."], USAGE);
    const app = appAs(actor, model.caller);
    const conversationId = await newConversation(app, companyId);

    const sent = await request(app).post(`/api/companies/${companyId}/chat/conversations/${conversationId}/messages`)
      .send({ content: "Help me plan a launch\nfor spring", clientRequestId: "m1" });
    expect(sent.status).toBe(200);
    expect(sent.headers["content-type"]).toMatch(/text\/event-stream/);
    const stream = events(sent.text);
    expect(stream.map((event) => event.type)).toEqual(["message", "start", "delta", "delta", "done"]);
    const done = stream.at(-1) as Extract<DesignerStreamEvent, { type: "done" }>;
    expect(done.message).toMatchObject({ role: "assistant", content: "Hello, Ada.", status: "complete" });
    // $0.04 at markup 2 and 1 cent per credit is 8 credits.
    expect(done.message.credits).toBe("8");

    expect(model.calls[0]).toMatchObject({ credential: "platform-fixture-key", model: "openai/gpt-test", maxOutputTokens: 800 });
    expect(model.calls[0]!.messages).toEqual([{ role: "user", content: "Help me plan a launch\nfor spring" }]);

    const conversation = await request(app).get(`/api/companies/${companyId}/chat/conversations/${conversationId}`);
    expect(conversation.body).toMatchObject({ title: "Help me plan a launch" });
    expect(conversation.body.messages.map((m: { role: string; content: string }) => [m.role, m.content])).toEqual([
      ["user", "Help me plan a launch\nfor spring"], ["assistant", "Hello, Ada."],
    ]);

    const [cost] = await db.select().from(costEvents).where(eq(costEvents.companyId, companyId));
    expect(cost).toMatchObject({ usageKind: "chat", paidBy: "platform", responsibleUserId: userId, model: "openai/gpt-test", agentId: null });
    expect(await creditBalanceMicro(db, companyId)).toBe(92_000_000n);

    const actions = (await db.select({ action: activityLog.action }).from(activityLog).where(eq(activityLog.companyId, companyId))).map((row) => row.action);
    expect(actions).toEqual(expect.arrayContaining(["chat.conversation_created", "chat.message_sent"]));
  });

  it("sends the earlier messages with the next turn", async () => {
    const { companyId, actor } = await person();
    const model = fakeModel(["Sure."], USAGE);
    const app = appAs(actor, model.caller);
    const conversationId = await newConversation(app, companyId);
    await request(app).post(`/api/companies/${companyId}/chat/conversations/${conversationId}/messages`).send({ content: "First", clientRequestId: "a" });
    await request(app).post(`/api/companies/${companyId}/chat/conversations/${conversationId}/messages`).send({ content: "Second", clientRequestId: "b" });
    expect(model.calls[1]!.messages).toEqual([
      { role: "user", content: "First" }, { role: "assistant", content: "Sure." }, { role: "user", content: "Second" },
    ]);
  });

  it("refuses a turn without enough credits and stores nothing", async () => {
    const { companyId, actor } = await person(2);
    const model = fakeModel(["Hi"], USAGE);
    const app = appAs(actor, model.caller);
    const conversationId = await newConversation(app, companyId);
    const sent = await request(app).post(`/api/companies/${companyId}/chat/conversations/${conversationId}/messages`).send({ content: "Hi", clientRequestId: "x" });
    expect(sent.status).toBe(402);
    expect(sent.body.code).toBe("credits_exhausted");
    expect(model.calls).toHaveLength(0);
    expect(await db.select().from(designerMessages).where(eq(designerMessages.conversationId, conversationId))).toEqual([]);
  });

  it("stores a resent message once", async () => {
    const { companyId, actor } = await person();
    const app = appAs(actor, fakeModel(["Hi"], USAGE).caller);
    const conversationId = await newConversation(app, companyId);
    const path = `/api/companies/${companyId}/chat/conversations/${conversationId}/messages`;
    expect((await request(app).post(path).send({ content: "Hi", clientRequestId: "same" })).status).toBe(200);
    const again = await request(app).post(path).send({ content: "Hi", clientRequestId: "same" });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("message_already_sent");
  });

  it("ends a failed reply as failed with its error, and still charges reported usage", async () => {
    const { companyId, actor } = await person();
    const app = appAs(actor, fakeModel(["Part", "rest"], USAGE, { failAfter: 1 }).caller);
    const conversationId = await newConversation(app, companyId);
    const sent = await request(app).post(`/api/companies/${companyId}/chat/conversations/${conversationId}/messages`).send({ content: "Hi", clientRequestId: "f" });
    const last = events(sent.text).at(-1) as Extract<DesignerStreamEvent, { type: "error" }>;
    expect(last).toMatchObject({ type: "error", code: "model_error" });
    expect(last.reply).toMatchObject({ status: "failed", content: "Part", errorCode: "model_error", credits: "8" });
  });

  it("stops a streaming reply, and refuses a second message while one streams", async () => {
    const { companyId, actor } = await person();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const app = appAs(actor, fakeModel(["One", " two"], USAGE, { waitFor: gate }).caller);
    const conversationId = await newConversation(app, companyId);
    const path = `/api/companies/${companyId}/chat/conversations/${conversationId}/messages`;
    const first = request(app).post(path).send({ content: "Hi", clientRequestId: "s1" }).then((res) => res);

    let replyId: string | undefined;
    for (let attempt = 0; attempt < 50 && !replyId; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const [row] = await db.select({ id: designerMessages.id }).from(designerMessages)
        .where(and(eq(designerMessages.conversationId, conversationId), eq(designerMessages.status, "streaming")));
      replyId = row?.id;
    }
    expect(replyId).toBeTruthy();

    const busy = await request(app).post(path).send({ content: "Again", clientRequestId: "s2" });
    expect(busy.status).toBe(409);
    expect(busy.body.code).toBe("reply_in_progress");

    const stopped = await request(app).post(`${path}/${replyId}/stop`);
    expect(stopped.body).toEqual({ stopped: true });
    release();
    const finished = events((await first).text).at(-1) as Extract<DesignerStreamEvent, { type: "done" }>;
    expect(finished.message).toMatchObject({ status: "stopped", content: "One" });
  });

  it("keeps conversations private, lists them newest first, renames and deletes", async () => {
    const ada = await person();
    const app = appAs(ada.actor, fakeModel(["Hi"], USAGE).caller);
    const first = await newConversation(app, ada.companyId);
    const second = await newConversation(app, ada.companyId);
    await request(app).post(`/api/companies/${ada.companyId}/chat/conversations/${first}/messages`).send({ content: "Older chat now newest", clientRequestId: "n" });

    const list = await request(app).get(`/api/companies/${ada.companyId}/chat/conversations`);
    expect(list.body.map((c: { id: string }) => c.id)).toEqual([first, second]);

    // Another member of the same workspace sees none of Ada's chats.
    const otherId = `user-${randomUUID()}`;
    await db.insert(authUsers).values({ id: otherId, name: "Bo", email: `${otherId}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    const bo = appAs({ ...ada.actor, userId: otherId } as Express.Request["actor"], fakeModel(["Hi"], USAGE).caller);
    expect((await request(bo).get(`/api/companies/${ada.companyId}/chat/conversations`)).body).toEqual([]);
    expect((await request(bo).get(`/api/companies/${ada.companyId}/chat/conversations/${first}`)).status).toBe(404);
    // A different workspace is refused outright.
    const outsider = await person();
    expect((await request(appAs(outsider.actor, fakeModel([], null).caller)).get(`/api/companies/${ada.companyId}/chat/conversations`)).status).toBe(403);

    const renamed = await request(app).patch(`/api/companies/${ada.companyId}/chat/conversations/${second}`).send({ title: "Ideas" });
    expect(renamed.body.title).toBe("Ideas");
    expect((await request(app).delete(`/api/companies/${ada.companyId}/chat/conversations/${second}`)).status).toBe(204);
    expect((await request(app).get(`/api/companies/${ada.companyId}/chat/conversations`)).body.map((c: { id: string }) => c.id)).toEqual([first]);
  });

  it("refuses viewers' writes and says when chat isn't set up", async () => {
    const viewer = await person(100, "viewer");
    expect((await request(appAs(viewer.actor, fakeModel([], null).caller)).post(`/api/companies/${viewer.companyId}/chat/conversations`).send({})).status).toBe(403);

    const { companyId, actor } = await person();
    const noKey = appAs(actor, fakeModel([], null).caller, {});
    expect((await request(noKey).get(`/api/companies/${companyId}/chat/status`)).body).toEqual({
      available: false, reason: "no_model_key", ownKey: false, ownKeyReplyCredits: 1,
    });
    const conversationId = await newConversation(noKey, companyId);
    const sent = await request(noKey).post(`/api/companies/${companyId}/chat/conversations/${conversationId}/messages`).send({ content: "Hi", clientRequestId: "k" });
    expect(sent.status).toBe(503);
    expect(sent.body.code).toBe("chat_no_model_key");

    expect((await request(appAs(actor, fakeModel([], null).caller)).get(`/api/companies/${companyId}/chat/status`)).body)
      .toMatchObject({ available: true, ownKey: false });
  });

  it("uses the workspace's own key, charging the flat chat fee instead of usage", async () => {
    const { companyId, userId, actor } = await person(10);
    await aiConnectionService(db).save(companyId, userId, {
      provider: "openrouter", method: "api_key", name: "My key", ownership: "shared", apiKey: "own-fixture-key", agentIds: [], allAgents: true,
    }, "own-fixture-key");
    const model = fakeModel(["Hi"], USAGE);
    const app = appAs(actor, model.caller);
    expect((await request(app).get(`/api/companies/${companyId}/chat/status`)).body).toMatchObject({ available: true, ownKey: true });
    const conversationId = await newConversation(app, companyId);
    const sent = await request(app).post(`/api/companies/${companyId}/chat/conversations/${conversationId}/messages`).send({ content: "Hi", clientRequestId: "o" });
    const done = events(sent.text).at(-1) as Extract<DesignerStreamEvent, { type: "done" }>;
    expect(done.message.credits).toBe("1");
    expect(model.calls[0]!.credential).toBe("own-fixture-key");
    expect(model.calls[0]!.fetch).toBeUndefined();
    expect(await db.select().from(costEvents).where(eq(costEvents.companyId, companyId))).toEqual([]);
    const fees = await db.select().from(creditLedgerEntries).where(and(eq(creditLedgerEntries.companyId, companyId), eq(creditLedgerEntries.kind, "fee")));
    expect(fees).toEqual([expect.objectContaining({ amountMicro: -1_000_000n, idempotencyKey: `fee:chat:${done.message.id}` })]);
  });

  describe("automation drafts", () => {
    const DRAFT = {
      name: "Morning AI news",
      summary: "Five bullets on the day's AI news.",
      trigger: { kind: "schedule", cron: "0 9 * * 1-5", label: "Every weekday at 9:00" },
      steps: [{ title: "Find and summarise the news", instructions: "Search and write five bullets.", effort: "medium", apps: ["Linear"] }],
      instructions: "Every weekday, find the top AI news and write five bullets.",
    };

    it("stores a draft the Designer proposes, streams it, and replaces it with a newer one", async () => {
      const { companyId, actor } = await person();
      const model = fakeModel(["Here is a draft."], USAGE, { toolCalls: [{ name: "propose_automation", input: DRAFT }] });
      const app = appAs(actor, model.caller);
      const conversationId = await newConversation(app, companyId);
      const path = `/api/companies/${companyId}/chat/conversations/${conversationId}/messages`;

      const sent = await request(app).post(path).send({ content: "Send me AI news every morning", clientRequestId: "d1", timezone: "Asia/Kolkata" });
      const stream = events(sent.text);
      expect(stream.map((event) => event.type)).toEqual(["message", "start", "draft", "delta", "done"]);
      const draftEvent = stream[2] as Extract<DesignerStreamEvent, { type: "draft" }>;
      expect(draftEvent.message).toMatchObject({
        role: "assistant", kind: "draft", status: "complete", credits: null,
        draft: {
          name: "Morning AI news", state: "current",
          trigger: { kind: "schedule", cron: "0 9 * * 1-5", timezone: "Asia/Kolkata", label: "Every weekday at 9:00" },
          steps: [{ apps: [{ name: "Linear", slug: "linear" }] }],
          estimate: { runsPerMonth: 21, ownKey: false },
        },
      });
      expect(model.toolResults[0]).toMatch(/now shown to the person as a card/);
      expect(model.toolResults[0]).toMatch(/It needs Linear, which this workspace hasn't connected yet\. .*Connect button/);
      expect(model.calls[0]!.system).toContain("propose_automation");
      // The prompt lists the apps that can be connected here, not the ones that need setup first.
      const appsLine = model.calls[0]!.system.split("\n").find((line) => line.startsWith("Can be connected"))!;
      expect(appsLine).toContain("Linear");
      expect(appsLine).not.toContain("Slack");
      expect(model.calls[0]!.system).toContain("Connected in this workspace: none yet.");
      expect(Object.keys(model.calls[0]!.tools ?? {})).toEqual(["propose_automation"]);

      // The reply is still charged once, and the draft carries no charge of its own.
      expect((stream.at(-1) as Extract<DesignerStreamEvent, { type: "done" }>).message).toMatchObject({ content: "Here is a draft.", credits: "8" });

      // A second draft replaces the first; the model sees the first in its history.
      await request(app).post(path).send({ content: "Make it 8am", clientRequestId: "d2", timezone: "Asia/Kolkata" });
      expect(model.calls[1]!.messages.some((m) => typeof m.content === "string" && m.content.includes("Automation draft shown to the person"))).toBe(true);
      const conversation = await request(app).get(`/api/companies/${companyId}/chat/conversations/${conversationId}`);
      const drafts = conversation.body.messages.filter((m: { kind: string }) => m.kind === "draft");
      expect(drafts.map((m: { draft: { state: string } }) => m.draft.state)).toEqual(["replaced", "current"]);
    });

    it("tells the model what is wrong with a bad draft and stores nothing", async () => {
      const { companyId, actor } = await person();
      const tooOften = { ...DRAFT, trigger: { kind: "schedule", cron: "*/5 * * * *", label: "Every 5 minutes" } };
      const model = fakeModel(["Let me fix that."], USAGE, {
        toolCalls: [{ name: "propose_automation", input: tooOften }, { name: "propose_automation", input: { name: "x" } }, { name: "propose_automation", input: tooOften }],
      });
      const app = appAs(actor, model.caller);
      const conversationId = await newConversation(app, companyId);
      const sent = await request(app).post(`/api/companies/${companyId}/chat/conversations/${conversationId}/messages`).send({ content: "Check every 5 minutes", clientRequestId: "b1" });
      expect(events(sent.text).map((event) => event.type)).toEqual(["message", "start", "delta", "done"]);
      expect(model.toolResults[0]).toMatch(/not saved: The schedule runs more often than once every 60 minutes/);
      expect(model.toolResults[1]).toMatch(/not saved: .*summary/);
      expect(model.toolResults[2]).toMatch(/Stop proposing drafts/);
      const kinds = (await db.select({ kind: designerMessages.kind }).from(designerMessages).where(eq(designerMessages.conversationId, conversationId))).map((row) => row.kind);
      expect(kinds.sort()).toEqual(["text", "text"]);
    });

    it("refuses a draft with an app Orqestra doesn't have or can't connect here", async () => {
      const { companyId, actor } = await person();
      const withApps = (apps: string[]) => ({ ...DRAFT, steps: [{ ...DRAFT.steps[0], apps }] });
      const model = fakeModel(["I can't use Slack yet."], USAGE, {
        toolCalls: [{ name: "propose_automation", input: withApps(["Slack", "Gmailish"]) }],
      });
      const app = appAs(actor, model.caller);
      const conversationId = await newConversation(app, companyId);
      const sent = await request(app).post(`/api/companies/${companyId}/chat/conversations/${conversationId}/messages`).send({ content: "Post it to Slack", clientRequestId: "u1" });
      expect(events(sent.text).map((event) => event.type)).toEqual(["message", "start", "delta", "done"]);
      expect(model.toolResults[0]).toMatch(/not saved: Orqestra has no app called Gmailish\. Slack can't be connected on this Orqestra yet\./);
      const kinds = (await db.select({ kind: designerMessages.kind }).from(designerMessages).where(eq(designerMessages.conversationId, conversationId))).map((row) => row.kind);
      expect(kinds.sort()).toEqual(["text", "text"]);
    });

    it("finishes a reply that is only a draft, and offers no tool when automations are off", async () => {
      const { companyId, actor } = await person();
      const app = appAs(actor, fakeModel([], USAGE, { toolCalls: [{ name: "propose_automation", input: { ...DRAFT, trigger: { kind: "manual" } } }] }).caller);
      const conversationId = await newConversation(app, companyId);
      const sent = await request(app).post(`/api/companies/${companyId}/chat/conversations/${conversationId}/messages`).send({ content: "Draft it", clientRequestId: "o1" });
      const last = events(sent.text).at(-1)!;
      expect(last).toMatchObject({ type: "done", message: { status: "complete", content: "" } });

      await instanceSettingsService(db).updateGeneral({ automations: { enabled: false } });
      const off = fakeModel(["Hi"], USAGE);
      await request(appAs(actor, off.caller)).post(`/api/companies/${companyId}/chat/conversations/${conversationId}/messages`).send({ content: "Hi", clientRequestId: "o2" });
      expect(off.calls[0]!.tools).toBeUndefined();
      expect(off.calls[0]!.system).not.toContain("propose_automation");
      await instanceSettingsService(db).updateGeneral({ automations: {} });
    });
  });
});
