import { useId, useMemo } from "react";
import { cn } from "@/lib/utils";

/**
 * Small SVG chart primitives on the `--chart-1..5` tokens, with no chart
 * library. Each chart names itself (`<title>`/`<desc>`) and carries its data in
 * a visually hidden table, so the numbers are readable without the picture.
 * The domain-specific board charts stay in `ActivityCharts`.
 */

const SERIES_STROKE = ["stroke-chart-1", "stroke-chart-2", "stroke-chart-3", "stroke-chart-4", "stroke-chart-5"] as const;
const SERIES_FILL = ["fill-chart-1", "fill-chart-2", "fill-chart-3", "fill-chart-4", "fill-chart-5"] as const;
const SERIES_SWATCH = ["bg-chart-1", "bg-chart-2", "bg-chart-3", "bg-chart-4", "bg-chart-5"] as const;

/** The plot's coordinate space; the SVG scales it to its box. */
const VIEW_WIDTH = 100;
const VIEW_HEIGHT = 40;

export interface ChartPoint {
  /** The category or time label for this point, as shown to people. */
  label: string;
  value: number;
}

/** A line chart point. Null means nothing was recorded: the line breaks there, and it never reads as zero. */
export interface LineChartPoint {
  label: string;
  value: number | null;
}

export interface ChartSeries {
  name: string;
  points: readonly LineChartPoint[];
}

type ValueFormatter = (value: number) => string;
const defaultFormat: ValueFormatter = (value) => value.toLocaleString();

function scaleMax(values: readonly (number | null)[]): number {
  const max = Math.max(0, ...values.map((value) => value ?? 0));
  return max === 0 ? 1 : max;
}

/** The line through the values, broken at each null. A value with gaps on both sides is drawn as a dot. */
function linePath(values: readonly (number | null)[], max: number, width: number, height: number): string {
  const step = values.length > 1 ? width / (values.length - 1) : 0;
  const commands: string[] = [];
  values.forEach((value, index) => {
    if (value == null) return;
    const x = values.length > 1 ? index * step : width / 2;
    const y = height - (Math.max(0, value) / max) * height;
    const point = `${x.toFixed(2)} ${y.toFixed(2)}`;
    const starts = values[index - 1] == null;
    commands.push(`${starts ? "M" : "L"}${point}`);
    // A zero-length segment shows as a dot under the round line cap.
    if (starts && values[index + 1] == null) commands.push(`L${point}`);
  });
  return commands.join(" ");
}

function formatPoint(point: LineChartPoint | undefined, format: ValueFormatter): string {
  if (!point) return "—";
  return point.value == null ? "No data" : format(point.value);
}

function ChartDataTable({ caption, labels, series, format }: {
  caption: string;
  labels: readonly string[];
  series: readonly ChartSeries[];
  format: ValueFormatter;
}) {
  return (
    // A table ignores a height below its content, so the hiding goes on a wrapper: a long
    // series would otherwise stretch the page it sits on.
    <div className="sr-only">
      <table>
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Label</th>
            {series.map((item) => <th key={item.name} scope="col">{item.name}</th>)}
          </tr>
        </thead>
        <tbody>
          {labels.map((label, index) => (
            <tr key={`${label}-${index}`}>
              <th scope="row">{label}</th>
              {series.map((item) => (
                <td key={item.name}>{formatPoint(item.points[index], format)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Legend({ series }: { series: readonly ChartSeries[] }) {
  if (series.length < 2) return null;
  return (
    <ul className="flex flex-wrap gap-3 text-xs text-muted-foreground" aria-hidden>
      {series.map((item, index) => (
        <li key={item.name} className="flex items-center gap-1.5">
          <span className={cn("inline-block size-2 rounded-full", SERIES_SWATCH[index % SERIES_SWATCH.length])} />
          {item.name}
        </li>
      ))}
    </ul>
  );
}

export interface LineChartProps {
  title: string;
  description?: string;
  /** Up to five series; they share the first series' labels. */
  series: readonly ChartSeries[];
  formatValue?: ValueFormatter;
  className?: string;
}

export function LineChart({ title, description, series, formatValue = defaultFormat, className }: LineChartProps) {
  const titleId = useId();
  const descId = useId();
  const labels = useMemo(() => series[0]?.points.map((point) => point.label) ?? [], [series]);
  const max = useMemo(() => scaleMax(series.flatMap((item) => item.points.map((point) => point.value))), [series]);
  return (
    <figure className={cn("flex flex-col gap-2", className)}>
      <svg
        role="img"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
        preserveAspectRatio="none"
        className="h-40 w-full overflow-visible"
      >
        <title id={titleId}>{title}</title>
        {description ? <desc id={descId}>{description}</desc> : null}
        <line x1={0} x2={VIEW_WIDTH} y1={VIEW_HEIGHT} y2={VIEW_HEIGHT} className="stroke-border" vectorEffect="non-scaling-stroke" />
        {series.slice(0, SERIES_STROKE.length).map((item, index) => (
          <path
            key={item.name}
            d={linePath(item.points.map((point) => point.value), max, VIEW_WIDTH, VIEW_HEIGHT)}
            className={cn("fill-none stroke-2", SERIES_STROKE[index])}
            vectorEffect="non-scaling-stroke"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}
      </svg>
      <Legend series={series} />
      <ChartDataTable caption={title} labels={labels} series={series} format={formatValue} />
    </figure>
  );
}

export interface BarChartProps {
  title: string;
  description?: string;
  data: readonly ChartPoint[];
  formatValue?: ValueFormatter;
  /** Which `--chart-N` token colors the bars (1-5). */
  tone?: 1 | 2 | 3 | 4 | 5;
  className?: string;
}

export function BarChart({ title, description, data, formatValue = defaultFormat, tone = 1, className }: BarChartProps) {
  const max = useMemo(() => scaleMax(data.map((point) => point.value)), [data]);
  // Horizontal bars with the category and value as text: every bar is labelled, and
  // one bar reads as one row instead of a block filling the chart.
  return (
    <figure className={cn("flex flex-col gap-2", className)}>
      <figcaption className="sr-only">{description ? `${title}. ${description}` : title}</figcaption>
      <ul className="flex flex-col gap-2">
        {data.map((point, index) => {
          const share = Math.max(0, point.value) / max;
          return (
            <li key={`${point.label}-${index}`} className="grid grid-cols-[minmax(0,10rem)_1fr_auto] items-center gap-3 text-sm">
              <span className="truncate text-muted-foreground">{point.label}</span>
              <span className="h-2 overflow-hidden rounded-full bg-muted" aria-hidden>
                <span
                  data-bar
                  className={cn("block h-full rounded-full", SERIES_SWATCH[tone - 1])}
                  style={{ width: `${Math.round(share * 1000) / 10}%` }}
                />
              </span>
              <span className="font-mono tabular-nums">{formatValue(point.value)}</span>
            </li>
          );
        })}
      </ul>
    </figure>
  );
}

export interface SparklineProps {
  /** What the numbers are, for the accessible summary: "Runs per day". */
  label: string;
  values: readonly number[];
  formatValue?: ValueFormatter;
  tone?: 1 | 2 | 3 | 4 | 5;
  className?: string;
}

/** The one-sentence summary a sparkline reads as. */
export function sparklineSummary(label: string, values: readonly number[], format: ValueFormatter = defaultFormat): string {
  if (values.length === 0) return `${label}: no data`;
  return `${label}: latest ${format(values[values.length - 1]!)}, low ${format(Math.min(...values))}, high ${format(Math.max(...values))}`;
}

/** A word-sized trend line, for table cells and metric cards. */
export function Sparkline({ label, values, formatValue = defaultFormat, tone = 1, className }: SparklineProps) {
  const max = useMemo(() => scaleMax(values), [values]);
  return (
    <svg
      role="img"
      aria-label={sparklineSummary(label, values, formatValue)}
      viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
      preserveAspectRatio="none"
      className={cn("h-6 w-24", className)}
    >
      <path
        d={linePath(values, max, VIEW_WIDTH, VIEW_HEIGHT)}
        className={cn("fill-none stroke-2", SERIES_STROKE[tone - 1])}
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}
