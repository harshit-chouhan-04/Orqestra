import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import {
  createDesignerConversationSchema,
  renameDesignerConversationSchema,
  sendDesignerMessageSchema,
  type DesignerStreamEvent,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { forbidden } from "../errors.js";
import { logActivity } from "../services/index.js";
import { designerChatService, type ChatModelCaller } from "../services/designer-chat.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";

/**
 * Chat with the Designer (doc/plans/2026-12-11-orqestra-saas-chat.md).
 * A conversation is private to the person who started it. Sending a message
 * answers with a Server-Sent Events stream of the reply.
 */
export function designerChatRoutes(db: Db, deps: { streamModel?: ChatModelCaller; env?: Record<string, string | undefined> } = {}) {
  const router = Router();
  const chat = designerChatService(db, deps);

  function owner(req: Request): { companyId: string; userId: string } {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (req.actor.type !== "board" || !req.actor.userId) throw forbidden("Sign in to chat");
    return { companyId, userId: req.actor.userId };
  }

  async function log(req: Request, companyId: string, action: string, entityId: string, details: Record<string, unknown> = {}) {
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action,
      entityType: "chat_conversation",
      entityId,
      details,
    });
  }

  router.get("/companies/:companyId/chat/status", async (req, res) => {
    const { companyId } = owner(req);
    res.set("Cache-Control", "no-store");
    res.json(await chat.status(companyId));
  });

  router.get("/companies/:companyId/chat/conversations", async (req, res) => {
    const { companyId, userId } = owner(req);
    res.set("Cache-Control", "no-store");
    res.json(await chat.list(companyId, userId));
  });

  router.post("/companies/:companyId/chat/conversations", validate(createDesignerConversationSchema), async (req, res) => {
    const { companyId, userId } = owner(req);
    const conversation = await chat.create(companyId, userId, req.body.title);
    await log(req, companyId, "chat.conversation_created", conversation.id);
    res.status(201).json(conversation);
  });

  router.get("/companies/:companyId/chat/conversations/:conversationId", async (req, res) => {
    const { companyId, userId } = owner(req);
    res.set("Cache-Control", "no-store");
    res.json(await chat.get(companyId, userId, req.params.conversationId as string));
  });

  router.patch("/companies/:companyId/chat/conversations/:conversationId", validate(renameDesignerConversationSchema), async (req, res) => {
    const { companyId, userId } = owner(req);
    const conversation = await chat.rename(companyId, userId, req.params.conversationId as string, req.body.title);
    await log(req, companyId, "chat.conversation_renamed", conversation.id, { title: conversation.title });
    res.json(conversation);
  });

  router.delete("/companies/:companyId/chat/conversations/:conversationId", async (req, res) => {
    const { companyId, userId } = owner(req);
    const conversationId = req.params.conversationId as string;
    await chat.remove(companyId, userId, conversationId);
    await log(req, companyId, "chat.conversation_deleted", conversationId);
    res.status(204).end();
  });

  router.post("/companies/:companyId/chat/conversations/:conversationId/messages/:messageId/stop", async (req, res) => {
    const { companyId, userId } = owner(req);
    const stopped = await chat.stop(companyId, userId, req.params.conversationId as string, req.params.messageId as string);
    res.json({ stopped });
  });

  router.post("/companies/:companyId/chat/conversations/:conversationId/messages", validate(sendDesignerMessageSchema), async (req, res) => {
    const { companyId, userId } = owner(req);
    const conversationId = req.params.conversationId as string;
    // Refusals (no credits, a reply in progress) are ordinary JSON errors, sent before the stream opens.
    const turn = await chat.startTurn(companyId, userId, conversationId, req.body);
    await log(req, companyId, "chat.message_sent", conversationId, { messageId: turn.userMessage.id, replyId: turn.reply.id });

    res.status(200);
    res.set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    const send = (event: DesignerStreamEvent) => writeEvent(res, event);
    send({ type: "message", message: turn.userMessage });
    send({ type: "start", message: turn.reply });
    // A closed page does not stop the reply: it is saved and shown on return.
    const outcome = await turn.run(
      (text) => send({ type: "delta", text }),
      (message) => send({ type: "draft", message }),
    );
    if (outcome.error) send({ type: "error", code: outcome.error.code, message: outcome.error.message, reply: outcome.reply });
    else send({ type: "done", message: outcome.reply });
    if (!res.writableEnded) res.end();
  });

  return router;
}

function writeEvent(res: Response, event: DesignerStreamEvent) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`data: ${JSON.stringify(event)}\n\n`);
  (res as Response & { flush?: () => void }).flush?.();
}
