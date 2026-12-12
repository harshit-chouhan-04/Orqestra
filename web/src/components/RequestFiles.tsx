import { useId, useRef } from "react";
import { Paperclip, X } from "lucide-react";
import { Button } from "@paperclipai/ui-kit/button";
import { cn } from "../lib/utils";

/** The most files one request carries; more belong in a follow-up. */
export const MAX_REQUEST_FILES = 10;

/** One file the person added, and where its upload stands once the request is sent. */
export interface RequestFile {
  key: string;
  file: File;
  status: "waiting" | "uploading" | "uploaded" | "failed";
  error: string | null;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const STATUS_TEXT: Record<RequestFile["status"], string> = {
  waiting: "",
  uploading: "Uploading…",
  uploaded: "Uploaded",
  failed: "Didn't upload",
};

/**
 * M4: files for a request. Before sending, the person adds and removes them;
 * after, each shows its upload, and a failed one can be tried again or removed.
 */
export function RequestFileList({
  files,
  onAdd,
  onRemove,
  disabled,
}: {
  files: RequestFile[];
  onAdd: (picked: File[]) => void;
  onRemove: (key: string) => void;
  disabled: boolean;
}) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const full = files.length >= MAX_REQUEST_FILES;
  return (
    <div className="space-y-2">
      {files.length ? (
        <ul className="flex flex-wrap gap-2" aria-label="Files for this request">
          {files.map((item) => (
            <li
              key={item.key}
              className={cn(
                "inline-flex min-h-11 items-center gap-2 rounded-full border bg-orq-surface py-1 pl-3 pr-1 text-sm",
                item.status === "failed" ? "border-orq-danger text-orq-danger" : "border-orq-border text-orq-ink",
              )}
            >
              <Paperclip className="size-4 shrink-0 text-orq-ink-muted" aria-hidden="true" />
              <span className="max-w-48 truncate" title={item.file.name}>{item.file.name}</span>
              <span className="text-orq-ink-muted">{formatFileSize(item.file.size)}</span>
              {STATUS_TEXT[item.status] ? <span className="text-orq-ink-muted" aria-live="polite">{STATUS_TEXT[item.status]}</span> : null}
              {item.status !== "uploaded" && item.status !== "uploading" ? (
                <button
                  type="button"
                  onClick={() => onRemove(item.key)}
                  disabled={disabled && item.status !== "failed"}
                  aria-label={`Remove file: ${item.file.name}`}
                  className="orq-focus inline-flex size-9 items-center justify-center rounded-full text-orq-ink-muted hover:text-orq-ink disabled:opacity-50"
                >
                  <X className="size-4" aria-hidden="true" />
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <input
        id={inputId}
        ref={inputRef}
        type="file"
        multiple
        className="sr-only"
        tabIndex={-1}
        aria-label="Add files"
        onChange={(event) => {
          const picked = Array.from(event.target.files ?? []);
          event.target.value = "";
          if (picked.length) onAdd(picked);
        }}
      />
      <Button type="button" variant="outline" className="min-h-11" disabled={disabled || full} onClick={() => inputRef.current?.click()}>
        <Paperclip aria-hidden="true" />
        Add files
      </Button>
      {full ? <p className="text-sm text-orq-ink-muted">A request can carry {MAX_REQUEST_FILES} files. Add more in a follow-up.</p> : null}
    </div>
  );
}
