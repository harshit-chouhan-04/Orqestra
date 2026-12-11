import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowUp, MessageSquare, MoreHorizontal, Pencil, Plus, RotateCw, Square, Trash2 } from "lucide-react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import {
  DESIGNER_MESSAGE_MAX,
  DESIGNER_TITLE_MAX,
  type DesignerConversationSummary,
  type DesignerMessageView,
  type DesignerStreamEvent,
} from "@paperclipai/shared";
import { Button } from "@paperclipai/ui-kit/button";
import { Input } from "@paperclipai/ui-kit/input";
import { Label } from "@paperclipai/ui-kit/label";
import { Textarea } from "@paperclipai/ui-kit/textarea";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@paperclipai/ui-kit/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@paperclipai/ui-kit/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@paperclipai/ui-kit/dropdown-menu";
import { ApiError } from "../api/client";
import { chatApi } from "../api/chat";
import { automationsApi } from "../api/automations";
import { DraftCard, RunResultItem } from "../components/Automation";
import { OutOfCreditsNotice } from "../components/CreditBalance";
import { EmptyState } from "../components/EmptyState";
import { OrqestraFrame } from "../components/OrqestraFrame";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { useWorkspace } from "../context/WorkspaceContext";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";

/** Why a reply ended early, said to the person reading it. */
export function replyErrorText(code: string | null): string {
  if (code === "empty_reply") return "The Designer didn't answer this time.";
  if (code === "interrupted") return "This reply was cut off.";
  return "The Designer couldn't finish this reply.";
}

/** A refused send, said plainly. Out of credits has its own notice. */
export function sendErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "reply_in_progress") return "The Designer is still answering. Wait for it, then send again.";
    if (error.code === "message_already_sent") return "That message was already sent.";
    if (error.code?.startsWith("chat_")) return "Chat isn't set up on this Orqestra yet. Ask your administrator.";
    if (error.status === 0) return error.message;
  }
  return "Your message wasn't sent. Try again.";
}

function creditsText(credits: string | null): string | null {
  if (credits === null) return null;
  return `${credits} ${credits === "1" ? "credit" : "credits"}`;
}

const isRunning = (status: string | undefined) => status === "issue_created" || status === "received";

const newRequestId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`);

interface PendingTurn {
  content: string;
  user: DesignerMessageView | null;
  reply: DesignerMessageView | null;
  text: string;
  /** Drafts the Designer proposed in this reply, as they arrive. */
  drafts: DesignerMessageView[];
}

/** Your conversations with the Designer: a list beside the open one. */
export function OrqestraChat() {
  const { conversationId } = useParams<{ conversationId?: string }>();
  const { companyId } = useWorkspace();
  const status = useQuery({ queryKey: queryKeys.chat.status(companyId), queryFn: () => chatApi.status(companyId) });
  const list = useQuery({ queryKey: queryKeys.chat.list(companyId), queryFn: () => chatApi.list(companyId) });
  const statusView = useQueryView(status);

  let body;
  if (statusView.kind === "loading" || statusView.kind === "reconnecting") body = <PageSkeleton variant="detail" />;
  else if (statusView.kind === "error") body = <QueryErrorState error={statusView.error} size="page" action="open chat" onRetry={statusView.retry} retrying={statusView.isFetching} />;
  else if (!status.data!.available && !(list.data?.length)) {
    body = <EmptyState icon={MessageSquare} message="Chat isn't set up on this Orqestra yet. Ask your administrator to turn it on." />;
  } else {
    body = (
      <div className="grid gap-6 md:grid-cols-[16rem_minmax(0,1fr)]">
        <ConversationList conversations={list} activeId={conversationId ?? null} className={cn(conversationId && "hidden md:block")} />
        <div className={cn(!conversationId && "hidden md:block")}>
          {conversationId
            ? <ChatThread key={conversationId} conversationId={conversationId} available={status.data!.available} />
            : <NewChat available={status.data!.available} ownKeyReplyCredits={status.data!.ownKey ? status.data!.ownKeyReplyCredits : null} />}
        </div>
      </div>
    );
  }
  return <OrqestraFrame title="Chat">{body}</OrqestraFrame>;
}

function ConversationList({ conversations, activeId, className }: {
  conversations: ReturnType<typeof useQuery<DesignerConversationSummary[]>>;
  activeId: string | null;
  className?: string;
}) {
  const view = useQueryView(conversations);
  return (
    <aside aria-label="Your chats" className={cn("space-y-3", className)}>
      <Button asChild variant="outline" className="min-h-11 w-full justify-start">
        <Link to="/chat"><Plus aria-hidden="true" />New chat</Link>
      </Button>
      {view.kind === "error" ? (
        <QueryErrorState error={view.error} action="load your chats" onRetry={view.retry} retrying={view.isFetching} />
      ) : view.kind !== "ready" ? (
        <p className="px-2 text-sm text-orq-ink-muted">Loading your chats…</p>
      ) : view.data!.length === 0 ? (
        <p className="px-2 text-sm text-orq-ink-muted">Your chats will show here.</p>
      ) : (
        <ul className="space-y-0.5">
          {view.data!.map((conversation) => (
            <li key={conversation.id}>
              <Link
                to={`/chat/${conversation.id}`}
                aria-current={conversation.id === activeId ? "page" : undefined}
                className={cn(
                  "orq-focus flex min-h-11 items-center rounded-lg px-3 text-sm transition-colors",
                  conversation.id === activeId ? "bg-orq-accent-soft font-medium text-orq-ink" : "text-orq-ink-muted hover:bg-orq-raised hover:text-orq-ink",
                )}
              >
                <span className="truncate">{conversation.title}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

/** The empty start of a chat: the first message creates the conversation. */
function NewChat({ available, ownKeyReplyCredits }: { available: boolean; ownKeyReplyCredits: number | null }) {
  const { companyId } = useWorkspace();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const create = useMutation({
    mutationFn: (_content: string) => chatApi.create(companyId),
    onSuccess: (conversation, content) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.chat.list(companyId) });
      navigate(`/chat/${conversation.id}`, { state: { firstMessage: content } });
    },
  });
  return (
    <section className="flex min-h-[28rem] flex-col justify-between gap-6">
      <div className="space-y-2 pt-6">
        <h1 className="orq-display text-3xl font-semibold text-orq-ink">Chat with the Designer</h1>
        <p className="orq-reading max-w-prose text-base text-orq-ink-muted">
          Think a task through before you start it. The Designer can help you shape a request, or set up work that repeats as an automation you approve.
          {ownKeyReplyCredits !== null ? ` Each reply uses your OpenRouter key and costs ${creditsText(String(ownKeyReplyCredits))}.` : " Each reply costs credits for what it uses."}
        </p>
      </div>
      <Composer
        disabled={!available || create.isPending}
        busy={create.isPending}
        error={create.isError ? sendErrorText(create.error) : null}
        onSend={(content) => create.mutate(content)}
      />
    </section>
  );
}

function ChatThread({ conversationId, available }: { conversationId: string; available: boolean }) {
  const { companyId } = useWorkspace();
  const queryClient = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const detailKey = queryKeys.chat.detail(companyId, conversationId);
  const [pending, setPending] = useState<PendingTurn | null>(null);
  const [sendError, setSendError] = useState<unknown>(null);
  const [draft, setDraft] = useState("");
  /** A run from this chat just ended and its result message isn't here yet. */
  const awaitingResult = useRef(false);
  const detail = useQuery({
    queryKey: detailKey,
    queryFn: () => chatApi.get(companyId, conversationId),
    // A reply still writing elsewhere (another tab, a reload) is followed until it ends.
    refetchInterval: (query) => (!pending && (query.state.data?.messages.some((m) => m.status === "streaming") || awaitingResult.current) ? 2_000 : false),
  });
  const view = useQueryView(detail);
  const bottomRef = useRef<HTMLDivElement>(null);
  const firstSent = useRef(false);

  async function send(content: string) {
    setSendError(null);
    setPending({ content, user: null, reply: null, text: "", drafts: [] });
    const onEvent = (event: DesignerStreamEvent) => {
      setPending((turn) => {
        if (!turn) return turn;
        if (event.type === "message") return { ...turn, user: event.message };
        if (event.type === "start") return { ...turn, reply: event.message };
        if (event.type === "delta") return { ...turn, text: turn.text + event.text };
        if (event.type === "draft") return { ...turn, drafts: [...turn.drafts, event.message] };
        const final = event.type === "done" ? event.message : event.reply;
        return final ? { ...turn, reply: final, text: final.content } : turn;
      });
    };
    try {
      await chatApi.send(companyId, conversationId, { content, clientRequestId: newRequestId() }, onEvent);
    } catch (error) {
      setSendError(error);
      setDraft((current) => current || content);
    }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: detailKey }),
      queryClient.invalidateQueries({ queryKey: queryKeys.chat.list(companyId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.credits.summary(companyId) }),
    ]);
    setPending(null);
  }

  const stop = useMutation({
    mutationFn: (messageId: string) => chatApi.stop(companyId, conversationId, messageId),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: detailKey }),
  });

  // The first message typed on the new-chat screen is sent once this conversation opens.
  useEffect(() => {
    const first = (location.state as { firstMessage?: string } | null)?.firstMessage;
    if (!first || firstSent.current) return;
    firstSent.current = true;
    navigate(location.pathname, { replace: true, state: null });
    void send(first);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const messages = detail.data?.messages ?? [];
  const pendingIds = new Set([pending?.user?.id, pending?.reply?.id, ...(pending?.drafts.map((d) => d.id) ?? [])]);
  // A new draft replaces every older one in the conversation.
  const older = pending?.drafts.length
    ? messages.map((m) => (m.draft && m.draft.state === "current" ? { ...m, draft: { ...m.draft, state: "replaced" as const } } : m))
    : messages;
  const shown: DesignerMessageView[] = pending
    ? [
      ...older.filter((m) => !pendingIds.has(m.id)),
      pending.user ?? { id: "pending-user", role: "user", kind: "text", content: pending.content, status: "complete", errorCode: null, credits: null, createdAt: "", completedAt: null, draft: null, runResult: null },
      ...(pending.reply ? [{ ...pending.reply, content: pending.text }] : []),
      ...pending.drafts,
    ]
    : messages;
  const hasAutomationMessages = shown.some((m) => m.kind !== "text");
  const automations = useQuery({
    queryKey: queryKeys.automations.list(companyId),
    queryFn: () => automationsApi.list(companyId),
    enabled: hasAutomationMessages,
    // A run from this chat is in progress: check again until it ends.
    refetchInterval: (query) => (query.state.data?.some((a) => a.conversationId === conversationId && isRunning(a.lastRun?.status)) ? 5_000 : false),
  });
  // When a run from this chat ends, its result message is new: fetch the messages again.
  const runsKey = (automations.data ?? []).filter((a) => a.conversationId === conversationId)
    .map((a) => `${a.lastRun?.id ?? ""}:${a.lastRun?.status ?? ""}`).join("|");
  const reported = new Set(messages.map((m) => m.runResult?.routineRunId).filter(Boolean));
  awaitingResult.current = (automations.data ?? []).some((a) => a.conversationId === conversationId && a.lastRun?.completedAt
    && !reported.has(a.lastRun.id) && Date.now() - new Date(a.lastRun.completedAt).getTime() < 120_000);
  const seenRuns = useRef<string | null>(null);
  useEffect(() => {
    if (seenRuns.current !== null && seenRuns.current !== runsKey) void queryClient.invalidateQueries({ queryKey: detailKey });
    seenRuns.current = runsKey;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runsKey]);
  const automationFor = (pick: (a: NonNullable<typeof automations.data>[number]) => boolean) => automations.data?.find(pick) ?? null;
  const streaming = shown.find((m) => m.role === "assistant" && m.status === "streaming") ?? null;
  const lastText = [...shown].reverse().find((m) => m.kind === "text");
  const waiting = pending !== null && !pending.reply;
  const last = lastText;
  const retryContent = last && last.role === "assistant" && last.status === "failed"
    ? [...shown].reverse().find((m) => m.role === "user")?.content ?? null
    : null;

  useEffect(() => {
    bottomRef.current?.scrollIntoView?.({ block: "end" });
  }, [shown.length, pending?.text]);

  if (view.kind === "error") return <QueryErrorState error={view.error} size="page" action="open this chat" onRetry={view.retry} retrying={view.isFetching} />;
  if (view.kind !== "ready") return <PageSkeleton variant="detail" />;

  const outOfCredits = sendError instanceof ApiError && sendError.code === "credits_exhausted";
  return (
    <section className="flex min-h-[28rem] flex-col gap-6">
      <header className="flex items-center justify-between gap-3 border-b border-orq-border pb-3">
        <div className="flex min-w-0 items-center gap-2">
          <Button asChild variant="ghost" size="icon" className="size-11 md:hidden">
            <Link to="/chat" aria-label="All chats"><ArrowLeft aria-hidden="true" /></Link>
          </Button>
          <h1 className="orq-display truncate text-xl font-semibold text-orq-ink">{detail.data!.title}</h1>
        </div>
        <ConversationMenu conversation={detail.data!} />
      </header>

      <ol aria-label="Messages" aria-busy={pending !== null || undefined} className="flex-1 space-y-6">
        {shown.map((message) => {
          if (message.kind === "draft" && message.draft) {
            return <DraftCard key={message.id} message={message} conversationId={conversationId} automation={automationFor((a) => a.draftMessageId === message.id)} />;
          }
          if (message.kind === "run_result") {
            return <RunResultItem key={message.id} message={message} automation={automationFor((a) => a.id === message.runResult?.automationId)} />;
          }
          return <MessageItem key={message.id} message={message} />;
        })}
        {waiting ? <li className="text-sm text-orq-ink-muted" aria-live="polite">The Designer is thinking…</li> : null}
      </ol>
      {/* Scrolls past the sticky composer so the newest message isn't under it. */}
      <div ref={bottomRef} className="scroll-mb-40" />

      {retryContent && !pending ? (
        <div>
          <Button variant="outline" className="min-h-11" disabled={!available} onClick={() => void send(retryContent)}>
            <RotateCw aria-hidden="true" />Try again
          </Button>
        </div>
      ) : null}
      {outOfCredits ? <OutOfCreditsNotice /> : null}
      <Composer
        value={draft}
        onChange={setDraft}
        disabled={!available || pending !== null || streaming !== null}
        busy={pending !== null}
        error={sendError && !outOfCredits ? sendErrorText(sendError) : !available ? "Chat is turned off on this Orqestra right now." : null}
        onSend={(content) => void send(content)}
        onStop={streaming && !streaming.id.startsWith("pending") ? () => stop.mutate(streaming.id) : undefined}
        stopping={stop.isPending}
      />
    </section>
  );
}

function MessageItem({ message }: { message: DesignerMessageView }) {
  if (message.role === "user") {
    return (
      <li className="flex justify-end">
        <p className="orq-reading max-w-[85%] whitespace-pre-wrap rounded-2xl bg-orq-raised px-4 py-3 text-base text-orq-ink">
          <span className="sr-only">You: </span>{message.content}
        </p>
      </li>
    );
  }
  const credits = creditsText(message.credits);
  return (
    <li className="space-y-2">
      <p className="orq-reading whitespace-pre-wrap text-base text-orq-ink">
        <span className="sr-only">Designer: </span>{message.content}
        {message.status === "streaming" ? <span aria-hidden="true" className="ml-0.5 inline-block h-4 w-1.5 animate-pulse bg-orq-accent align-middle motion-reduce:animate-none" /> : null}
      </p>
      {message.status === "failed" ? <p role="status" className="text-sm text-orq-warn">{replyErrorText(message.errorCode)}</p> : null}
      {message.status === "stopped" ? <p className="text-sm text-orq-ink-muted">You stopped this reply.</p> : null}
      {credits && message.status !== "streaming" ? <p className="text-xs text-orq-ink-muted">{credits}</p> : null}
    </li>
  );
}

function Composer({ value, onChange, disabled, busy, error, onSend, onStop, stopping }: {
  value?: string;
  onChange?: (value: string) => void;
  disabled: boolean;
  busy: boolean;
  error: string | null;
  onSend: (content: string) => void;
  onStop?: () => void;
  stopping?: boolean;
}) {
  const fieldId = useId();
  const [own, setOwn] = useState("");
  const text = value ?? own;
  const setText = onChange ?? setOwn;
  const canSend = !disabled && text.trim().length > 0;
  const submit = () => {
    if (!canSend) return;
    onSend(text.trim());
    setText("");
  };
  return (
    <form
      className="sticky bottom-4 rounded-2xl border border-orq-border bg-orq-raised p-2 shadow-sm focus-within:border-orq-accent"
      onSubmit={(event) => { event.preventDefault(); submit(); }}
    >
      <label htmlFor={fieldId} className="sr-only">Message the Designer</label>
      <Textarea
        id={fieldId}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submit();
          }
        }}
        rows={2}
        maxLength={DESIGNER_MESSAGE_MAX}
        placeholder="Ask the Designer anything about a task"
        aria-describedby={`${fieldId}-hint`}
        className="min-h-16 resize-none border-0 bg-transparent text-base text-orq-ink shadow-none placeholder:text-orq-ink-muted focus-visible:ring-0 dark:bg-transparent"
      />
      <div className="flex items-center justify-between gap-3 px-2 pb-1">
        <p id={`${fieldId}-hint`} aria-live="polite" className={cn("text-sm", error ? "text-orq-warn" : "text-orq-ink-muted")}>
          {error ?? "Enter to send, Shift+Enter for a new line."}
        </p>
        {onStop ? (
          <Button type="button" variant="outline" className="min-h-11" onClick={onStop} disabled={stopping}>
            <Square aria-hidden="true" />{stopping ? "Stopping…" : "Stop"}
          </Button>
        ) : (
          <Button type="submit" variant="orq" className="min-h-11" disabled={!canSend}>
            {busy ? "Sending…" : "Send"}{busy ? null : <ArrowUp aria-hidden="true" />}
          </Button>
        )}
      </div>
    </form>
  );
}

function ConversationMenu({ conversation }: { conversation: DesignerConversationSummary }) {
  const { companyId } = useWorkspace();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const titleId = useId();
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [title, setTitle] = useState(conversation.title);
  const rename = useMutation({
    mutationFn: () => chatApi.rename(companyId, conversation.id, title.trim()),
    onSuccess: () => {
      setRenaming(false);
      void queryClient.invalidateQueries({ queryKey: queryKeys.chat.list(companyId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.chat.detail(companyId, conversation.id) });
    },
  });
  const remove = useMutation({
    mutationFn: () => chatApi.remove(companyId, conversation.id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.chat.list(companyId) });
      navigate("/chat", { replace: true });
    },
  });
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" className="size-11" aria-label="Chat options"><MoreHorizontal aria-hidden="true" /></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => { setTitle(conversation.title); rename.reset(); setRenaming(true); }}>
            <Pencil aria-hidden="true" />Rename
          </DropdownMenuItem>
          <DropdownMenuItem className="text-orq-danger" onSelect={() => { remove.reset(); setDeleting(true); }}>
            <Trash2 aria-hidden="true" />Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={renaming} onOpenChange={(open) => { if (!rename.isPending) setRenaming(open); }}>
        <DialogContent>
          <form onSubmit={(event) => { event.preventDefault(); if (title.trim()) rename.mutate(); }} className="space-y-4">
            <DialogHeader>
              <DialogTitle>Rename this chat</DialogTitle>
              <DialogDescription>Only you see your chats.</DialogDescription>
            </DialogHeader>
            <div className="space-y-2">
              <Label htmlFor={titleId}>Name</Label>
              <Input id={titleId} value={title} maxLength={DESIGNER_TITLE_MAX} onChange={(event) => setTitle(event.target.value)} autoFocus />
            </div>
            {rename.isError ? <p role="alert" className="text-sm text-orq-danger">The chat wasn't renamed. Try again.</p> : null}
            <DialogFooter>
              <Button type="button" variant="outline" className="min-h-11" onClick={() => setRenaming(false)} disabled={rename.isPending}>Cancel</Button>
              <Button type="submit" variant="orq" className="min-h-11" disabled={!title.trim() || rename.isPending}>
                {rename.isPending ? "Saving…" : "Save"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog open={deleting} onOpenChange={(open) => { if (!remove.isPending) setDeleting(open); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{conversation.title}”?</AlertDialogTitle>
            <AlertDialogDescription>The chat and its messages go away. Credits it used aren't returned.</AlertDialogDescription>
          </AlertDialogHeader>
          {remove.isError ? <p role="alert" className="text-sm text-orq-danger">The chat wasn't deleted. Try again.</p> : null}
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <Button variant="destructive" className="min-h-11" disabled={remove.isPending} onClick={() => remove.mutate()}>
              {remove.isPending ? "Deleting…" : "Delete chat"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
