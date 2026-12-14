import { useMemo } from "react";
import { LineChart, type ChartSeries } from "@/components/Charts";
import { formatNumber } from "@/lib/utils";
import { Panel } from "./AdminModels";

type ValueFormatter = (value: number) => string;

/** A series' highest point in words, so the line can be read without an axis: "Failed: highest 4, Dec 12, 2026". */
export function seriesSummary(series: ChartSeries, format: ValueFormatter = formatNumber): string {
  let highest: { label: string; value: number } | null = null;
  for (const { label, value } of series.points) {
    if (value != null && (highest === null || value > highest.value)) highest = { label, value };
  }
  if (!highest) return `${series.name}: nothing recorded`;
  if (highest.value === 0) return `${series.name}: ${format(0)} throughout`;
  return `${series.name}: highest ${format(highest.value)}, ${highest.label}`;
}

/** A line chart over time in a card, with its first and last time and each series' highest point as text. */
export function TrendPanel({ title, series, formatValue = formatNumber, empty }: {
  title: string;
  /** Keep this array stable (a memo): it keys the chart's work. */
  series: readonly ChartSeries[];
  formatValue?: ValueFormatter;
  /** Said instead of a chart when no point has a value. */
  empty: string;
}) {
  const summary = useMemo(() => series.map((item) => seriesSummary(item, formatValue)), [series, formatValue]);
  const hasValues = useMemo(() => series.some((item) => item.points.some((point) => point.value != null)), [series]);
  const labels = series[0]?.points ?? [];
  return (
    <Panel title={title}>
      {hasValues ? (
        <>
          <LineChart title={title} description={summary.join(". ")} series={series} formatValue={formatValue} />
          <div className="flex justify-between gap-2 font-mono text-xs text-muted-foreground" aria-hidden>
            <span>{labels[0]?.label}</span>
            <span>{labels[labels.length - 1]?.label}</span>
          </div>
          <ul className="flex flex-col gap-1 text-xs text-muted-foreground" aria-hidden>
            {summary.map((line) => <li key={line}>{line}</li>)}
          </ul>
        </>
      ) : <p className="text-sm text-muted-foreground">{empty}</p>}
    </Panel>
  );
}
