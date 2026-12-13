import { useId, useState, type ReactNode } from "react";
import { describeError, errorCodes } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

/** The server's minimum reason length (`adminSuspendSchema`). */
export const MIN_ADMIN_REASON_LENGTH = 3;

export interface AdminReasonDialogProps {
  title: string;
  /** What the action does, in plain words. */
  description: ReactNode;
  confirmLabel: string;
  pendingLabel: string;
  /** Destructive actions (suspend) get the destructive primary button. */
  destructive?: boolean;
  reasonPlaceholder?: string;
  isPending: boolean;
  error: unknown;
  /** Copy for refusal codes the server may send without readable text. */
  codeMessages?: Record<string, string>;
  onSubmit: (reason: string) => void;
  onClose: () => void;
}

/**
 * The message for a failed admin action: the server's own refusal text when it
 * sent one, else copy for a known refusal code, else the generic description.
 */
export function adminActionErrorMessage(error: unknown, codeMessages: Record<string, string> = {}): string {
  const body = describeError(error).body;
  const status = (error as { status?: unknown } | null)?.status;
  const generic = describeError({ status: typeof status === "number" ? status : 0 }).body;
  if (body !== generic) return body;
  return errorCodes(error).map((code) => codeMessages[code]).find(Boolean) ?? body;
}

/**
 * Confirms an audited admin action that needs a reason: suspend, unsuspend,
 * resume. The reason is required and goes to the audit log. A refusal from the
 * server (409) shows inline, and the dialog stays open.
 */
export function AdminReasonDialog({
  title,
  description,
  confirmLabel,
  pendingLabel,
  destructive = false,
  reasonPlaceholder = "Why you're doing this",
  isPending,
  error,
  codeMessages,
  onSubmit,
  onClose,
}: AdminReasonDialogProps) {
  const idPrefix = useId();
  const [reason, setReason] = useState("");
  const canSubmit = reason.trim().length >= MIN_ADMIN_REASON_LENGTH && !isPending;
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !isPending) onClose(); }}>
      <DialogContent>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSubmit) onSubmit(reason.trim());
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${idPrefix}-reason`}>Reason</Label>
            <Textarea
              id={`${idPrefix}-reason`}
              value={reason}
              maxLength={500}
              rows={3}
              required
              onChange={(event) => setReason(event.target.value)}
              placeholder={reasonPlaceholder}
            />
            <p className="text-xs text-muted-foreground">Required. It goes to the audit log.</p>
          </div>
          {error ? <p role="alert" className="text-sm text-destructive">{adminActionErrorMessage(error, codeMessages)}</p> : null}
          <DialogFooter className="sm:items-center sm:justify-between">
            <Button type="button" variant="ghost" onClick={onClose} disabled={isPending}>Cancel</Button>
            <Button type="submit" variant={destructive ? "destructive" : "default"} disabled={!canSubmit}>
              {isPending ? pendingLabel : confirmLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
