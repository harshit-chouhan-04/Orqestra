// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesignerMessageView, DesignerStreamEvent } from "@paperclipai/shared";
import { readStreamEvents } from "../api/chat";
import { RequireWorkspace } from "../context/WorkspaceContext";
import { OrqestraChat, replyErrorText, sendErrorText } from "../pages/OrqestraChat";
import { ApiError } from "../api/client";
import { byLabel, byText, click, fakeServer, locationOf, render, settle, type, type Rendered } from "./harness";

const SESSION = { session: { id: "s1", userId: "u1" }, user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" } };
const WORKSPACE = { companyId: "c1", issuePrefix: "ADA", name: "Ada's workspace", created: false };
const STATUS = { available: true, reason: null, ownKey: false, ownKeyReplyCredits: 1 };
const SIGNED_IN = {
  "GET /api/auth/get-session": { body: SESSION },
  "POST /api/me/workspace/ensure": { body: WORKSPACE },
  "GET /api/instance/settings/experimental": { body: { enableMissions: true, enableOrqestraHome: true } },
  "GET /api/companies/c1/credits": { body: { enabled: true, balanceMicro: "50000000", creditValueUsdCents: 1, signupGrantCredits: 100, canStart: true } },
  "GET /api/companies/c1/chat/status": { body: STATUS },
};

const message = (over: Partial<DesignerMessageView>): DesignerMessageView => ({
  id: "m", role: "user", kind: "text", content: "", status: "complete", errorCode: null, credits: null, createdAt: "2026-12-11T10:00:00Z", completedAt: null, draft: null, runResult: null, ...over,
});

function sse(events: DesignerStreamEvent[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

/** Answers the send route with a stream; everything else goes to the JSON fake. */
function withStream(jsonFetch: typeof fetch, body: () => Response) {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (init?.method === "POST" && url.pathname.endsWith("/messages")) return Promise.resolve(body());
    return jsonFetch(input, init);
  });
}

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  vi.unstubAllGlobals();
});

describe("reading the reply stream", () => {
  it("parses events split across chunks and skips noise", async () => {
    const text = sse([{ type: "delta", text: "Hel" }, { type: "delta", text: "lo" }]) + ": keepalive\n\n";
    const bytes = new TextEncoder().encode(text);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 7));
        controller.enqueue(bytes.slice(7, 30));
        controller.enqueue(bytes.slice(30));
        controller.close();
      },
    });
    const seen: DesignerStreamEvent[] = [];
    await readStreamEvents(stream, (event) => seen.push(event));
    expect(seen).toEqual([{ type: "delta", text: "Hel" }, { type: "delta", text: "lo" }]);
  });

  it("says why a reply or a send failed", () => {
    expect(replyErrorText("interrupted")).toBe("This reply was cut off.");
    expect(replyErrorText("model_error")).toBe("The Designer couldn't finish this reply.");
    expect(sendErrorText(new ApiError("busy", 409, "reply_in_progress", null))).toMatch(/still answering/);
    expect(sendErrorText(new ApiError("off", 503, "chat_no_model_key", null))).toMatch(/isn't set up/);
  });
});

describe("the Chat page", () => {
  it("lists chats and streams a reply into the open one, with its credits", async () => {
    const user = message({ id: "u1m", content: "Plan my launch" });
    const reply = message({ id: "r1", role: "assistant", status: "streaming" });
    let detailCalls = 0;
    const server = fakeServer({
      ...SIGNED_IN,
      "GET /api/companies/c1/chat/conversations": { body: [{ id: "k1", title: "Launch", createdAt: "2026-12-11T10:00:00Z", lastMessageAt: null }] },
      "GET /api/companies/c1/chat/conversations/k1": () => {
        detailCalls += 1;
        const messages = detailCalls === 1 ? [] : [user, { ...reply, status: "complete", content: "Start with a list.", credits: "3" }];
        return { body: { id: "k1", title: "Launch", createdAt: "2026-12-11T10:00:00Z", lastMessageAt: null, messages } };
      },
    });
    withStream(server.fetchMock as unknown as typeof fetch, () => new Response(sse([
      { type: "message", message: user },
      { type: "start", message: reply },
      { type: "delta", text: "Start with " },
      { type: "delta", text: "a list." },
      { type: "done", message: { ...reply, status: "complete", content: "Start with a list.", credits: "3" } },
    ]), { headers: { "Content-Type": "text/event-stream" } }));

    view = render(<RequireWorkspace><OrqestraChat /></RequireWorkspace>, { path: "/chat/k1", route: "/chat/:conversationId" });
    await settle(10);
    expect(byText(view.container, "Launch", "a")).not.toBeNull();

    await type(byLabel(view.container, "Message the Designer"), "Plan my launch");
    await click(byText(view.container, "Send", "button"));
    await settle(12);

    expect(view.container.textContent).toContain("Plan my launch");
    expect(view.container.textContent).toContain("Start with a list.");
    expect(byText(view.container, "3 credits", "p")).not.toBeNull();
  });

  it("keeps the message and shows the out-of-credits notice when a send is refused", async () => {
    const server = fakeServer({
      ...SIGNED_IN,
      "GET /api/companies/c1/chat/conversations": { body: [] },
      "GET /api/companies/c1/chat/conversations/k1": { body: { id: "k1", title: "New chat", createdAt: "2026-12-11T10:00:00Z", lastMessageAt: null, messages: [] } },
    });
    withStream(server.fetchMock as unknown as typeof fetch, () => new Response(JSON.stringify({ error: "Out of credits", code: "credits_exhausted" }), { status: 402 }));

    view = render(<RequireWorkspace><OrqestraChat /></RequireWorkspace>, { path: "/chat/k1", route: "/chat/:conversationId" });
    await settle(10);
    const field = byLabel(view.container, "Message the Designer") as HTMLTextAreaElement;
    await type(field, "Hello");
    await click(byText(view.container, "Send", "button"));
    await settle(10);

    expect(view.container.textContent).toContain("You're out of credits");
    expect((byLabel(view.container, "Message the Designer") as HTMLTextAreaElement).value).toBe("Hello");
  });

  it("starts a new chat from its first message", async () => {
    const created = { id: "k9", title: "New chat", createdAt: "2026-12-11T10:00:00Z", lastMessageAt: null };
    const server = fakeServer({
      ...SIGNED_IN,
      "GET /api/companies/c1/chat/conversations": { body: [] },
      "POST /api/companies/c1/chat/conversations": { status: 201, body: created },
      "GET /api/companies/c1/chat/conversations/k9": { body: { ...created, messages: [] } },
    });
    const sent: unknown[] = [];
    withStream(server.fetchMock as unknown as typeof fetch, () => {
      sent.push(true);
      return new Response(sse([]), { headers: { "Content-Type": "text/event-stream" } });
    });

    view = render(<RequireWorkspace><OrqestraChat /></RequireWorkspace>, { path: "/chat", route: "/chat/:conversationId?" });
    await settle(10);
    expect(view.container.textContent).toContain("Chat with the Designer");
    await type(byLabel(view.container, "Message the Designer"), "Help me write a menu");
    await click(byText(view.container, "Send", "button"));
    await settle(12);

    expect(locationOf(view.container)).toBe("/chat/k9");
    expect(sent).toHaveLength(1);
  });
});
