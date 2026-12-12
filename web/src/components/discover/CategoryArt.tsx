import type { ReactNode } from "react";

/**
 * Drawn illustrations for Discover categories. They show what kind of thing a
 * category makes (a chart, a calendar, a slide), never a real or sample result,
 * so they carry no names, numbers or prices. Colors come from tokens only.
 */
export type ArtKind = "chart" | "calendar" | "report" | "doc" | "website" | "deck" | "donut" | "checklist" | "lesson" | "blank";
export type ArtTone = "night" | "coral" | "cobalt" | "stone" | "sage";

const TONE_BG: Record<ArtTone, string> = {
  night: "bg-orq-night",
  coral: "bg-orq-warn-soft",
  cobalt: "bg-orq-accent-soft",
  stone: "bg-orq-sunken",
  sage: "bg-orq-success-soft",
};

/** A full category tile: tinted plate with the drawing centred on it. */
export function CategoryArt({ kind, tone, className = "" }: { kind: ArtKind; tone: ArtTone; className?: string }) {
  return (
    <div className={`relative overflow-hidden ${TONE_BG[tone]} ${className}`} aria-hidden="true">
      <ArtDrawing kind={kind} className="absolute inset-0 size-full" />
    </div>
  );
}

/** The drawing alone, for small cards laid over another surface. */
export function ArtDrawing({ kind, className = "" }: { kind: ArtKind; className?: string }) {
  return (
    <svg viewBox="0 0 200 160" preserveAspectRatio="xMidYMid meet" className={className} aria-hidden="true" focusable="false">
      {DRAW[kind]()}
    </svg>
  );
}

const Sheet = ({ x, y, w, h, rotate = 0, children }: { x: number; y: number; w: number; h: number; rotate?: number; children?: ReactNode }) => (
  <g transform={`rotate(${rotate} ${x + w / 2} ${y + h / 2})`}>
    <rect x={x} y={y} width={w} height={h} className="fill-orq-raised stroke-orq-border" strokeWidth="0.6" />
    {children}
  </g>
);

const Lines = ({ x, y, widths, gap = 6, height = 2 }: { x: number; y: number; widths: number[]; gap?: number; height?: number }) => (
  <>
    {widths.map((w, i) => <rect key={i} x={x} y={y + i * gap} width={w} height={height} rx="1" className="fill-orq-border" />)}
  </>
);

const DRAW: Record<ArtKind, () => ReactNode> = {
  chart: () => (
    <Sheet x={28} y={18} w={144} h={124}>
      <rect x={40} y={30} width={30} height={3} className="fill-orq-border-strong" />
      <line x1={42} y1={128} x2={160} y2={128} className="stroke-orq-border-strong" strokeWidth="0.8" />
      <line x1={42} y1={44} x2={42} y2={128} className="stroke-orq-border-strong" strokeWidth="0.8" />
      <rect x={112} y={48} width={44} height={30} className="fill-orq-accent-soft" />
      {[[56, 112, 4], [66, 100, 5], [78, 118, 3], [88, 94, 5], [100, 106, 4], [108, 84, 6], [126, 104, 4], [146, 116, 4], [70, 80, 3]].map(([cx, cy, r], i) => (
        <circle key={i} cx={cx} cy={cy} r={r} className="fill-orq-ink" opacity="0.75" />
      ))}
      <circle cx={140} cy={62} r={4} className="fill-orq-accent" />
      <circle cx={140} cy={62} r={8} className="fill-none stroke-orq-accent" strokeWidth="0.8" />
    </Sheet>
  ),
  calendar: () => (
    <Sheet x={24} y={18} w={152} h={124}>
      <rect x={34} y={28} width={34} height={5} className="fill-orq-ink" />
      {Array.from({ length: 35 }, (_, i) => {
        const col = i % 7;
        const row = Math.floor(i / 7);
        const x = 34 + col * 19.4;
        const y = 42 + row * 19;
        const mark = i < 30 ? ["fill-orq-accent", "fill-orq-coral", "fill-orq-sage", null][(i * 3 + 1) % 4] : null;
        return (
          <g key={i} opacity={i < 30 ? 1 : 0.4}>
            <rect x={x} y={y} width={17} height={16} className="fill-none stroke-orq-border" strokeWidth="0.5" />
            {mark ? <rect x={x + 2} y={y + 9} width={13} height={5} className={mark} /> : null}
          </g>
        );
      })}
    </Sheet>
  ),
  report: () => (
    <>
      <Sheet x={62} y={22} w={82} h={128} rotate={4} />
      <Sheet x={48} y={14} w={86} h={134} rotate={-3}>
        <rect x={58} y={26} width={26} height={2} className="fill-orq-border-strong" />
        <rect x={58} y={34} width={58} height={5} className="fill-orq-ink" />
        <rect x={58} y={43} width={40} height={5} className="fill-orq-ink" />
        {[18, 26, 22, 34, 44, 30].map((h, i) => (
          <rect key={i} x={58 + i * 11} y={90 - h} width={8} height={h} className={i === 4 ? "fill-orq-accent" : "fill-orq-border-strong"} />
        ))}
        <Lines x={58} y={100} widths={[64, 58, 62, 44, 56]} />
      </Sheet>
      <circle cx={150} cy={34} r={14} className="fill-orq-coral" opacity="0.85" />
    </>
  ),
  doc: () => (
    <Sheet x={46} y={14} w={108} h={150}>
      <rect x={58} y={28} width={36} height={6} className="fill-orq-ink" />
      <Lines x={58} y={44} widths={[84, 78, 72, 82, 50, 80, 70, 76, 58, 82, 64]} gap={8} />
    </Sheet>
  ),
  website: () => (
    <Sheet x={20} y={16} w={160} h={150}>
      <line x1={20} y1={28} x2={180} y2={28} className="stroke-orq-border" strokeWidth="0.6" />
      <circle cx={28} cy={22} r={2} className="fill-orq-coral" />
      <circle cx={35} cy={22} r={2} className="fill-orq-border" />
      <circle cx={42} cy={22} r={2} className="fill-orq-border" />
      <rect x={52} y={20} width={50} height={4} rx="2" className="fill-orq-sunken" />
      <rect x={32} y={42} width={56} height={6} className="fill-orq-ink" />
      <rect x={32} y={52} width={40} height={6} className="fill-orq-ink" />
      <Lines x={32} y={66} widths={[60, 48, 54]} />
      <rect x={32} y={88} width={30} height={8} rx="4" className="fill-orq-ink" />
      <rect x={104} y={40} width={64} height={58} className="fill-orq-warn-soft" />
      <circle cx={124} cy={60} r={12} className="fill-orq-coral" />
      <circle cx={148} cy={80} r={13} className="fill-orq-sage" />
      {["fill-orq-warn-soft", "fill-orq-success-soft", "fill-orq-accent-soft", "fill-orq-sunken"].map((fill, i) => (
        <rect key={fill} x={32 + i * 35} y={110} width={31} height={31} className={fill} />
      ))}
    </Sheet>
  ),
  deck: () => (
    <>
      <rect x={52} y={24} width={120} height={68} className="fill-orq-accent-soft" transform="rotate(5 112 58)" />
      <rect x={44} y={32} width={120} height={68} className="fill-orq-warn-soft" transform="rotate(2 104 66)" />
      <rect x={30} y={46} width={130} height={74} className="fill-orq-night" />
      <rect x={40} y={56} width={30} height={2} className="fill-orq-night-muted" />
      <rect x={40} y={66} width={64} height={7} className="fill-orq-night-ink" />
      <rect x={40} y={77} width={40} height={7} className="fill-orq-night-ink" />
      {[6, 10, 9, 15, 20, 26].map((h, i) => (
        <rect key={i} x={92 + i * 10} y={112 - h} width={8} height={h} className={i === 5 ? "fill-orq-accent" : "fill-orq-night-muted"} />
      ))}
    </>
  ),
  donut: () => (
    <Sheet x={26} y={26} w={148} h={108}>
      <g transform="translate(76 80) rotate(-90)">
        {[[34, "stroke-orq-success", 0], [22, "stroke-orq-accent", 34], [18, "stroke-orq-coral", 56], [26, "stroke-orq-border-strong", 74]].map(([len, cls, offset]) => (
          <circle key={cls as string} r="28" className={`fill-none ${cls as string}`} strokeWidth="11" pathLength="100"
            strokeDasharray={`${len} ${100 - (len as number)}`} strokeDashoffset={-(offset as number)} />
        ))}
      </g>
      {["fill-orq-success", "fill-orq-accent", "fill-orq-coral", "fill-orq-border-strong"].map((fill, i) => (
        <g key={fill}>
          <rect x={120} y={60 + i * 11} width={6} height={6} className={fill} />
          <rect x={130} y={62 + i * 11} width={[30, 22, 26, 18][i]} height={2} rx="1" className="fill-orq-border" />
        </g>
      ))}
    </Sheet>
  ),
  checklist: () => (
    <Sheet x={44} y={18} w={112} h={130}>
      <rect x={56} y={30} width={40} height={6} className="fill-orq-ink" />
      {[true, true, false, true, false, false].map((done, i) => (
        <g key={i}>
          <rect x={56} y={48 + i * 15} width={8} height={8} className={done ? "fill-orq-success" : "fill-none stroke-orq-border-strong"} strokeWidth="0.8" />
          <rect x={70} y={51 + i * 15} width={[60, 48, 66, 40, 56, 44][i]} height={2} rx="1" className="fill-orq-border" />
        </g>
      ))}
    </Sheet>
  ),
  lesson: () => (
    <>
      <Sheet x={30} y={36} w={70} h={96} rotate={-4}>
        <circle cx={65} cy={64} r={14} className="fill-orq-accent-soft" />
        <rect x={42} y={88} width={46} height={4} className="fill-orq-ink" />
        <Lines x={42} y={98} widths={[46, 38, 42]} />
      </Sheet>
      <Sheet x={100} y={30} w={70} h={96} rotate={3}>
        <rect x={112} y={44} width={36} height={4} className="fill-orq-ink" />
        {[0, 1, 2].map((i) => (
          <g key={i}>
            <circle cx={115} cy={62 + i * 18} r={3} className={i === 1 ? "fill-orq-accent" : "fill-none stroke-orq-border-strong"} strokeWidth="0.8" />
            <rect x={122} y={61 + i * 18} width={36} height={2} rx="1" className="fill-orq-border" />
          </g>
        ))}
      </Sheet>
    </>
  ),
  blank: () => (
    <Sheet x={46} y={22} w={108} h={120}>
      <rect x={58} y={34} width={84} height={96} className="fill-none stroke-orq-border-strong" strokeWidth="0.8" strokeDasharray="3 3" />
      <rect x={70} y={80} width={50} height={2} rx="1" className="fill-orq-ink" />
      <rect x={120} y={74} width={1.5} height={12} className="fill-orq-accent" />
    </Sheet>
  ),
};
