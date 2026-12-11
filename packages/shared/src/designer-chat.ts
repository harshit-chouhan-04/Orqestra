import { z } from "zod";
import { timezoneSchema, type AutomationDraftView, type DesignerMessageKind, type DesignerRunResultView } from "./designer-automation.js";

/**
 * Chat with the Designer (doc/plans/2026-12-11-orqestra-saas-chat.md).
 * A conversation belongs to one person in one workspace. Replies come from a
 * direct, streamed model call; they are not agent runs.
 */

export const DESIGNER_MESSAGE_ROLES = ["user", "assistant"] as const;
export type DesignerMessageRole = (typeof DESIGNER_MESSAGE_ROLES)[number];

export const DESIGNER_MESSAGE_STATUSES = ["complete", "streaming", "failed", "stopped"] as const;
export type DesignerMessageStatus = (typeof DESIGNER_MESSAGE_STATUSES)[number];

/** A reply still marked streaming after this long was cut off (a restart mid-reply). */
export const DESIGNER_STREAM_STALE_MS = 10 * 60 * 1000;

export const DESIGNER_TITLE_MAX = 60;
export const DESIGNER_MESSAGE_MAX = 20_000;

/** Instance general setting `chat`: every key optional; see `resolveChatSettings`. */
export const chatSettingsOverrideSchema = z.object({
  /** Absent: on whenever credits are on. */
  enabled: z.boolean().optional(),
  /** OpenRouter model id (`vendor/model`). Absent: the first allowed, priced platform model. */
  model: z.string().trim().min(1).max(200).optional(),
  maxReplyTokens: z.number().int().min(64).max(32_000).optional(),
  /** Earlier messages sent with each turn. */
  historyMessages: z.number().int().min(1).max(200).optional(),
}).strict();
export type ChatSettingsOverride = z.infer<typeof chatSettingsOverrideSchema>;

export interface ChatSettings {
  enabled: boolean | null;
  model: string | null;
  maxReplyTokens: number;
  historyMessages: number;
}

export const DEFAULT_CHAT_SETTINGS: ChatSettings = {
  enabled: null,
  model: null,
  maxReplyTokens: 2000,
  historyMessages: 40,
};

export function resolveChatSettings(override: ChatSettingsOverride | undefined): ChatSettings {
  const d = DEFAULT_CHAT_SETTINGS;
  return {
    enabled: override?.enabled ?? d.enabled,
    model: override?.model ?? d.model,
    maxReplyTokens: override?.maxReplyTokens ?? d.maxReplyTokens,
    historyMessages: override?.historyMessages ?? d.historyMessages,
  };
}

export const createDesignerConversationSchema = z.object({
  title: z.string().trim().min(1).max(DESIGNER_TITLE_MAX).optional(),
}).strict();
export type CreateDesignerConversation = z.infer<typeof createDesignerConversationSchema>;

export const renameDesignerConversationSchema = z.object({
  title: z.string().trim().min(1).max(DESIGNER_TITLE_MAX),
}).strict();
export type RenameDesignerConversation = z.infer<typeof renameDesignerConversationSchema>;

export const sendDesignerMessageSchema = z.object({
  content: z.string().trim().min(1).max(DESIGNER_MESSAGE_MAX),
  /** Set by the client once per message, so a resend is stored once. */
  clientRequestId: z.string().trim().min(1).max(100),
  /** The person's time zone, for schedules the Designer proposes. Absent: UTC. */
  timezone: timezoneSchema.optional(),
}).strict();
export type SendDesignerMessage = z.infer<typeof sendDesignerMessageSchema>;

export interface DesignerConversationSummary {
  id: string;
  title: string;
  createdAt: string;
  lastMessageAt: string | null;
}

export interface DesignerMessageView {
  id: string;
  role: DesignerMessageRole;
  /** `text` for ordinary messages; `draft` carries `draft`. */
  kind: DesignerMessageKind;
  content: string;
  status: DesignerMessageStatus;
  errorCode: string | null;
  /** Credits this reply cost, once known; null for the person's own messages. */
  credits: string | null;
  createdAt: string;
  completedAt: string | null;
  draft: AutomationDraftView | null;
  /** For a run_result message: which automation run it reports. */
  runResult: DesignerRunResultView | null;
}

export interface DesignerConversationView extends DesignerConversationSummary {
  messages: DesignerMessageView[];
}

/** Why chat can't be used here, or null when it can. */
export type DesignerChatUnavailableReason = "disabled" | "no_model_key" | "no_model";

export interface DesignerChatStatus {
  available: boolean;
  reason: DesignerChatUnavailableReason | null;
  /** True when replies use the workspace's own OpenRouter key. */
  ownKey: boolean;
  /** The flat fee per reply on the own key, in credits. */
  ownKeyReplyCredits: number;
}

/** Events on the send request's Server-Sent Events stream. */
export type DesignerStreamEvent =
  | { type: "message"; message: DesignerMessageView }
  | { type: "start"; message: DesignerMessageView }
  | { type: "delta"; text: string }
  /** An automation draft the Designer proposed during this reply, stored as its own message. */
  | { type: "draft"; message: DesignerMessageView }
  | { type: "done"; message: DesignerMessageView }
  | { type: "error"; code: string; message: string; reply: DesignerMessageView | null };

/** First line of the first message, as a conversation's title. */
export function designerChatTitle(content: string): string {
  const firstLine = content.trim().split(/\r?\n/, 1)[0]!.replace(/\s+/g, " ").trim();
  if (firstLine.length <= DESIGNER_TITLE_MAX) return firstLine || "New chat";
  const cut = firstLine.slice(0, DESIGNER_TITLE_MAX - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > DESIGNER_TITLE_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
