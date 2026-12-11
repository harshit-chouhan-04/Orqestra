import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { stepCountIs, streamText, tool, type ModelMessage } from "ai";
import type { ZodType } from "zod";
import {
  connectionGrants,
  creditLedgerEntries,
  designerConversations,
  designerMessages,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  DESIGNER_STREAM_STALE_MS,
  automationDraftInputSchema,
  designerChatTitle,
  resolveAutomationsSettings,
  AUTOMATION_RUN_OUTCOMES,
  type AutomationDraft,
  type AutomationDraftApp,
  type AutomationRunOutcome,
  type ConsumerAppView,
  type AutomationsSettings,
  type DesignerRunResultView,
  type DesignerMessageKind,
  creditsToMicro,
  formatMicroCredits,
  resolveChatSettings,
  type DesignerConversationSummary,
  type DesignerConversationView,
  type DesignerMessageStatus,
  type DesignerMessageView,
  type ChatSettings,
  type DesignerChatStatus,
  type DesignerChatUnavailableReason,
  type CreditsSettings,
} from "@paperclipai/shared";
import { notFound, HttpError } from "../errors.js";
import { aiConnectionService } from "./ai-connections.js";
import { withOperationAccountingTransaction } from "./accounting-transaction.js";
import { createCostEventInTransaction } from "./costs.js";
import {
  CREDITS_EXHAUSTED,
  CREDITS_EXHAUSTED_MESSAGE,
  creditBalanceMicro,
  creditsAdmissionBlock,
  loadCreditsSettings,
  writeCreditEntry,
} from "./credits.js";
import { instanceSettingsService } from "./instance-settings.js";
import { pricePlatformCall, type PlatformCallUsage } from "./platform-inference-meter.js";
import { platformFastResponseModel, platformOpenRouterAccess } from "./platform-inference-proxy.js";
import { findWorkspaceModelKey, type WorkspaceModelKey } from "./workspace-model-key.js";
import { openRouterModelId } from "./openrouter-pricing.js";
import { checkAutomationDraft, draftHistoryText, estimateAutomationRun } from "./designer-automation-drafts.js";
import { paperclipGoogleSignInAvailable } from "./google-sign-in-availability.js";
import { paperclipCloudConnectorCapabilitiesFromEnv } from "./paperclip-cloud-connector.js";
import { toolAccessService } from "./tool-access.js";
import { consumerAppsService } from "./tool-access/consumer-apps.js";

/**
 * Chat with the Designer (doc/plans/2026-12-11-orqestra-saas-chat.md).
 * A turn is one direct, streamed model call. On Orqestra's key the reply's
 * usage becomes a cost row that is charged in credits; on the workspace's own
 * key the reply costs the flat chat fee instead.
 */

export const DESIGNER_SYSTEM_PROMPT = [
  "You are the Designer, Orqestra's assistant. Orqestra lets a person describe work and have a team of AI specialists plan and do it.",
  "Help the person think a task through, ask a short question when something important is unclear, and draft text when they ask.",
  "You cannot run work, use apps or browse the web from this chat. When a task needs a team to do it, say so and suggest they start it as a request on the Home page.",
  "Never claim to have done something you have not done. Keep answers clear and plain; use short paragraphs and lists where they help.",
].join("\n");

function runResultView(payload: Record<string, unknown>): DesignerRunResultView | null {
  const { automationId, routineRunId, outcome } = payload;
  if (typeof automationId !== "string" || typeof routineRunId !== "string") return null;
  if (!AUTOMATION_RUN_OUTCOMES.includes(outcome as AutomationRunOutcome)) return null;
  return { automationId, routineRunId, outcome: outcome as AutomationRunOutcome };
}

/** Added to the system prompt when the Designer may propose automations. */
export const DESIGNER_AUTOMATION_PROMPT = [
  "Automations: when the person wants work done again and again, or on a schedule, you can set it up as an automation that a specialist agent runs for them.",
  "First make sure you know what to do, when (a schedule or only when they ask), which apps it needs, and what a good result looks like. Ask one short question at a time for what is missing.",
  "Then call propose_automation once. It shows the person a draft card with Try once and Approve buttons. Never say an automation is set up or running: the person decides.",
  "If the tool says the draft was not saved, fix what it says and call it again. To change a draft, propose a new one; it replaces the old card.",
  "One-off work is not an automation: suggest a request on the Home page for that.",
].join("\n");

/**
 * The apps an automation may use: the ones this workspace connected and the
 * ones it can connect here (doc/plans/2026-12-11-orqestra-saas-app-connections.md,
 * decision 6). Apps that need setup on the server first are left out.
 */
export function designerAppsPrompt(apps: readonly ConsumerAppView[]): string {
  const names = (list: readonly ConsumerAppView[]) => list.map((app) => app.name).sort((a, b) => a.localeCompare(b)).join(", ");
  const connected = apps.filter((app) => app.connection && !app.connection.needsAttention);
  const connectable = apps.filter((app) => app.method && !(app.connection && !app.connection.needsAttention));
  return [
    "Apps: an automation can only use apps from these two lists. Name them exactly as written.",
    `Connected in this workspace: ${connected.length ? names(connected) : "none yet"}.`,
    `Can be connected (the person connects it from the draft card): ${connectable.length ? names(connectable) : "none"}.`,
    "If the work needs an app that is in neither list, say Orqestra can't connect it yet, and propose a draft without it only if the work still makes sense.",
  ].join("\n");
}

/** Why a draft naming these apps can't be stored, or null when every app can be used here. */
export function unusableDraftApps(draftApps: readonly AutomationDraftApp[], apps: readonly ConsumerAppView[]): string | null {
  const bySlug = new Map(apps.map((app) => [app.slug, app]));
  const unknown = draftApps.filter((app) => !app.slug || !bySlug.has(app.slug)).map((app) => app.name);
  const unavailable = draftApps
    .filter((app) => app.slug && bySlug.has(app.slug) && !bySlug.get(app.slug)!.method && !bySlug.get(app.slug)!.connection)
    .map((app) => app.name);
  const reasons = [
    ...(unknown.length ? [`Orqestra has no app called ${unknown.join(", ")}.`] : []),
    ...(unavailable.length ? [`${unavailable.join(", ")} can't be connected on this Orqestra yet.`] : []),
  ];
  return reasons.length ? reasons.join(" ") : null;
}

const MAX_DRAFT_TRIES = 2;

const MAX_HISTORY_CHARACTERS = 60_000;

export interface ChatModelUsage extends Omit<PlatformCallUsage, "model"> {}

export interface ChatModelStream {
  textStream: AsyncIterable<string>;
  /** Settles after the stream ends, with whatever usage the provider reported. */
  usage: Promise<ChatModelUsage | null>;
}

/** A tool the model may call while it streams; `execute` returns the text the model sees. */
export interface ChatModelTool {
  description: string;
  inputSchema: ZodType;
  execute: (input: unknown) => Promise<string>;
}

export interface ChatModelCall {
  credential: string;
  model: string;
  fetch?: typeof fetch;
  system: string;
  messages: ModelMessage[];
  maxOutputTokens: number;
  signal: AbortSignal;
  /** Tools by name. With tools the call may take a few steps: call a tool, then finish the reply. */
  tools?: Record<string, ChatModelTool>;
}

export type ChatModelCaller = (call: ChatModelCall) => ChatModelStream;

/** The real model call: OpenRouter through the AI SDK, streamed. */
export const streamOpenRouterChat: ChatModelCaller = (call) => {
  const provider = createOpenRouter({ apiKey: call.credential, ...(call.fetch ? { fetch: call.fetch } : {}) });
  const result = streamText({
    model: provider.chat(call.model, { usage: { include: true } }),
    system: call.system,
    messages: call.messages,
    maxOutputTokens: call.maxOutputTokens,
    maxRetries: 0,
    abortSignal: call.signal,
    ...(call.tools ? {
      tools: Object.fromEntries(Object.entries(call.tools).map(([name, entry]) => [name, tool({
        description: entry.description,
        inputSchema: entry.inputSchema,
        execute: (input: unknown) => entry.execute(input),
      })])),
      stopWhen: stepCountIs(3),
    } : {}),
  });
  const usage = (async (): Promise<ChatModelUsage | null> => {
    try {
      const [total, metadata, response] = await Promise.all([result.totalUsage, result.providerMetadata, result.response]);
      const cached = total.inputTokenDetails?.cacheReadTokens ?? 0;
      const reported = (metadata?.openrouter as { usage?: { cost?: unknown } } | undefined)?.usage?.cost;
      return {
        providerRequestId: response?.id ?? null,
        inputTokens: Math.max(0, (total.inputTokens ?? 0) - cached),
        cachedInputTokens: cached,
        outputTokens: total.outputTokens ?? 0,
        reportedCostUsd: typeof reported === "number" ? reported : null,
      };
    } catch {
      return null;
    }
  })();
  return { textStream: result.textStream, usage };
};

type MessageRow = typeof designerMessages.$inferSelect;
type ConversationRow = typeof designerConversations.$inferSelect;

export const chatReplyFeeKey = (messageId: string) => `fee:chat:${messageId}`;

/** The key a turn runs on. */
type TurnKey =
  | { kind: "platform"; credential: string; fetch: typeof fetch; model: string }
  | { kind: "own"; credential: string; model: string; key: WorkspaceModelKey };

export class ChatTurnError extends HttpError {
  constructor(status: number, public readonly code: string, message: string) {
    super(status, message, { code });
  }
}

/** In-flight replies of this process, so Stop can end them. */
const inFlight = new Map<string, AbortController>();

function toSummary(row: ConversationRow): DesignerConversationSummary {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.createdAt.toISOString(),
    lastMessageAt: row.lastMessageAt?.toISOString() ?? null,
  };
}

function shownStatus(row: MessageRow, now: Date): DesignerMessageStatus {
  if (row.status === "streaming" && !inFlight.has(row.id) && now.getTime() - row.createdAt.getTime() > DESIGNER_STREAM_STALE_MS) return "failed";
  return row.status as DesignerMessageStatus;
}

export function designerChatService(db: Db, deps: {
  streamModel?: ChatModelCaller;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  /** The workspace's apps, as the consumer app lists them. */
  workspaceApps?: (companyId: string) => Promise<ConsumerAppView[]>;
} = {}) {
  let consumerApps: ReturnType<typeof consumerAppsService> | null = null;
  const workspaceApps = deps.workspaceApps ?? (async (companyId: string) => {
    consumerApps ??= consumerAppsService(db, toolAccessService(db), {
      cloudConnectorProfiles: paperclipCloudConnectorCapabilitiesFromEnv,
      cloudHosted: paperclipGoogleSignInAvailable,
    });
    return (await consumerApps.list(companyId, false)).apps;
  });
  const streamModel = deps.streamModel ?? streamOpenRouterChat;
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());

  async function settings(): Promise<{ chat: ChatSettings; credits: CreditsSettings; automations: AutomationsSettings }> {
    const general = await instanceSettingsService(db).getGeneral();
    return {
      chat: resolveChatSettings(general.chat),
      credits: await loadCreditsSettings(db),
      automations: resolveAutomationsSettings(general.automations),
    };
  }

  /** `currentDraftId`: the conversation's newest draft; other drafts show as replaced. */
  async function messageViews(rows: MessageRow[], currentDraftId?: string | null): Promise<DesignerMessageView[]> {
    if (rows.length === 0) return [];
    const replies = rows.filter((row) => row.role === "assistant" && row.kind === "text");
    const costIds = replies.map((row) => row.costEventId).filter((id): id is string => Boolean(id));
    const feeKeys = replies.map((row) => chatReplyFeeKey(row.id));
    const charges = replies.length === 0 ? [] : await db.select({
      costEventId: creditLedgerEntries.costEventId,
      idempotencyKey: creditLedgerEntries.idempotencyKey,
      kind: creditLedgerEntries.kind,
      amountMicro: creditLedgerEntries.amountMicro,
    }).from(creditLedgerEntries).where(and(
      eq(creditLedgerEntries.companyId, rows[0]!.companyId),
      or(
        costIds.length ? and(eq(creditLedgerEntries.kind, "usage"), inArray(creditLedgerEntries.costEventId, costIds)) : sql`false`,
        inArray(creditLedgerEntries.idempotencyKey, feeKeys),
      ),
    ));
    const at = now();
    return rows.map((row) => {
      let spent: bigint | null = null;
      if (row.role === "assistant") {
        for (const charge of charges) {
          if ((row.costEventId && charge.kind === "usage" && charge.costEventId === row.costEventId) || charge.idempotencyKey === chatReplyFeeKey(row.id)) {
            spent = (spent ?? 0n) - charge.amountMicro;
          }
        }
      }
      const draft = row.kind === "draft" && row.payload
        ? { ...(row.payload as unknown as AutomationDraft), state: (currentDraftId === undefined || currentDraftId === row.id ? "current" : "replaced") as "current" | "replaced" }
        : null;
      return {
        id: row.id,
        role: row.role as DesignerMessageView["role"],
        kind: row.kind as DesignerMessageKind,
        content: row.content,
        status: shownStatus(row, at),
        errorCode: shownStatus(row, at) === "failed" && row.status === "streaming" ? "interrupted" : row.errorCode,
        credits: spent === null ? null : formatMicroCredits(spent),
        createdAt: row.createdAt.toISOString(),
        completedAt: row.completedAt?.toISOString() ?? null,
        draft,
        runResult: row.kind === "run_result" && row.payload ? runResultView(row.payload) : null,
      };
    });
  }

  async function ownConversation(companyId: string, userId: string, conversationId: string): Promise<ConversationRow> {
    const [row] = await db.select().from(designerConversations).where(and(
      eq(designerConversations.id, conversationId),
      eq(designerConversations.companyId, companyId),
      eq(designerConversations.userId, userId),
      isNull(designerConversations.deletedAt),
    ));
    if (!row) throw notFound("Conversation not found");
    return row;
  }

  /** Which key and model a turn would use, or why there is none. */
  async function chooseKey(companyId: string, chat: ChatSettings, credits: CreditsSettings): Promise<TurnKey | { unavailable: DesignerChatUnavailableReason }> {
    if (chat.enabled === false || (chat.enabled === null && !credits.enabled)) return { unavailable: "disabled" };
    const configured = chat.model ? openRouterModelId(chat.model) ?? chat.model : null;
    const ownKey = await findWorkspaceModelKey(db, companyId);
    if (ownKey) {
      const model = configured ?? await platformFastResponseModel(db, companyId, env) ?? null;
      if (!model) return { unavailable: "no_model" };
      const [row] = await db.select({ connection: toolConnections, grant: connectionGrants })
        .from(toolConnections)
        .innerJoin(connectionGrants, eq(connectionGrants.connectionId, toolConnections.id))
        .where(and(eq(toolConnections.id, ownKey.connectionId), eq(connectionGrants.id, ownKey.grantId)));
      if (!row) return { unavailable: "no_model_key" };
      const credential = await aiConnectionService(db).credential(row as never);
      return { kind: "own", credential, model, key: ownKey };
    }
    const access = platformOpenRouterAccess(env);
    if (!access) return { unavailable: "no_model_key" };
    const model = configured ?? await platformFastResponseModel(db, companyId, env);
    if (!model) return { unavailable: "no_model" };
    return { kind: "platform", credential: access.credential, fetch: access.fetch, model };
  }

  async function history(conversationId: string, limit: number, excludeId: string): Promise<ModelMessage[]> {
    const rows = await db.select({ id: designerMessages.id, role: designerMessages.role, content: designerMessages.content, status: designerMessages.status })
      .from(designerMessages)
      .where(eq(designerMessages.conversationId, conversationId))
      .orderBy(desc(designerMessages.createdAt))
      .limit(limit + 1);
    const kept: ModelMessage[] = [];
    let characters = 0;
    for (const row of rows) {
      if (row.id === excludeId || !row.content.trim()) continue;
      if (row.role === "assistant" && row.status === "streaming") continue;
      if (characters + row.content.length > MAX_HISTORY_CHARACTERS && kept.length > 0) break;
      characters += row.content.length;
      kept.push(row.role === "user" ? { role: "user", content: row.content } : { role: "assistant", content: row.content });
      if (kept.length >= limit) break;
    }
    return kept.reverse();
  }

  return {
    async status(companyId: string): Promise<DesignerChatStatus> {
      const { chat, credits } = await settings();
      const choice = await chooseKey(companyId, chat, credits).catch(() => ({ unavailable: "no_model_key" as const }));
      const unavailable = "unavailable" in choice ? choice.unavailable : null;
      return {
        available: !unavailable,
        reason: unavailable,
        ownKey: !unavailable && "kind" in choice && choice.kind === "own",
        ownKeyReplyCredits: credits.ownKeyFee.chatReplyCredits,
      };
    },

    async list(companyId: string, userId: string): Promise<DesignerConversationSummary[]> {
      const rows = await db.select().from(designerConversations).where(and(
        eq(designerConversations.companyId, companyId),
        eq(designerConversations.userId, userId),
        isNull(designerConversations.deletedAt),
      )).orderBy(sql`coalesce(${designerConversations.lastMessageAt}, ${designerConversations.createdAt}) desc`).limit(200);
      return rows.map(toSummary);
    },

    async create(companyId: string, userId: string, title?: string): Promise<DesignerConversationSummary> {
      const [row] = await db.insert(designerConversations).values({ companyId, userId, title: title ?? "New chat" }).returning();
      return toSummary(row!);
    },

    async get(companyId: string, userId: string, conversationId: string): Promise<DesignerConversationView> {
      const conversation = await ownConversation(companyId, userId, conversationId);
      const rows = await db.select().from(designerMessages)
        .where(eq(designerMessages.conversationId, conversation.id))
        .orderBy(asc(designerMessages.createdAt), asc(designerMessages.id));
      const currentDraftId = [...rows].reverse().find((row) => row.kind === "draft")?.id ?? null;
      return { ...toSummary(conversation), messages: await messageViews(rows, currentDraftId) };
    },

    async rename(companyId: string, userId: string, conversationId: string, title: string): Promise<DesignerConversationSummary> {
      await ownConversation(companyId, userId, conversationId);
      const [row] = await db.update(designerConversations).set({ title, updatedAt: now() })
        .where(eq(designerConversations.id, conversationId)).returning();
      return toSummary(row!);
    },

    async remove(companyId: string, userId: string, conversationId: string): Promise<void> {
      await ownConversation(companyId, userId, conversationId);
      await db.update(designerConversations).set({ deletedAt: now(), updatedAt: now() }).where(eq(designerConversations.id, conversationId));
      for (const row of await db.select({ id: designerMessages.id }).from(designerMessages)
        .where(and(eq(designerMessages.conversationId, conversationId), eq(designerMessages.status, "streaming")))) {
        inFlight.get(row.id)?.abort();
      }
    },

    /** Ends a reply that is still streaming in this process. */
    async stop(companyId: string, userId: string, conversationId: string, messageId: string): Promise<boolean> {
      await ownConversation(companyId, userId, conversationId);
      const controller = inFlight.get(messageId);
      if (!controller) return false;
      controller.abort();
      return true;
    },

    /**
     * Checks, stores the person's message and an empty reply, and returns a
     * function that streams the reply. Throws `ChatTurnError` before anything
     * is stored when the turn may not run.
     */
    async startTurn(companyId: string, userId: string, conversationId: string, input: { content: string; clientRequestId: string; timezone?: string }) {
      const conversation = await ownConversation(companyId, userId, conversationId);
      const { chat, credits, automations } = await settings();
      const draftsOn = automations.enabled ?? true;
      const apps = draftsOn ? await workspaceApps(companyId) : [];
      const system = draftsOn
        ? `${DESIGNER_SYSTEM_PROMPT}\n\n${DESIGNER_AUTOMATION_PROMPT}\n\n${designerAppsPrompt(apps)}`
        : DESIGNER_SYSTEM_PROMPT;
      const choice = await chooseKey(companyId, chat, credits);
      if ("unavailable" in choice) {
        throw new ChatTurnError(503, `chat_${choice.unavailable}`, "Chat isn't set up on this server.");
      }
      const priorHistory = await history(conversation.id, chat.historyMessages, "");
      const inputCharacters = priorHistory.reduce((sum, message) => sum + String(message.content).length, input.content.length + system.length);

      // Admission: the most this reply can cost must fit, as for any work on our key.
      if (credits.enabled) {
        if (choice.kind === "platform") {
          const worst = pricePlatformCall({
            model: choice.model, providerRequestId: null,
            inputTokens: Math.ceil(inputCharacters / 3), cachedInputTokens: 0,
            outputTokens: chat.maxReplyTokens, reportedCostUsd: null,
          });
          const block = await creditsAdmissionBlock(db, companyId, { reservationCents: worst.costCents, settings: credits });
          if (block) throw new ChatTurnError(402, CREDITS_EXHAUSTED, CREDITS_EXHAUSTED_MESSAGE);
        } else if (await creditBalanceMicro(db, companyId) < creditsToMicro(credits.ownKeyFee.chatReplyCredits)) {
          throw new ChatTurnError(402, CREDITS_EXHAUSTED, CREDITS_EXHAUSTED_MESSAGE);
        }
      }

      const stored = await db.transaction(async (tx) => {
        // One reply at a time per conversation; the lock orders two sends.
        await tx.select({ id: designerConversations.id }).from(designerConversations)
          .where(eq(designerConversations.id, conversation.id)).for("update");
        const [duplicate] = await tx.select({ id: designerMessages.id }).from(designerMessages).where(and(
          eq(designerMessages.conversationId, conversation.id),
          eq(designerMessages.clientRequestId, input.clientRequestId),
        ));
        if (duplicate) throw new ChatTurnError(409, "message_already_sent", "This message was already sent.");
        const streaming = await tx.select({ id: designerMessages.id, createdAt: designerMessages.createdAt }).from(designerMessages).where(and(
          eq(designerMessages.conversationId, conversation.id),
          eq(designerMessages.status, "streaming"),
        ));
        if (streaming.some((row) => inFlight.has(row.id) || now().getTime() - row.createdAt.getTime() <= DESIGNER_STREAM_STALE_MS)) {
          throw new ChatTurnError(409, "reply_in_progress", "Wait for the current reply to finish, or stop it.");
        }
        const sentAt = now();
        const [userMessage] = await tx.insert(designerMessages).values({
          companyId, conversationId: conversation.id, role: "user", content: input.content, status: "complete",
          clientRequestId: input.clientRequestId, createdAt: sentAt, completedAt: sentAt,
        }).returning();
        const [reply] = await tx.insert(designerMessages).values({
          companyId, conversationId: conversation.id, role: "assistant", content: "", status: "streaming",
          model: choice.model, createdAt: new Date(sentAt.getTime() + 1),
        }).returning();
        const firstMessage = conversation.lastMessageAt === null && conversation.title === "New chat";
        await tx.update(designerConversations).set({
          lastMessageAt: sentAt, updatedAt: sentAt,
          ...(firstMessage ? { title: designerChatTitle(input.content) } : {}),
        }).where(eq(designerConversations.id, conversation.id));
        return { userMessage: userMessage!, reply: reply! };
      });

      const controller = new AbortController();
      inFlight.set(stored.reply.id, controller);
      const [userView, replyView] = await messageViews([stored.userMessage, stored.reply]);

      /** Checks and stores a proposed draft; returns what the model is told. */
      let draftTries = 0;
      let draftStored = false;
      const proposeDraft = async (raw: unknown, onDraft: (message: DesignerMessageView) => void): Promise<string> => {
        if (draftStored) return "A draft is already shown in this reply. Do not propose another; finish your reply.";
        draftTries += 1;
        if (draftTries > MAX_DRAFT_TRIES) return "The draft was not saved. Stop proposing drafts in this reply and tell the person what is still unclear.";
        const parsed = automationDraftInputSchema.safeParse(raw);
        if (!parsed.success) {
          return `The draft was not saved: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "draft"}: ${issue.message}`).join("; ")}. Fix it and call propose_automation again.`;
        }
        const at = now();
        const check = checkAutomationDraft(parsed.data, { timezone: input.timezone ?? "UTC", minIntervalMinutes: automations.minIntervalMinutes, now: at });
        if (!check.ok) return `The draft was not saved: ${check.errors.join(" ")} Fix it and call propose_automation again.`;
        const unusable = unusableDraftApps(check.draft.steps.flatMap((step) => step.apps), apps);
        if (unusable) {
          return `The draft was not saved: ${unusable} Use only apps from the lists in your instructions. Drop the app and call propose_automation again if the work still makes sense without it; otherwise tell the person plainly.`;
        }
        // The model the Automations agent runs on: the setting, else the first allowed platform model.
        const runnerModel = [automations.model, ...credits.platformModels].map((model) => openRouterModelId(model)).find(Boolean) ?? null;
        const estimate = estimateAutomationRun(check.draft.steps, { model: runnerModel, ownKey: choice.kind === "own", credits, runsPerMonth: check.runsPerMonth });
        const payload: AutomationDraft = { ...check.draft, estimate };
        const [row] = await db.insert(designerMessages).values({
          companyId, conversationId: conversation.id, role: "assistant", kind: "draft", status: "complete",
          content: draftHistoryText(check.draft), payload: payload as unknown as Record<string, unknown>,
          createdAt: at, completedAt: at,
        }).returning();
        await db.update(designerConversations).set({ lastMessageAt: at, updatedAt: at }).where(eq(designerConversations.id, conversation.id));
        draftStored = true;
        const [view] = await messageViews([row!]);
        onDraft(view!);
        const notConnected = [...new Set(check.draft.steps.flatMap((step) => step.apps).filter((draftApp) => {
          const app = apps.find((entry) => entry.slug === draftApp.slug);
          return !app?.connection || app.connection.needsAttention;
        }).map((app) => app.name))];
        return [
          "The draft is now shown to the person as a card with Try once and Approve buttons.",
          "In one or two sentences, say what it will do and that they can try it once before approving. Do not repeat the steps.",
          ...(notConnected.length
            ? [`It needs ${notConnected.join(", ")}, which this workspace hasn't connected yet. Say briefly that the card has a Connect button for it (a team member who can't connect apps asks a team owner or admin).`]
            : []),
        ].join(" ");
      };

      const run = async (
        onDelta: (text: string) => void,
        onDraft: (message: DesignerMessageView) => void = () => {},
      ): Promise<{ reply: DesignerMessageView; error: { code: string; message: string } | null }> => {
        let text = "";
        let status: DesignerMessageStatus = "complete";
        let errorCode: string | null = null;
        let errorMessage: string | null = null;
        let usage: ChatModelUsage | null = null;
        try {
          const messages: ModelMessage[] = [...priorHistory, { role: "user", content: input.content }];
          const stream = streamModel({
            credential: choice.credential,
            model: choice.model,
            ...(choice.kind === "platform" ? { fetch: choice.fetch } : {}),
            system,
            messages,
            maxOutputTokens: chat.maxReplyTokens,
            signal: controller.signal,
            ...(draftsOn ? {
              tools: {
                propose_automation: {
                  description: "Show the person an automation draft they can try once and approve. Call it only when you know what to do, when, and which apps it needs.",
                  inputSchema: automationDraftInputSchema,
                  execute: (raw: unknown) => proposeDraft(raw, onDraft),
                },
              },
            } : {}),
          });
          try {
            for await (const chunk of stream.textStream) {
              if (!chunk) continue;
              text += chunk;
              onDelta(chunk);
            }
          } catch (error) {
            if (controller.signal.aborted) status = "stopped";
            else {
              status = "failed";
              errorCode = "model_error";
              errorMessage = "The Designer couldn't answer just now. Try again.";
            }
            void error;
          }
          if (status === "complete" && controller.signal.aborted) status = "stopped";
          if (status === "complete" && !text.trim() && !draftStored) {
            status = "failed";
            errorCode = "empty_reply";
            errorMessage = "The Designer sent an empty reply. Try again.";
          }
          usage = await stream.usage.catch(() => null);
        } finally {
          inFlight.delete(stored.reply.id);
        }

        const finishedAt = now();
        const finished = await withOperationAccountingTransaction(db, companyId, async (tx, publications) => {
          let costEventId: string | null = null;
          // Usage that was reported is charged whatever the outcome: the provider billed it.
          if (choice.kind === "platform" && usage) {
            const priced = pricePlatformCall({ model: choice.model, ...usage }, finishedAt);
            const event = await createCostEventInTransaction(tx, companyId, {
              usageKind: "chat",
              agentId: null,
              responsibleUserId: userId,
              heartbeatRunId: null,
              idempotencyKey: `chat-reply:${stored.reply.id}`,
              provider: "openrouter",
              biller: "openrouter",
              billingType: "metered_api",
              model: choice.model,
              costStatus: priced.costStatus,
              inputTokens: usage.inputTokens,
              cachedInputTokens: usage.cachedInputTokens,
              outputTokens: usage.outputTokens,
              costCents: priced.costCents,
              providerRequestId: usage.providerRequestId,
              pricingProvenance: priced.pricingProvenance as never,
              occurredAt: finishedAt,
            }, publications, { actorType: "user", actorId: userId }, { paidBy: "platform" });
            costEventId = event.id;
          }
          if (choice.kind === "own" && credits.enabled && credits.ownKeyFee.chatReplyCredits > 0 && (status !== "failed" || text.trim())) {
            await writeCreditEntry(tx, {
              companyId,
              kind: "fee",
              amountMicro: -creditsToMicro(credits.ownKeyFee.chatReplyCredits),
              idempotencyKey: chatReplyFeeKey(stored.reply.id),
            });
          }
          const [row] = await tx.update(designerMessages).set({
            content: text, status, errorCode, costEventId, completedAt: finishedAt,
          }).where(eq(designerMessages.id, stored.reply.id)).returning();
          await tx.update(designerConversations).set({ lastMessageAt: finishedAt, updatedAt: finishedAt })
            .where(eq(designerConversations.id, conversation.id));
          return row!;
        });
        const [view] = await messageViews([finished]);
        return { reply: view!, error: errorCode ? { code: errorCode, message: errorMessage ?? "The reply failed." } : null };
      };

      return { userMessage: userView!, reply: replyView!, run };
    },
  };
}

export type DesignerChatService = ReturnType<typeof designerChatService>;
