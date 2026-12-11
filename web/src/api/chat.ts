import type {
  DesignerChatStatus,
  DesignerConversationSummary,
  DesignerConversationView,
  DesignerStreamEvent,
} from "@paperclipai/shared";
import { api, ApiError } from "./client";

const base = (companyId: string) => `/companies/${companyId}/chat`;

/**
 * Reads a Server-Sent Events body into events. Each event is one `data:` line
 * holding JSON; anything else is ignored.
 */
export async function readStreamEvents(body: ReadableStream<Uint8Array>, onEvent: (event: DesignerStreamEvent) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const flush = (block: string) => {
    const data = block.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n");
    if (!data) return;
    try {
      onEvent(JSON.parse(data) as DesignerStreamEvent);
    } catch {
      // A malformed event is skipped; the conversation is refetched when the stream ends.
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end = buffer.indexOf("\n\n");
    while (end !== -1) {
      flush(buffer.slice(0, end));
      buffer = buffer.slice(end + 2);
      end = buffer.indexOf("\n\n");
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) flush(buffer);
}

export const chatApi = {
  status: (companyId: string) => api.get<DesignerChatStatus>(`${base(companyId)}/status`),
  list: (companyId: string) => api.get<DesignerConversationSummary[]>(`${base(companyId)}/conversations`),
  create: (companyId: string) => api.post<DesignerConversationSummary>(`${base(companyId)}/conversations`, {}),
  get: (companyId: string, conversationId: string) =>
    api.get<DesignerConversationView>(`${base(companyId)}/conversations/${conversationId}`),
  rename: (companyId: string, conversationId: string, title: string) =>
    api.patch<DesignerConversationSummary>(`${base(companyId)}/conversations/${conversationId}`, { title }),
  remove: (companyId: string, conversationId: string) => api.delete<unknown>(`${base(companyId)}/conversations/${conversationId}`),
  stop: (companyId: string, conversationId: string, messageId: string) =>
    api.post<{ stopped: boolean }>(`${base(companyId)}/conversations/${conversationId}/messages/${messageId}/stop`),

  /**
   * Sends a message and streams the reply. A refusal (no credits, a reply in
   * progress) arrives as an ApiError before any event.
   */
  async send(companyId: string, conversationId: string, input: { content: string; clientRequestId: string },
    onEvent: (event: DesignerStreamEvent) => void): Promise<void> {
    let res: Response;
    try {
      res = await fetch(`/api${base(companyId)}/conversations/${conversationId}/messages`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify(input),
      });
    } catch {
      throw new ApiError("Can't reach Orqestra. Check your connection and try again.", 0, "network", null);
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      let payload: Record<string, unknown> = {};
      try {
        payload = text ? JSON.parse(text) as Record<string, unknown> : {};
      } catch {
        payload = {};
      }
      throw new ApiError(
        typeof payload.error === "string" ? payload.error : `Request failed (${res.status})`,
        res.status,
        typeof payload.code === "string" ? payload.code : null,
        payload,
      );
    }
    await readStreamEvents(res.body, onEvent);
  },
};
