import type {
  ContextInsightCategoryId,
  ThreadContextInsightSnapshot,
} from "@t3tools/contracts/contextInsight";
import {
  fmtPct,
  fmtTok,
  squarifiedTreemapLayout,
} from "@t3tools/client-runtime/state/context-insight";
import { useGT, useMessages } from "gt-react";

import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { CONTEXT_CATEGORY_META, contextBucketLabel } from "./contextCategories";
import {
  type ContextFocusId,
  type ContextInsightView,
  isSetupCategory,
  SMALL_KEY,
} from "./contextInsightModel";
import { type ContextPalette, contextCategoryStyle } from "./contextPalette";
import { ContextHatch, ContextSheen } from "./ContextSprites";
import { CTX_HAIRLINE, CTX_SUB } from "./contextStyles";
import type { ContextFocusController } from "./useContextFocus";

const TRAY_PAD = 3;

interface TileItem {
  readonly id: string;
  readonly focusId: ContextFocusId;
  readonly kind: "cat" | "small" | "other";
  readonly label: string;
  readonly value: number;
  readonly share: number;
}

export function ContextTreemap(props: {
  readonly snapshot: ThreadContextInsightSnapshot;
  readonly view: ContextInsightView;
  readonly palette: ContextPalette;
  readonly innerW: number;
  readonly focus: ContextFocusController<ContextFocusId>;
}) {
  const { snapshot, view, palette, innerW, focus } = props;
  const gt = useGT();
  const resolve = useMessages();
  const mapDenom = Math.max(1, view.measured);
  const known: TileItem[] = [];
  let smallSum = 0;
  let smallAllSetup = true;
  let knownSum = 0;
  for (const bucket of snapshot.buckets) {
    if (bucket.displayTokens <= 0) continue;
    if (bucket.displayTokens / mapDenom < 0.018) {
      smallSum += bucket.displayTokens;
      if (!isSetupCategory(bucket.id)) smallAllSetup = false;
      continue;
    }
    knownSum += bucket.displayTokens;
    known.push({
      id: `c-${bucket.id}`,
      focusId: bucket.id,
      kind: "cat",
      label: contextBucketLabel(bucket, resolve, "short"),
      value: bucket.displayTokens,
      share: bucket.displayTokens / mapDenom,
    });
  }
  if (smallSum > 0 && smallSum / mapDenom >= 0.008) {
    knownSum += smallSum;
    known.push({
      id: "c-small",
      focusId: SMALL_KEY,
      kind: "small",
      label: smallAllSetup
        ? gt({ context: "treemap tile for small setup items" })`Setup`
        : gt`Other`,
      value: smallSum,
      share: smallSum / mapDenom,
    });
  }
  const unattributed = view.hasUnattributedTile ? view.unattributedTokens : 0;

  const mapW = Math.max(196, innerW - TRAY_PAD * 2 - 1);
  const mapH = innerW >= 500 ? 96 : 88;
  const unattrW =
    unattributed > 0 ? mapW * (unattributed / Math.max(1, knownSum + unattributed)) : 0;
  const knownW = Math.max(0, mapW - unattrW);
  const rects = squarifiedTreemapLayout(known, 0, 0, knownW, mapH);
  if (unattrW > 2) {
    rects.push({
      item: {
        id: "c-other",
        focusId: "unattributed",
        kind: "other",
        label: resolve(CONTEXT_CATEGORY_META.unattributed.short),
        value: unattributed,
        share: unattributed / mapDenom,
      },
      x: knownW,
      y: 0,
      w: unattrW,
      h: mapH,
    });
  }

  const focusKey = focus.focus;
  const selected = focus.selected;
  const matchesTile = (key: ContextFocusId | null, item: TileItem) =>
    key !== null &&
    (item.kind === "small"
      ? key === SMALL_KEY || view.smallSet.has(key as ContextInsightCategoryId)
      : key === item.focusId);

  return (
    <section className="flex w-full flex-col gap-1">
      <h3 className={cn(CTX_SUB, "flex h-5 items-center text-(--ctx-text-muted)")}>
        {gt`Used context`}
      </h3>
      <div
        className={cn(
          CTX_HAIRLINE,
          "w-fit rounded-lg border-(--ctx-border-weak) bg-(--ctx-surface-1) p-0.75",
        )}
      >
        <div className="relative" style={{ width: mapW, height: mapH }}>
          {rects.map(({ item, x, y, w, h }) => {
            const hx = Math.round(x);
            const hy = Math.round(y);
            const hw = Math.max(2, (x + w >= mapW - 0.5 ? mapW : Math.round(x + w)) - hx);
            const hh = Math.max(2, (y + h >= mapH - 0.5 ? mapH : Math.round(y + h)) - hy);
            const rw = Math.max(2, hw - 2);
            const rh = Math.max(2, hh - 2);
            const isOther = item.kind === "other";
            const styleCat: ContextInsightCategoryId =
              item.kind === "small" ? "baseline" : (item.focusId as ContextInsightCategoryId);
            const style = contextCategoryStyle(palette, styleCat);
            const Icon = CONTEXT_CATEGORY_META[styleCat].icon;
            const pinned = matchesTile(selected, item);
            const focused = matchesTile(focusKey, item);
            const dimKind = focusKey === null || focused ? 0 : focus.hovered !== null ? 2 : 1;
            const borderWidth = pinned ? 1 : focused ? 0.75 : 0.5;
            const dimAlpha = dimKind === 2 ? 0.62 : dimKind === 1 ? 0.42 : 1;
            const radius = Math.max(2, Math.min(4, Math.floor(Math.min(rw, rh) * 0.45)));
            const showName = rw >= Math.ceil(item.label.length * 7.2) + 34 && rh >= 24;
            const showVal = rw >= 48 && rh >= 42;
            const tall = rw >= 90 && rh >= 56;
            const pctText = fmtPct(item.share);
            const tokText = fmtTok(item.value);
            const iconColor = isOther ? "var(--ctx-text-muted)" : style.icon;
            return (
              <SharedTooltipTrigger
                key={item.id}
                label={
                  pinned
                    ? gt`${{ label: item.label }} · ${{ tokens: tokText }} (${{ share: pctText }}) · click again for all`
                    : gt`${{ label: item.label }} · ${{ tokens: tokText }} (${{ share: pctText }}) · click to filter`
                }
                render={
                  <button
                    type="button"
                    aria-label={item.label}
                    aria-pressed={pinned}
                    className="group/tile absolute p-px focus-visible:outline-hidden"
                    style={{ left: hx, top: hy, width: hw, height: hh }}
                    onPointerEnter={() => focus.enter(item.focusId)}
                    onPointerLeave={() => focus.leave(item.focusId)}
                    onClick={() => focus.toggleSelect(item.focusId)}
                  />
                }
              >
                <span
                  className={cn(
                    "relative block size-full overflow-hidden border-solid group-focus-visible/tile:ring-2 group-focus-visible/tile:ring-inset group-focus-visible/tile:ring-ring",
                    focused && "border-(--ctx-border-strong)",
                    dimKind === 0 && !focused && "border-(--ctx-border-base)",
                  )}
                  style={{
                    borderRadius: radius,
                    borderWidth,
                    backgroundColor:
                      dimKind === 2
                        ? style.fillDimHover
                        : dimKind === 1
                          ? style.fillDimSel
                          : style.fill,
                    ...(dimKind === 0 || focused
                      ? {}
                      : {
                          borderColor:
                            dimKind === 2 ? palette.borderDimHover : palette.borderDimSel,
                        }),
                  }}
                >
                  {isOther ? (
                    <ContextHatch palette={palette} opacity={dimAlpha} />
                  ) : rw >= 12 && rh >= 12 ? (
                    <ContextSheen
                      palette={palette}
                      inset={0}
                      radius={Math.max(1, radius - borderWidth)}
                      opacity={dimAlpha}
                    />
                  ) : null}
                  <span className="pointer-events-none absolute inset-0 bg-(--ctx-surface-hover) opacity-0 transition-opacity duration-180 group-hover/tile:opacity-100 group-active/tile:bg-(--ctx-surface-press) group-active/tile:opacity-100" />
                  {showName ? (
                    <span
                      className={cn(
                        "absolute flex flex-col gap-px",
                        tall ? "justify-between" : "justify-start",
                      )}
                      style={
                        tall
                          ? { left: 9, top: 7, right: 8, bottom: 7 }
                          : { left: 6, top: 5, right: 5, bottom: 4 }
                      }
                    >
                      <span className="flex w-full min-w-0 items-center gap-1.25">
                        <Icon
                          aria-hidden
                          className="size-3 shrink-0"
                          style={{ color: iconColor, opacity: dimAlpha }}
                        />
                        <span
                          className="min-w-0 truncate text-2xs leading-3.5 font-medium text-(--ctx-text-chrome)"
                          style={{ opacity: dimAlpha }}
                        >
                          {item.label}
                        </span>
                      </span>
                      {showVal ? (
                        <span className="flex items-end gap-1.25" style={{ opacity: dimAlpha }}>
                          <span
                            className={cn(
                              " whitespace-nowrap tabular-nums",
                              tall
                                ? "text-sm leading-4 font-medium text-(--ctx-text-chrome)"
                                : "text-2xs leading-3.25 text-(--ctx-text-muted)",
                            )}
                          >
                            {pctText}
                          </span>
                          {tall ? (
                            <span className="text-3xs leading-3.5 whitespace-nowrap tabular-nums text-(--ctx-text-faint)">
                              {tokText}
                            </span>
                          ) : null}
                        </span>
                      ) : null}
                    </span>
                  ) : rw >= 46 && rh >= 58 ? (
                    <span
                      className="absolute flex flex-col justify-between"
                      style={{ left: 7, top: 7, right: 6, bottom: 7, opacity: dimAlpha }}
                    >
                      <Icon aria-hidden className="size-[13px]" style={{ color: iconColor }} />
                      <span
                        className={cn(
                          "text-xs leading-3.5 font-medium whitespace-nowrap tabular-nums",
                          isOther ? "text-(--ctx-text-muted)" : "text-(--ctx-text-chrome)",
                        )}
                      >
                        {pctText}
                      </span>
                    </span>
                  ) : rw >= 22 && rh >= 22 ? (
                    <span className="absolute inset-0 flex items-center justify-center">
                      <Icon
                        aria-hidden
                        className="size-3.5"
                        style={{ color: iconColor, opacity: dimAlpha }}
                      />
                    </span>
                  ) : null}
                </span>
              </SharedTooltipTrigger>
            );
          })}
        </div>
      </div>
    </section>
  );
}
