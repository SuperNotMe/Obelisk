import type { ThreadContextInsightSnapshot } from "@t3tools/contracts/contextInsight";
import { fmtTok } from "@t3tools/client-runtime/state/context-insight";
import { part, plural, useGT } from "gt-react";
import { Download } from "lucide-react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { type ContextPalette, contextCategoryStyle } from "./contextPalette";
import {
  type ContextFocusId,
  type ContextInsightView,
  focusMatches,
  formatCachePct,
} from "./contextInsightModel";
import { CTX_LINE, CTX_MICRO, CTX_PRESSABLE } from "./contextStyles";
import { ContextProgressRing } from "./ContextProgressRing";
import type { ContextFocusController } from "./useContextFocus";

export type ContextTimeMode = "added" | "total" | "cache";

// The cache button's own 5px padding completes the 7px gap after its dot.
const InlineDot = (props: { readonly beforeButton?: boolean }) => (
  <span
    aria-hidden
    className={cn(
      "ms-1.75 size-0.5 shrink-0 rounded-xs bg-(--ctx-icon-weak)",
      props.beforeButton ? "me-0.5" : "me-1.75",
    )}
  />
);

export function ContextInsightHeader(props: {
  readonly snapshot: ThreadContextInsightSnapshot;
  readonly view: ContextInsightView;
  readonly palette: ContextPalette;
  readonly innerW: number;
  readonly focus: ContextFocusController<ContextFocusId>;
  readonly timeMode: ContextTimeMode;
  readonly onTimeModeChange: (mode: ContextTimeMode) => void;
  readonly rawOpen: boolean;
  readonly onOpenRaw: () => void;
  readonly onExport: () => void;
}) {
  const { snapshot, view, innerW } = props;
  const { window } = snapshot;
  const gt = useGT();
  const locale = useFormattingLocale();
  const inlineCache = view.showCache && innerW >= 380;
  const stackCache = view.showCache && !inlineCache;
  const cacheActive = props.timeMode === "cache";
  const tokLabel =
    view.limit !== null
      ? innerW < 270
        ? fmtTok(view.measured)
        : `${fmtTok(view.measured)} / ${fmtTok(view.limit)}`
      : null;
  const fidelityBadge =
    snapshot.fidelity === "measured"
      ? gt({ context: "short label, token counts were measured from provider logs" })`Measured`
      : snapshot.fidelity === "reconstructed"
        ? gt({ context: "short label, token counts were estimated from recorded history" })`Est.`
        : null;
  const fidelityHelp =
    snapshot.fidelity === "measured"
      ? gt`Measured from provider transcript`
      : snapshot.fidelity === "reconstructed"
        ? gt`Estimated from recorded history`
        : snapshot.fidelity === "usage_only"
          ? gt`Usage totals only`
          : null;
  const heroCount =
    view.limit !== null
      ? gt`${{ used: view.measured.toLocaleString(locale) }} / ${{ limit: view.limit.toLocaleString(locale) }} tokens`
      : gt`${{ used: view.measured.toLocaleString(locale) }} tokens`;
  const heroHelp =
    fidelityHelp !== null ? (
      <span className="flex flex-col gap-0.5">
        <span className="text-foreground">{heroCount}</span>
        <span className="text-muted-foreground">{fidelityHelp}</span>
      </span>
    ) : (
      heroCount
    );
  const overLimit = view.overLimit ? (
    <span className={cn(CTX_MICRO, "shrink-0 whitespace-nowrap text-error-foreground")}>
      {gt`Over limit`}
    </span>
  ) : null;

  const cacheText = gt`Cache hit ${{ pct: formatCachePct(window.sessionCachePct) }}`;
  const requests = window.cacheStepCount;
  const misses = window.cacheMissCount;
  const read = window.cacheRead.toLocaleString(locale);
  const fresh = window.inputTokens.toLocaleString(locale);
  const cacheHelp = (
    <span className="flex flex-col gap-0.5">
      <span className="text-foreground">{gt`Share of input tokens served from cache`}</span>
      <span className="text-muted-foreground">
        {window.hasCompactionBoundary
          ? gt`Since compaction · ${plural({ requests }, { one: part`${{ requests }} request`, other: part`${{ requests }} requests` })}`
          : gt`Full session · ${plural({ requests }, { one: part`${{ requests }} request`, other: part`${{ requests }} requests` })}`}
      </span>
      <span className="text-muted-foreground">
        {window.cacheWrite > 0
          ? gt`${{ read }} read · ${{ fresh }} new · ${{ write: window.cacheWrite.toLocaleString(locale) }} write`
          : gt`${{ read }} read · ${{ fresh }} new`}
      </span>
      {window.lastCachePct !== null ? (
        <span className="text-muted-foreground">
          {misses > 0
            ? gt`Last request: ${{ pct: Math.round(window.lastCachePct) }}% · ${plural({ misses }, { one: part`${{ misses }} miss below 50%`, other: part`${{ misses }} misses below 50%` })}`
            : gt`Last request: ${{ pct: Math.round(window.lastCachePct) }}%`}
        </span>
      ) : null}
    </span>
  );
  const cacheButton = (compactRow: boolean) => (
    <SharedTooltipTrigger
      label={cacheHelp}
      render={
        <button
          type="button"
          aria-pressed={cacheActive}
          onClick={() => props.onTimeModeChange(cacheActive ? "added" : "cache")}
          className={cn(
            "inline-flex shrink-0 items-center rounded-sm tabular-nums whitespace-nowrap",
            CTX_PRESSABLE,
            compactRow ? cn(CTX_MICRO, "h-[18px]") : cn(CTX_LINE, "h-[22px] px-1.25"),
            view.cacheLow
              ? "text-warning-foreground"
              : cacheActive
                ? "text-(--ctx-text-chrome)"
                : "text-(--ctx-text-faint) opacity-78",
          )}
        />
      }
    >
      {cacheText}
    </SharedTooltipTrigger>
  );

  return (
    <div className={cn("flex w-full flex-col", stackCache ? "gap-1.5" : "gap-2")}>
      <div className="flex w-full items-center justify-between gap-2">
        <div className="flex min-w-0 shrink items-center">
          <SharedTooltipTrigger
            label={heroHelp}
            render={<div className="flex min-w-0 shrink items-center" />}
          >
            <ContextProgressRing percent={view.usagePct ?? 0} variant="indicator" />
            <span className="ms-1.75 text-base leading-5 font-medium whitespace-nowrap tabular-nums text-(--ctx-text-chrome)">
              {view.usagePct !== null ? `${view.usagePct}%` : fmtTok(view.measured)}
            </span>
            {tokLabel !== null ? (
              <>
                <InlineDot />
                <span
                  className={cn(
                    CTX_LINE,
                    "truncate tabular-nums whitespace-nowrap text-(--ctx-text-muted)",
                  )}
                >
                  {tokLabel}
                </span>
              </>
            ) : null}
            {fidelityBadge !== null ? (
              <>
                <InlineDot />
                <span
                  className={cn(CTX_MICRO, "shrink-0 whitespace-nowrap text-(--ctx-text-faint)")}
                >
                  {fidelityBadge}
                </span>
              </>
            ) : null}
          </SharedTooltipTrigger>
          {inlineCache ? (
            <>
              <InlineDot beforeButton />
              {cacheButton(false)}
              {overLimit ? <span className="ms-1">{overLimit}</span> : null}
            </>
          ) : null}
          {!view.showCache && overLimit ? <span className="ms-2">{overLimit}</span> : null}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={props.onOpenRaw}
            aria-haspopup="dialog"
            className={cn(
              "inline-flex h-6 items-center rounded-sm px-1.75 text-2xs whitespace-nowrap",
              CTX_PRESSABLE,
              props.rawOpen
                ? "bg-(--ctx-surface-2) text-(--ctx-text-chrome)"
                : "text-(--ctx-text-faint)",
            )}
          >
            {gt({ context: "button, shows the raw prompt the model received" })`Raw`}
          </button>
          <SharedTooltipTrigger
            label={gt`Export session JSON`}
            render={
              <button
                type="button"
                aria-label={gt`Export session JSON`}
                onClick={props.onExport}
                className={cn(
                  "inline-flex size-6 items-center justify-center rounded-sm",
                  CTX_PRESSABLE,
                )}
              />
            }
          >
            <Download className="size-[13px] text-(--ctx-icon-weak)" />
          </SharedTooltipTrigger>
        </div>
      </div>
      <ShareBar {...props} />
      {stackCache ? (
        <div className="flex w-full items-center justify-between gap-1.5">
          {cacheButton(true)}
          {overLimit}
        </div>
      ) : null}
    </div>
  );
}

function ShareBar(props: {
  readonly view: ContextInsightView;
  readonly palette: ContextPalette;
  readonly focus: ContextFocusController<ContextFocusId>;
}) {
  const { view, palette, focus } = props;
  const gt = useGT();
  if (view.suppressed || view.measured <= 0) {
    return <div className="h-1 w-full shrink-0 rounded-xs bg-(--ctx-surface-2)" />;
  }
  const focusKey = focus.focus;
  const dimOpacity = focus.hovered !== null ? 0.36 : 0.28;
  const bar = (
    <div className="relative h-2 w-full shrink-0">
      <div className="absolute inset-x-0 top-0.5 h-1 rounded-xs bg-(--ctx-surface-2)" />
      <div className="absolute inset-x-0 top-0.5 flex h-1 items-center gap-px">
        {view.railSegments.map((segment) => {
          const highlighted = focusMatches(focusKey, segment.cat, view.smallSet);
          const dim = focusKey !== null && !highlighted;
          return (
            <span
              key={segment.cat}
              className={cn(
                "h-1 min-w-0 rounded-xs",
                segment.cat === "unattributed"
                  ? "bg-(--ctx-surface-3)"
                  : highlighted && "bg-(--ctx-surface-inverse)",
              )}
              style={{
                flexGrow: segment.value,
                flexBasis: 0,
                opacity: dim ? dimOpacity : highlighted ? 1 : 0.92,
                ...(segment.cat === "unattributed" || highlighted
                  ? {}
                  : { backgroundColor: contextCategoryStyle(palette, segment.cat).dot }),
              }}
            />
          );
        })}
        {view.railFree > 0 ? (
          <span className="min-w-0" style={{ flexGrow: view.railFree, flexBasis: 0 }} />
        ) : null}
      </div>
      {view.notchRatio !== null ? (
        <span
          className="absolute top-0 h-2 w-[1.5px] -translate-x-1/2 rounded-xs bg-(--ctx-text-faint) opacity-85"
          style={{ left: `${view.notchRatio * 100}%` }}
        />
      ) : null}
    </div>
  );
  if (view.trigger === null || view.notchRatio === null) return bar;
  return (
    <SharedTooltipTrigger
      label={gt`Tick marks auto-compact trigger (${{ tokens: fmtTok(view.trigger) }})`}
      render={<div className="w-full" />}
    >
      {bar}
    </SharedTooltipTrigger>
  );
}
