import { Skeleton } from "@paperclipai/ui-kit/skeleton";

export function PageSkeleton({ variant = "detail" }: { variant?: "detail" | "list" }) {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Loading">
      <Skeleton className="h-9 w-2/3 rounded-lg" />
      {variant === "detail" ? <Skeleton className="h-40 rounded-2xl" /> : null}
      <Skeleton className="h-24 rounded-2xl" />
      <Skeleton className="h-24 rounded-2xl" />
    </div>
  );
}
