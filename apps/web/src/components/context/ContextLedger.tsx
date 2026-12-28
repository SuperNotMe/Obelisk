import type {
  ContextInsightBucket,
  ThreadContextInsightSnapshot,
} from "@t3tools/contracts/contextInsight";
import { fmtBytes, fmtPct, fmtTok } from "@t3tools/client-runtime/state/context-insight";
import { part, plural, useGT, useMessages } from "gt-react";
import { ChevronRight } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { CONTEXT_CATEGORY_META, contextBucketLabel } from "./contextCategories";
import {
  type ContextFocusId,
  type ContextInsightView,
  focusMatches,
  SMALL_KEY,
} from "./contextInsightModel";
import { type ContextPalette, contextCategoryStyle } from "./contextPalette";
import { ContextHatch } from "./ContextSprites";
import {
  CTX_HAIRLINE,
  CTX_HAIRLINE_TOP,
  CTX_LINE,
  CTX_MICRO,
  CTX_PRESSABLE,
  CTX_SUB,
} from "./contextStyles";
import type { ContextFocusController } from "./useContextFocus";

const VISIBLE_ITEMS = 8;

function Hint(props: { readonly text: string; readonly alpha: number }) {
  return (
    <span
      className="shrink-0 text-2xs leading-4 whitespace-nowrap tabular-nums text-(--ctx-text-faint)"
      style={{ opacity: 0.72 * props.alpha }}
    >
      {props.text}
    </span>
  );
}

function ValueCell(props: {
  readonly width: number;
  readonly className: string;
  readonly opacity: number;
  readonly children: string;
}) {
  return (
    <span
      className={cn("shrink-0 text-end whitespace-nowrap tabular-nums", props.className)}
      style={{ width: props.width, opacity: props.opacity }}
    >
      {props.children}
    </span>
  );
}

/** One ledger card: a row per category, a selected row opens its largest parts. */
export function ContextLedger(props: {
  readonly title: string;
  readonly buckets: ReadonlyArray<ContextInsightBucket>;
  readonly sum: number;
  /** The last card also carries the unattributed and image rows. */
  readonly includeFooter: boolean;
  readonly snapshot: ThreadContextInsightSnapshot;
  readonly view: ContextInsightView;
  readonly palette: ContextPalette;
  readonly innerW: number;
  readonly focus: ContextFocusController<ContextFocusId>;
  readonly onOpenRaw: (partId?: string) => void;
}) {
  const { buckets, snapshot, view, palette, innerW, focus } = props;
  const gt = useGT();
  const resolve = useMessages();
  const [expandedAll, setExpandedAll] = useState<ReadonlySet<string>>(() => new Set());
  const wide = innerW >= 420;
  const barW = Math.max(44, Math.min(116, Math.round(innerW * (wide ? 0.22 : 0.16))));
  const selected = focus.selected;
  const focusKey = focus.focus;
  const hasOtherRow = props.includeFooter && view.hasUnattributedRow;
  const hasMediaRow = props.includeFooter && view.hasMediaRow;
  const media = snapshot.mediaSummary;

  const rows = buckets.map((bucket, index) => {
    const isSel = selected === bucket.id;
    const isSelGroup = selected === SMALL_KEY && view.smallSet.has(bucket.id);
    const isFocus = focusMatches(focusKey, bucket.id, view.smallSet);
    const dimKind = focusKey === null || isFocus ? 0 : focus.hovered !== null ? 2 : 1;
    const dimAlpha = dimKind === 2 ? 0.7 : dimKind === 1 ? 0.54 : 1;
    const canOpen = bucket.items.length > 0;
    const style = contextCategoryStyle(palette, bucket.id);
    const Icon = CONTEXT_CATEGORY_META[bucket.id].icon;
    const label = contextBucketLabel(bucket, resolve);
    const share = bucket.displayTokens / Math.max(1, view.denom);
    const ratio = view.suppressed ? 0 : Math.max(0, Math.min(1, share));
    const fill = Math.round(ratio * barW);
    const tokens = view.measured > 0 && !view.suppressed ? bucket.displayTokens : bucket.estTokens;
    const hint = !wide
      ? null
      : bucket.id === "codemode" && bucket.meta?.inputPct !== undefined
        ? gt`${{ pct: bucket.meta.inputPct }}% in`
        : bucket.id === "media" && media !== undefined && media.count > 0
          ? media.totalBytes > 0
            ? `${media.count} · ${fmtBytes(media.totalBytes)}`
            : String(media.count)
          : null;
    const showAll = expandedAll.has(bucket.id);
    const visible = showAll ? bucket.items : bucket.items.slice(0, VISIBLE_ITEMS);
    const extra = bucket.items.length - visible.length;
    const RowElement = canOpen ? "button" : "div";
    return (
      <div
        key={bucket.id}
        className={cn(index > 0 && cn(CTX_HAIRLINE_TOP, "border-(--ctx-border-weak)"))}
      >
        <RowElement
          {...(canOpen
            ? {
                type: "button" as const,
                "aria-expanded": isSel,
                onClick: () => focus.toggleSelect(bucket.id),
              }
            : {})}
          onPointerEnter={() => focus.enter(bucket.id)}
          onPointerLeave={() => focus.leave(bucket.id)}
          className={cn(
            "flex h-7 w-full items-center gap-2 px-3 text-start",
            canOpen && CTX_PRESSABLE,
            isSel || isSelGroup ? "bg-(--ctx-surface-1)" : isFocus && "bg-(--ctx-surface-hover)",
          )}
        >
          <Icon
            aria-hidden
            className="size-[13px] shrink-0"
            style={{ color: isFocus ? "var(--ctx-text-chrome)" : style.icon, opacity: dimAlpha }}
          />
          <span
            className={cn(
              CTX_LINE,
              "min-w-0 flex-1 truncate text-(--ctx-text-chrome)",
              (isSel || isSelGroup) && "font-medium",
            )}
            style={{ opacity: dimAlpha }}
          >
            {label}
          </span>
          {hint !== null ? <Hint text={hint} alpha={dimAlpha} /> : null}
          {view.suppressed ? null : (
            <span
              className={cn("h-[3px] shrink-0 rounded-xs", dimKind === 0 && "bg-(--ctx-surface-3)")}
              style={{
                width: barW,
                ...(dimKind === 0
                  ? {}
                  : {
                      backgroundColor: dimKind === 2 ? palette.trackDimHover : palette.trackDimSel,
                    }),
              }}
            >
              {fill > 0 ? (
                <span
                  className={cn(
                    "block h-[3px] rounded-xs",
                    isFocus && "bg-(--ctx-surface-inverse)",
                  )}
                  style={{
                    width: Math.min(barW, Math.max(2, fill)),
                    opacity: dimAlpha,
                    ...(isFocus ? {} : { backgroundColor: style.dot }),
                  }}
                />
              ) : null}
            </span>
          )}
          <ValueCell
            width={42}
            className={cn(CTX_LINE, "font-medium text-(--ctx-text-chrome)")}
            opacity={dimAlpha}
          >
            {fmtTok(tokens)}
          </ValueCell>
          <ValueCell
            width={36}
            className={cn(CTX_MICRO, "text-(--ctx-text-faint)")}
            opacity={dimAlpha}
          >
            {view.suppressed ? "–" : fmtPct(share)}
          </ValueCell>
        </RowElement>
        {isSel && canOpen ? (
          <div className="bg-(--ctx-surface-1) py-0.75">
            {visible.map((item) => (
              <button
                key={item.partId}
                type="button"
                aria-label={gt`Inspect ${{ title: item.title }}`}
                onClick={() => props.onOpenRaw(item.partId)}
                className={cn(
                  "group/item flex h-[25px] w-full items-center gap-2 ps-8.25 pe-3 text-start",
                  CTX_PRESSABLE,
                  "duration-140",
                )}
              >
                <span className={cn(CTX_SUB, "min-w-0 flex-1 truncate text-(--ctx-text-chrome)")}>
                  {item.title}
                </span>
                <ChevronRight
                  aria-hidden
                  className="size-3 shrink-0 text-(--ctx-icon-weak) opacity-0 group-hover/item:opacity-100 group-focus-visible/item:opacity-100"
                />
                <ValueCell
                  width={42}
                  className={cn(CTX_MICRO, "text-(--ctx-text-muted)")}
                  opacity={1}
                >
                  {fmtTok(view.useDisplay ? item.displayTokens : item.estTokens)}
                </ValueCell>
              </button>
            ))}
            {extra > 0 ? (
              <button
                type="button"
                onClick={() => setExpandedAll(new Set([...expandedAll, bucket.id]))}
                className={cn(
                  CTX_MICRO,
                  CTX_PRESSABLE,
                  "flex h-6 w-full items-center ps-8.25 pe-3 tabular-nums text-(--ctx-text-faint)",
                )}
              >
                {gt`Show ${{ count: extra }} more`}
              </button>
            ) : null}
            {bucket.count > bucket.items.length ? (
              <button
                type="button"
                onClick={() => props.onOpenRaw()}
                className={cn(
                  CTX_MICRO,
                  CTX_PRESSABLE,
                  "flex h-6 w-full items-center ps-8.25 pe-3 tabular-nums text-(--ctx-text-weak)",
                )}
              >
                {gt`Largest ${{ shown: bucket.items.length }} of ${{ count: bucket.count }} · View all in Raw`}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  });

  const otherSelected = selected === "unattributed";
  const otherDim = focusKey !== null && focusKey !== "unattributed";
  const otherAlpha = otherDim ? 0.52 : 1;
  const otherShare = view.unattributedTokens / Math.max(1, view.denom);
  const otherFill = Math.round(otherShare * barW);

  return (
    <section className="flex w-full flex-col gap-1">
      <div className="flex h-5 w-full items-center justify-between">
        <h3 className={cn(CTX_SUB, "text-(--ctx-text-muted)")}>{props.title}</h3>
        <span className={cn(CTX_MICRO, "tabular-nums text-(--ctx-text-faint)")}>
          {fmtTok(props.sum)}
        </span>
      </div>
      <div
        className={cn(
          CTX_HAIRLINE,
          "overflow-hidden rounded-md border-(--ctx-border-base) bg-(--ctx-bg)",
        )}
      >
        {rows}
        {hasOtherRow ? (
          <>
            {rows.length > 0 ? <div className="h-[0.5px] w-full bg-(--ctx-border-base)" /> : null}
            <button
              type="button"
              aria-expanded={otherSelected}
              onClick={() => focus.toggleSelect("unattributed")}
              onPointerEnter={() => focus.enter("unattributed")}
              onPointerLeave={() => focus.leave("unattributed")}
              className={cn(
                "flex h-[30px] w-full items-center gap-2 px-3 text-start",
                CTX_PRESSABLE,
                otherSelected
                  ? "bg-(--ctx-surface-1)"
                  : focus.hovered === "unattributed" && "bg-(--ctx-surface-hover)",
              )}
            >
              <CONTEXT_CATEGORY_META.unattributed.icon
                aria-hidden
                className={cn(
                  "size-[13px] shrink-0",
                  otherSelected ? "text-(--ctx-text-chrome)" : "text-(--ctx-text-muted)",
                )}
                style={{ opacity: otherAlpha }}
              />
              <span
                className={cn(CTX_LINE, "min-w-0 flex-1 text-(--ctx-text-muted)")}
                style={{ opacity: otherAlpha }}
              >
                {resolve(CONTEXT_CATEGORY_META.unattributed.label)}
              </span>
              <span
                className={cn(
                  "relative h-[3px] shrink-0 rounded-xs",
                  !otherDim && "bg-(--ctx-surface-3)",
                )}
                style={{
                  width: barW,
                  ...(otherDim ? { backgroundColor: palette.trackDimOther } : {}),
                }}
              >
                {otherFill > 0 ? (
                  <span
                    className="absolute inset-y-0 start-0 overflow-hidden rounded-xs"
                    style={{ width: Math.min(barW, Math.max(2, otherFill)) }}
                  >
                    <ContextHatch palette={palette} opacity={otherAlpha} />
                  </span>
                ) : null}
              </span>
              <ValueCell
                width={42}
                className={cn(CTX_LINE, "text-(--ctx-text-muted)")}
                opacity={otherAlpha}
              >
                {fmtTok(view.unattributedTokens)}
              </ValueCell>
              <ValueCell
                width={36}
                className={cn(CTX_MICRO, "text-(--ctx-text-faint)")}
                opacity={otherAlpha}
              >
                {fmtPct(otherShare)}
              </ValueCell>
            </button>
            {otherSelected ? (
              <p
                className={cn(
                  CTX_MICRO,
                  "bg-(--ctx-surface-1) py-1.75 ps-8.25 pe-3 text-(--ctx-text-faint)",
                )}
              >
                {gt`Includes tokenizer variance, request-time additions such as tool schemas the provider injects, and any unmeasured media.`}
              </p>
            ) : null}
          </>
        ) : null}
        {hasMediaRow && media !== undefined ? (
          <>
            <div className="h-[0.5px] w-full bg-(--ctx-border-weak)" />
            <div className="flex h-[25px] w-full items-center gap-2 px-3">
              <CONTEXT_CATEGORY_META.media.icon
                aria-hidden
                className="size-[13px] shrink-0"
                style={{ color: palette.cats.media.icon }}
              />
              <span className={cn(CTX_SUB, "min-w-0 flex-1 truncate text-(--ctx-text-muted)")}>
                {gt`${plural({ count: media.count }, { one: part`${{ count: media.count }} image`, other: part`${{ count: media.count }} images` })}`}
              </span>
              <span
                className={cn(CTX_MICRO, "whitespace-nowrap tabular-nums text-(--ctx-text-faint)")}
              >
                {wide && media.sampleDimensions
                  ? `${fmtBytes(media.totalBytes)} (${media.sampleDimensions})`
                  : fmtBytes(media.totalBytes)}
              </span>
            </div>
          </>
        ) : null}
      </div>
    </section>
  );
}
