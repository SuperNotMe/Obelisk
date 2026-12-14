import { cn } from "../../lib/utils";

const RING = {
  // The chat header's compact ring.
  header: { view: 14, stroke: 1.5 },
  // Tab labels and the panel's KPI row.
  indicator: { view: 16, stroke: 2 },
} as const;

/** A 16px ring filled clockwise from 12 o'clock. It never changes color with the fill. */
export function ContextProgressRing(props: {
  /** 0 to 100. */
  readonly percent: number;
  readonly variant: keyof typeof RING;
  readonly className?: string | undefined;
}) {
  const { view, stroke } = RING[props.variant];
  const percent = Math.round(Math.max(0, Math.min(100, props.percent)));
  const c = view / 2;
  const r = view / 2 - stroke / 2;
  const angle = (percent / 100) * 2 * Math.PI;
  return (
    <svg
      aria-hidden
      data-context-insight
      viewBox={`0 0 ${view} ${view}`}
      fill="none"
      strokeWidth={stroke}
      className={cn("size-4 shrink-0", props.className)}
    >
      <circle cx={c} cy={c} r={r} className="stroke-(--ctx-surface-4)" />
      {props.variant === "indicator" ? (
        <circle cx={c} cy={c} r={r} className="stroke-(--ctx-surface-press)" />
      ) : null}
      {percent >= 100 ? (
        <circle cx={c} cy={c} r={r} className="stroke-(--ctx-icon-base)" />
      ) : percent > 0 ? (
        <path
          d={`M${c} ${c - r} A${r} ${r} 0 ${percent > 50 ? 1 : 0} 1 ${c + r * Math.sin(angle)} ${c - r * Math.cos(angle)}`}
          className="stroke-(--ctx-icon-base)"
        />
      ) : null}
    </svg>
  );
}
