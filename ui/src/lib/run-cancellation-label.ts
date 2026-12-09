import { BRAND_NAME } from "@/lib/brand";
export function runCancellationLabel(input: { grokWork?: boolean; isFailed: boolean; isPending: boolean }): string {
  if (input.grokWork) return input.isPending ? `Stopping ${BRAND_NAME} work…` : `Stop ${BRAND_NAME} work`;
  if (input.isFailed) return input.isPending ? "Stopping…" : "Stop";
  return input.isPending ? "Cancelling…" : "Cancel";
}
