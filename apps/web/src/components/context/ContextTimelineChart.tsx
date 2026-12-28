import type {
  ContextInsightCategoryId,
  ContextInsightStep,
  ThreadContextInsightSnapshot,
} from "@t3tools/contracts/contextInsight";
import { fmtTok } from "@t3tools/client-runtime/state/context-insight";
import { useGT } from "gt-react";
import { useId, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import {
  type ContextFocusId,
  type ContextInsightView,
  formatCachePct,
  SMALL_KEY,
} from "./contextInsightModel";
import { type ContextPalette, contextCategoryStyle } from "./contextPalette";
import { ContextDotMatrix } from "./ContextSprites";
import { CTX_HAIRLINE, CTX_PRESSABLE, CTX_SUB } from "./contextStyles";
import type { ContextTimeMode } from "./ContextInsightHeader";

const CHART_H = 44;
const PAD_T = 3;
const PAD_B = 1;
const INNER_H = CHART_H - PAD_T - PAD_B;

function forEachBin(cols: number, n: number, fn: (bin: number, s0: number, s1: number) => void) {
  for (let b = 0; b < cols; b += 1) {
    const s0 = Math.floor((b / cols) * n);
    const s1 = Math.min(n, Math.max(s0 + 1, Math.floor(((b + 1) / cols) * n)));
    fn(b, s0, s1);
  }
}

interface AddedBin {
  /** First step in the bin, which keys it. */
  readonly start: number;
  readonly tot: number;
  readonly height: number;
  readonly catId: ContextInsightCategoryId;
  readonly cats: ReadonlySet<ContextInsightCategoryId>;
  readonly hasSmall: boolean;
}

function addedBins(
  steps: ReadonlyArray<ContextInsightStep>,
  cols: number,
  smallSet: ReadonlySet<ContextInsightCategoryId>,
): { bins: AddedBin[]; peak: number; peakIdx: number } {
  const raw: Array<Omit<AddedBin, "height">> = [];
  forEachBin(cols, steps.length, (_bin, s0, s1) => {
    const catSum = new Map<ContextInsightCategoryId, number>();
    const cats = new Set<ContextInsightCategoryId>();
    let tot = 0;
    for (let i = s0; i < s1; i += 1) {
      const step = steps[i]!;
      // The first request carries the whole setup prompt; later ones add their delta.
      const isStart = i === 0 && step.index === 1;
      const add = Math.max(0, isStart ? step.promptTokens : step.deltaTokens);
      tot += add;
      const cat = isStart ? "baseline" : step.primaryCat;
      catSum.set(cat, (catSum.get(cat) ?? 0) + (add || 1));
      cats.add(cat);
      for (const stepCat of step.cats) cats.add(stepCat);
    }
    let catId: ContextInsightCategoryId = "codemode";
    let best = -1;
    for (const [cat, value] of catSum) {
      if (value > best) {
        best = value;
        catId = cat;
      }
    }
    raw.push({ start: s0, tot, catId, cats, hasSmall: [...cats].some((cat) => smallSet.has(cat)) });
  });
  // With enough columns the first bin is skipped, so the setup prompt does not flatten the rest.
  let peak = 0;
  let peakIdx = 0;
  for (let b = cols >= 4 ? 1 : 0; b < raw.length; b += 1) {
    if (raw[b]!.tot > peak) {
      peak = raw[b]!.tot;
      peakIdx = b;
    }
  }
  if (peak <= 0) {
    peak = Math.max(1, raw[0]?.tot ?? 0);
    peakIdx = 0;
  }
  const bins = raw.map((bin) => ({
    ...bin,
    height:
      bin.tot > 0 ? Math.max(3, Math.min(INNER_H, Math.round((bin.tot / peak) * INNER_H))) : 0,
  }));
  return { bins, peak, peakIdx };
}

function BarCell(props: {
  readonly height: number;
  readonly color: string;
  readonly opacity: number;
}) {
  return (
    <span
      className="block max-w-7 min-w-px flex-1 rounded-xs bg-(--ctx-surface-1)"
      style={{ height: props.height }}
    >
      <span
        className="block size-full rounded-xs"
        style={{ backgroundColor: props.color, opacity: props.opacity }}
      />
    </span>
  );
}

function ChartCard(props: {
  readonly plot: ReactNode;
  readonly left: string;
  readonly middle: string;
  readonly right: string;
}) {
  return (
    <div
      className={cn(
        CTX_HAIRLINE,
        "flex w-full flex-col gap-1 rounded-md border-(--ctx-border-weak) bg-(--ctx-surface-1) px-2.5 pt-2 pb-1.25",
      )}
    >
      {props.plot}
      <div className="flex w-full items-center justify-between text-3xs tabular-nums">
        <span className="text-(--ctx-text-faint)">{props.left}</span>
        <span className="text-(--ctx-text-faint)">{props.middle}</span>
        <span className="text-(--ctx-text-muted)">{props.right}</span>
      </div>
    </div>
  );
}

export function ContextTimelineChart(props: {
  readonly snapshot: ThreadContextInsightSnapshot;
  readonly view: ContextInsightView;
  readonly palette: ContextPalette;
  readonly innerW: number;
  readonly focusKey: ContextFocusId | null;
  readonly mode: ContextTimeMode;
  readonly onModeChange: (mode: ContextTimeMode) => void;
}) {
  const { snapshot, view, palette, innerW, focusKey } = props;
  const gt = useGT();
  const steps = snapshot.steps;
  const n = steps.length;
  const cols = Math.max(1, Math.min(innerW >= 520 ? 48 : innerW >= 380 ? 36 : 26, n));
  const cacheAvailable = snapshot.window.hasCacheMetrics;
  const mode = props.mode === "cache" && !cacheAvailable ? "added" : props.mode;
  const first = steps[0];
  const last = steps.at(-1);
  const leftEdge = first ? `#${first.index} · ${fmtTok(first.promptTokens)}` : "";
  const rightEdge = last ? `#${last.index} · ${fmtTok(last.promptTokens)}` : "";

  const title =
    mode === "added"
      ? gt`Added over time`
      : mode === "total"
        ? gt`Cumulative growth`
        : gt`Cache hit rate`;
  const modes: ReadonlyArray<{ id: ContextTimeMode; label: string }> = [
    { id: "added", label: gt({ context: "chart mode, tokens added per request" })`Added` },
    { id: "total", label: gt({ context: "chart mode, cumulative tokens" })`Total` },
    ...(cacheAvailable
      ? [{ id: "cache" as const, label: gt({ context: "chart mode, cache hit rate" })`Cache` }]
      : []),
  ];

  let card: ReactNode;
  if (mode === "cache") {
    const bars: ReactNode[] = [];
    forEachBin(cols, n, (b, s0, s1) => {
      let read = 0;
      let cacheIn = 0;
      let hadMiss = false;
      for (let i = s0; i < s1; i += 1) {
        const step = steps[i]!;
        if (step.cachePct === null || step.cacheInputTokens <= 0) continue;
        read += step.cacheReadTokens;
        cacheIn += step.cacheInputTokens;
        if (i > 0 && step.cachePct < 50) {
          hadMiss = true;
        }
      }
      if (cacheIn <= 0) {
        bars.push(
          <span
            key={b}
            className="block h-0.5 max-w-7 min-w-px flex-1 rounded-xs bg-(--ctx-surface-3) opacity-70"
          />,
        );
        return;
      }
      const pct = Math.max(0, Math.min(1, read / cacheIn));
      if (pct <= 0.01) {
        bars.push(
          <span
            key={b}
            className={cn(
              "block h-0.5 max-w-7 min-w-px flex-1 rounded-xs",
              b === 0 ? "bg-(--ctx-surface-3) opacity-70" : "bg-warning opacity-85",
            )}
          />,
        );
      } else {
        const miss = hadMiss && pct < 0.65;
        bars.push(
          <BarCell
            key={b}
            height={Math.max(3, Math.round(pct * INNER_H))}
            color={miss ? "var(--warning)" : "var(--ctx-text-muted)"}
            opacity={miss ? 0.82 : pct >= 0.9 ? 0.85 : 0.62}
          />,
        );
      }
    });
    const sessionPct = formatCachePct(snapshot.window.sessionCachePct);
    const misses = snapshot.window.cacheMissCount;
    card = (
      <ChartCard
        plot={<BarPlot palette={palette} bars={bars} />}
        left="0–100%"
        middle={misses > 0 ? gt`${{ pct: sessionPct }} · ${{ misses }} misses` : sessionPct}
        right={gt`last ${{ pct: Math.round(snapshot.window.lastCachePct ?? 0) }}%`}
      />
    );
  } else if (mode === "total") {
    card = (
      <ChartCard
        plot={
          <div className="relative w-full shrink-0" style={{ height: CHART_H }}>
            <ContextDotMatrix palette={palette} opacity={0.5} />
            <TotalCurve steps={steps} palette={palette} limit={view.limit} trigger={view.trigger} />
          </div>
        }
        left={leftEdge}
        middle={view.trigger !== null ? gt`compact ${{ tokens: fmtTok(view.trigger) }}` : ""}
        right={rightEdge}
      />
    );
  } else {
    const { bins, peak, peakIdx } = addedBins(steps, cols, view.smallSet);
    const bars = bins.map((bin, b) => {
      if (bin.tot <= 0) {
        return <span key={bin.start} className="block h-px min-w-px flex-1 bg-(--ctx-surface-3)" />;
      }
      const highlighted =
        focusKey !== null &&
        (focusKey === SMALL_KEY
          ? bin.hasSmall || view.smallSet.has(bin.catId)
          : bin.cats.has(focusKey) || bin.catId === focusKey);
      const dim = focusKey !== null && !highlighted;
      return (
        <BarCell
          key={bin.start}
          height={bin.height}
          color={
            highlighted
              ? "var(--ctx-surface-inverse)"
              : contextCategoryStyle(palette, bin.catId).dot
          }
          opacity={dim ? 0.3 : highlighted || (focusKey === null && b === peakIdx) ? 0.96 : 0.8}
        />
      );
    });
    card = (
      <ChartCard
        plot={<BarPlot palette={palette} bars={bars} />}
        left={leftEdge}
        middle={n > 1 ? gt`peak +${{ tokens: fmtTok(peak) }}` : ""}
        right={rightEdge}
      />
    );
  }

  return (
    <section className="flex w-full flex-col gap-1">
      <div className="flex h-5 w-full items-center justify-between">
        <h3 className={cn(CTX_SUB, "text-(--ctx-text-muted)")}>{title}</h3>
        <div className="flex gap-0.5" role="group" aria-label={title}>
          {modes.map((entry) => {
            const active = entry.id === mode;
            return (
              <button
                key={entry.id}
                type="button"
                aria-pressed={active}
                onClick={() => props.onModeChange(entry.id)}
                className={cn(
                  "inline-flex h-[18px] items-center rounded-sm px-1 text-2xs leading-3.5 whitespace-nowrap",
                  CTX_PRESSABLE,
                  active
                    ? "font-medium text-(--ctx-text-muted) opacity-92"
                    : "text-(--ctx-text-faint) opacity-48",
                )}
              >
                {entry.label}
              </button>
            );
          })}
        </div>
      </div>
      {card}
    </section>
  );
}

function BarPlot(props: { readonly palette: ContextPalette; readonly bars: ReactNode[] }) {
  return (
    <div className="relative w-full shrink-0" style={{ height: CHART_H }}>
      <ContextDotMatrix palette={props.palette} opacity={0.72} />
      {props.bars.length > 0 ? (
        <div
          className="absolute inset-x-0 flex items-end gap-0.5"
          style={{ top: PAD_T, bottom: PAD_B }}
        >
          {props.bars}
        </div>
      ) : null}
    </div>
  );
}

/** Prompt size per request, drawn in a fixed 480×44 box stretched to the card. */
function TotalCurve(props: {
  readonly steps: ReadonlyArray<ContextInsightStep>;
  readonly palette: ContextPalette;
  readonly limit: number | null;
  readonly trigger: number | null;
}) {
  const gradientId = useId();
  const { steps, palette, limit, trigger } = props;
  const w = 480;
  const h = 44;
  const padL = 2;
  const padR = 5;
  const padT = 6;
  const padB = 3;
  const pw = w - padL - padR;
  const ph = h - padT - padB;
  const peak = Math.max(1, ...steps.map((step) => step.promptTokens));
  const yMax =
    limit !== null && limit > 0 && peak >= limit * 0.35
      ? Math.max(limit, peak * 1.04)
      : peak * 1.16;
  const yOf = (tokens: number) => padT + ph - (Math.max(0, Math.min(yMax, tokens)) / yMax) * ph;
  const n = steps.length;
  const xOf = (i: number) => (n <= 1 ? padL + pw * 0.5 : padL + (i / (n - 1)) * pw);
  const baseY = padT + ph;
  const lastStep = steps.at(-1);
  const fmt = (v: number) => v.toFixed(1);

  const segments: Array<{ from: number; to: number }> = [];
  const breaks: number[] = [];
  let start = 0;
  for (let i = 1; i < n; i += 1) {
    if (steps[i]!.modelSwitched || steps[i]!.afterCompaction) {
      segments.push({ from: start, to: i - 1 });
      breaks.push((xOf(i - 1) + xOf(i)) * 0.5);
      start = i;
    }
  }
  if (n > 0) segments.push({ from: start, to: n - 1 });
  const points = (from: number, to: number) =>
    steps
      .slice(from, to + 1)
      .map((step, offset) => `${fmt(xOf(from + offset))},${fmt(yOf(step.promptTokens))}`)
      .join(" ");

  const dotIndices = new Set<number>();
  for (const segment of segments) {
    if (segment.from === segment.to) dotIndices.add(segment.from);
  }
  if (lastStep !== undefined) dotIndices.add(n - 1);

  return (
    <>
      <svg
        aria-hidden
        viewBox={`0 0 ${w} ${h}`}
        preserveAspectRatio="none"
        className="absolute inset-0 size-full overflow-visible"
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={palette.textStrong} stopOpacity="0.16" />
            <stop offset="100%" stopColor={palette.textStrong} stopOpacity="0" />
          </linearGradient>
        </defs>
        {trigger !== null && trigger > 0 && trigger <= yMax ? (
          <line
            x1={padL}
            x2={w - padR}
            y1={fmt(yOf(trigger))}
            y2={fmt(yOf(trigger))}
            stroke={palette.textFaint}
            strokeWidth="0.75"
            strokeDasharray="3,4"
            opacity="0.65"
            vectorEffect="non-scaling-stroke"
          />
        ) : null}
        {breaks.map((x) => (
          <line
            key={x}
            x1={fmt(x)}
            x2={fmt(x)}
            y1={padT}
            y2={baseY}
            stroke={palette.textFaint}
            strokeWidth="0.75"
            strokeDasharray="2,2"
            opacity="0.65"
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {segments
          .filter(({ from, to }) => to > from)
          .map(({ from, to }) => {
            const line = points(from, to);
            const area = `${fmt(xOf(from))},${baseY} ${line} ${fmt(xOf(to))},${baseY}`;
            return (
              <g key={from}>
                <polygon points={area} fill={palette.layer1} opacity="0.88" />
                <polygon points={area} fill={`url(#${gradientId})`} />
                <polyline
                  points={line}
                  fill="none"
                  stroke={palette.textStrong}
                  strokeWidth="1.5"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            );
          })}
      </svg>
      {[...dotIndices].map((index) => {
        const step = steps[index];
        if (step === undefined) return null;
        return (
          <span
            key={index}
            aria-hidden
            className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full"
            style={{
              width: 5.5,
              height: 5.5,
              left: `${(xOf(index) / w) * 100}%`,
              top: `${(yOf(step.promptTokens) / h) * 100}%`,
              backgroundColor: palette.textStrong,
            }}
          />
        );
      })}
    </>
  );
}
