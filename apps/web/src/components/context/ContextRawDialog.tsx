import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ContextInsightPartMedia,
  ContextInsightRawIndexItem,
  ContextInsightRawSlot,
  ThreadContextInsightSnapshot,
} from "@t3tools/contracts/contextInsight";
import {
  buildWireTapeSegments,
  fmtBytes,
  fmtTok,
} from "@t3tools/client-runtime/state/context-insight";
import { useGT } from "gt-react";
import { Copy, FileText } from "lucide-react";
import { type ReactNode, type UIEvent, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { contextInsightEnvironment } from "../../state/contextInsight";
import { useEnvironmentQuery } from "../../state/query";
import { Badge } from "../ui/badge";
import { Dialog, DialogPopup } from "../ui/dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { CONTEXT_CATEGORY_META } from "./contextCategories";
import { type ContextPalette, contextCategoryStyle } from "./contextPalette";
import {
  CTX_HAIRLINE,
  CTX_HAIRLINE_BOTTOM,
  CTX_LINE,
  CTX_PRESSABLE,
  CTX_SUB,
  CTX_TITLE,
} from "./contextStyles";
import { useContextFocus } from "./useContextFocus";

type RawFilter = "all" | ContextInsightRawSlot;
type ToolTab = "all" | "input" | "output" | "error";

const SLOTS: ReadonlyArray<ContextInsightRawSlot> = ["system", "tools", "messages"];

export function ContextRawDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly snapshot: ThreadContextInsightSnapshot;
  readonly palette: ContextPalette;
  /** The part to show first; a new value reopens the reader on it. */
  readonly initialPartId: string | null;
  readonly openRequest: number;
}) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup
        data-context-insight=""
        className="h-[min(100vh-96px,680px)] w-[min(100vw-32px,880px)] max-w-none"
      >
        {props.open ? <RawContextBody key={props.openRequest} {...props} /> : null}
      </DialogPopup>
    </Dialog>
  );
}

function RawContextBody(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly snapshot: ThreadContextInsightSnapshot;
  readonly palette: ContextPalette;
  readonly initialPartId: string | null;
}) {
  const { snapshot, palette } = props;
  const gt = useGT();
  const items = snapshot.rawIndex;
  const [filter, setFilter] = useState<RawFilter>("all");
  const [selectedPartId, setSelectedPartId] = useState<string | null>(
    () => props.initialPartId ?? items[0]?.partId ?? null,
  );
  const tapeHover = useContextFocus<string>(60);
  const filtered = filter === "all" ? items : items.filter((item) => item.slot === filter);
  const selected = filtered.find((item) => item.partId === selectedPartId) ?? filtered[0] ?? null;
  const selectedFilteredIndex =
    selected === null ? -1 : filtered.findIndex((item) => item.partId === selected.partId);
  const totalTokens = items.reduce((sum, item) => sum + item.estTokens, 0);
  const measured = snapshot.window.measuredTokens;

  const selectFilter = (next: RawFilter) => {
    setFilter(next);
    if (next === "all" || selected?.slot === next) return;
    setSelectedPartId(items.find((item) => item.slot === next)?.partId ?? null);
  };
  const selectFromTape = (partId: string) => {
    const target = items.find((item) => item.partId === partId);
    if (target !== undefined && filter !== "all" && target.slot !== filter) {
      setFilter("all");
    }
    setSelectedPartId(partId);
  };
  const filters: ReadonlyArray<{ id: RawFilter; label: string }> = [
    { id: "all", label: gt({ context: "filter, every part of the prompt" })`All` },
    { id: "system", label: gt({ context: "filter, system prompt parts" })`System` },
    { id: "tools", label: gt({ context: "filter, tool definition parts" })`Tools` },
    { id: "messages", label: gt({ context: "filter, conversation message parts" })`Messages` },
  ];

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 p-4 pe-12">
        <DialogPrimitive.Title
          className={cn(CTX_TITLE, "truncate leading-5 font-medium text-(--ctx-text-chrome)")}
        >
          {gt`Raw context`}
        </DialogPrimitive.Title>
        {snapshot.fidelity === "measured" ? (
          <SharedTooltipTrigger
            label={gt`Attributed from the provider's native transcript and measured token usage.`}
            render={<Badge variant="outline" size="sm" />}
          >
            {gt({ context: "badge, token counts were measured from provider logs" })`Measured`}
          </SharedTooltipTrigger>
        ) : snapshot.fidelity === "reconstructed" ? (
          <SharedTooltipTrigger
            label={gt`Rebuilt from the thread's recorded history, not captured from the request.`}
            render={<Badge variant="outline" size="sm" />}
          >
            {gt({ context: "badge, the prompt was rebuilt from recorded history" })`Recorded`}
          </SharedTooltipTrigger>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-4 px-6 pt-0.5 pb-5.5">
        <div className="flex h-7 items-center justify-between gap-3">
          <div className="flex gap-0.5" role="tablist" aria-label={gt`Prompt sections`}>
            {filters.map((entry) => {
              const active = entry.id === filter;
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => selectFilter(entry.id)}
                  className={cn(
                    "inline-flex h-[26px] items-center rounded-md px-2 text-xs",
                    CTX_PRESSABLE,
                    active
                      ? "bg-(--ctx-surface-2) font-medium text-(--ctx-text-chrome)"
                      : "text-(--ctx-text-muted)",
                  )}
                >
                  {entry.label}
                </button>
              );
            })}
          </div>
          <span className="text-2xs whitespace-nowrap tabular-nums text-(--ctx-text-faint) opacity-80">
            {gt`${{ count: items.length }} parts · ${{ tokens: measured > 0 ? fmtTok(measured) : `~${fmtTok(totalTokens)}` }}`}
          </span>
        </div>
        {items.length > 0 ? (
          <WireTape
            items={items}
            selected={selected}
            totalTokens={totalTokens}
            palette={palette}
            hover={tapeHover}
            onSelect={selectFromTape}
          />
        ) : null}
        <div className="flex min-h-0 flex-1 gap-4.5">
          <div className="flex w-[276px] shrink-0 flex-col gap-px overflow-y-auto pe-1">
            {SLOTS.map((slot, groupIndex) => {
              const group = filtered.filter((item) => item.slot === slot);
              if (group.length === 0) return null;
              const label =
                slot === "system"
                  ? gt({ context: "raw prompt group" })`System`
                  : slot === "tools"
                    ? gt({ context: "raw prompt group" })`Tools`
                    : gt({ context: "raw prompt group" })`Messages`;
              return (
                <div key={slot} role="group" aria-label={label} className="flex flex-col gap-px">
                  <div
                    className={cn(
                      "flex items-end justify-between px-2 pb-0.5 text-2xs text-(--ctx-text-faint)",
                      groupIndex === 0 || filtered[0]?.slot === slot ? "h-7" : "h-10 pt-3",
                    )}
                  >
                    <span className="font-medium whitespace-pre">{`${label}  ${group.length}`}</span>
                    <span className="tabular-nums">
                      {fmtTok(group.reduce((sum, item) => sum + item.estTokens, 0))}
                    </span>
                  </div>
                  {group.map((item) => (
                    <PartRow
                      key={item.partId}
                      item={item}
                      palette={palette}
                      selected={item.partId === selected?.partId}
                      onSelect={() => setSelectedPartId(item.partId)}
                    />
                  ))}
                </div>
              );
            })}
          </div>
          <div
            className={cn(
              CTX_HAIRLINE,
              "flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border-(--ctx-border-weak) bg-(--ctx-surface-1)",
            )}
          >
            {selected === null ? (
              <p className={cn(CTX_SUB, "m-auto text-(--ctx-text-faint)")}>
                {gt`Select a part to inspect.`}
              </p>
            ) : (
              <PartReader
                key={selected.partId}
                environmentId={props.environmentId}
                threadId={props.threadId}
                item={selected}
                palette={palette}
                previous={
                  selectedFilteredIndex > 0 ? (filtered[selectedFilteredIndex - 1] ?? null) : null
                }
                next={
                  selectedFilteredIndex >= 0 && selectedFilteredIndex < filtered.length - 1
                    ? (filtered[selectedFilteredIndex + 1] ?? null)
                    : null
                }
                onSelect={setSelectedPartId}
                showOffset={totalTokens > 0}
                measured={snapshot.fidelity === "measured"}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function WireTape(props: {
  readonly items: ReadonlyArray<ContextInsightRawIndexItem>;
  readonly selected: ContextInsightRawIndexItem | null;
  readonly totalTokens: number;
  readonly palette: ContextPalette;
  readonly hover: ReturnType<typeof useContextFocus<string>>;
  readonly onSelect: (partId: string) => void;
}) {
  const { items, selected, palette, hover } = props;
  const gt = useGT();
  const segments = buildWireTapeSegments(items, selected?.partId ?? null);
  const hoveredIdx =
    hover.hovered === null
      ? null
      : (items.find((item) => item.partId === hover.hovered)?.idx ?? null);
  const active = (hoveredIdx !== null ? items[hoveredIdx] : selected) ?? items[0] ?? null;
  const safeTotal = Math.max(1, props.totalTokens);
  const nodes: ReactNode[] = [];
  segments.forEach((segment, index) => {
    if (index > 0 && segments[index - 1]!.slot !== segment.slot) {
      nodes.push(
        <span
          key={`divider-${segment.startIdx}`}
          aria-hidden
          className="mx-0.5 h-3 w-px shrink-0 bg-(--ctx-border-strong) opacity-70"
        />,
      );
    }
    const isSel =
      selected !== null && selected.idx >= segment.startIdx && selected.idx <= segment.endIdx;
    const isHov =
      hoveredIdx !== null && hoveredIdx >= segment.startIdx && hoveredIdx <= segment.endIdx;
    nodes.push(
      <button
        key={segment.startIdx}
        type="button"
        aria-label={segment.rep.title}
        onPointerEnter={() => hover.enter(segment.rep.partId)}
        onPointerLeave={() => hover.leave(segment.rep.partId)}
        onClick={() => props.onSelect(segment.rep.partId)}
        className={cn(
          "min-w-0 rounded-xs focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          isSel ? "h-3 bg-(--ctx-surface-inverse)" : isHov ? "h-2.5" : "h-1.5",
        )}
        style={{
          flexGrow: segment.weight,
          flexBasis: 0,
          minWidth: isSel ? 3 : 1.5,
          opacity: isSel ? 1 : isHov ? 0.96 : hoveredIdx !== null ? 0.22 : 0.46,
          ...(isSel ? {} : { backgroundColor: contextCategoryStyle(palette, segment.rep.cat).dot }),
        }}
      />,
    );
  });
  return (
    <div className="flex shrink-0 flex-col gap-1.5">
      <div className="relative h-3 w-full">
        <div className="absolute inset-x-0 top-[3px] h-1.5 rounded-xs bg-(--ctx-surface-2)" />
        <div className="absolute inset-0 flex items-center gap-px">{nodes}</div>
      </div>
      <div className="flex h-3.5 w-full items-center justify-between gap-3 text-2xs">
        {active !== null ? (
          <span className="flex min-w-0 shrink items-center gap-1.5">
            <span
              aria-hidden
              className="size-[5px] shrink-0 rounded-xs opacity-90"
              style={{ backgroundColor: contextCategoryStyle(palette, active.cat).dot }}
            />
            <span className="min-w-0 truncate text-(--ctx-text-muted)">{active.title}</span>
            {active.estTokens > 0 ? (
              <span className="whitespace-nowrap tabular-nums text-(--ctx-text-faint)">
                {fmtTok(active.estTokens)}
              </span>
            ) : null}
          </span>
        ) : (
          <span />
        )}
        {active !== null ? (
          <SharedTooltipTrigger
            label={gt`Position in sent prompt (~${{ tokens: fmtTok(active.offsetTokens) }} tokens before this part)`}
            render={<span className="whitespace-nowrap tabular-nums text-(--ctx-text-faint)" />}
          >
            {`${Math.round((active.offsetTokens / safeTotal) * 100)}%`}
          </SharedTooltipTrigger>
        ) : null}
      </div>
    </div>
  );
}

function PartRow(props: {
  readonly item: ContextInsightRawIndexItem;
  readonly palette: ContextPalette;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const { item, selected } = props;
  return (
    <button
      type="button"
      aria-current={selected || undefined}
      // A part picked from the tape, the arrows or the panel scrolls into view.
      ref={selected ? (element) => element?.scrollIntoView({ block: "nearest" }) : undefined}
      onClick={props.onSelect}
      className={cn(
        "group/part flex h-8 w-full shrink-0 items-center gap-2.25 rounded-md px-2 text-start focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected ? "bg-(--ctx-surface-2)" : "hover:bg-(--ctx-surface-hover)",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "size-[5px] shrink-0 rounded-xs",
          selected ? "opacity-100" : "opacity-52 group-hover/part:opacity-100",
        )}
        style={{ backgroundColor: contextCategoryStyle(props.palette, item.cat).dot }}
      />
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-xs",
          selected ? "font-medium text-(--ctx-text-chrome)" : "text-(--ctx-text-muted)",
        )}
      >
        {item.title}
      </span>
      <span
        className={cn(
          "w-9 shrink-0 text-end text-2xs tabular-nums",
          selected ? "font-medium text-(--ctx-text-chrome)" : "text-(--ctx-text-faint) opacity-78",
        )}
      >
        {item.estTokens > 0 ? fmtTok(item.estTokens) : "–"}
      </span>
    </button>
  );
}

const MONO = "font-mono text-xs leading-5 whitespace-pre-wrap break-words select-text";

function PartReader(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly item: ContextInsightRawIndexItem;
  readonly palette: ContextPalette;
  readonly previous: ContextInsightRawIndexItem | null;
  readonly next: ContextInsightRawIndexItem | null;
  readonly onSelect: (partId: string) => void;
  readonly showOffset: boolean;
  readonly measured: boolean;
}) {
  const { item } = props;
  const gt = useGT();
  const locale = useFormattingLocale();
  const query = useEnvironmentQuery(
    contextInsightEnvironment.threadContextPartQueryAtomFamily({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, partId: item.partId },
    }),
  );
  const payload = query.data;
  const [tab, setTab] = useState<ToolTab>("all");
  const [scrollSection, setScrollSection] = useState<ToolTab | null>(null);
  const sectionRefs = useRef(new Map<ToolTab, HTMLElement>());
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const sections = payload?.sections ?? [];
  const activeScrollSection = scrollSection ?? sections[0]?.id ?? "input";
  const sectionText = (id: ToolTab) => sections.find((section) => section.id === id)?.text ?? "";
  const copyText =
    tab === "all"
      ? sections.length > 0
        ? sections.map((section) => `${section.label}\n${section.text}`).join("\n\n")
        : (payload?.text ?? "")
      : sectionText(tab);
  const Icon = CONTEXT_CATEGORY_META[item.cat].icon;
  const subtitle = `${item.wire} · ${
    item.estTokens > 0
      ? props.measured
        ? gt`${{ tokens: item.estTokens.toLocaleString(locale) }} tok`
        : gt`~${{ tokens: item.estTokens.toLocaleString(locale) }} tok`
      : gt`request-time`
  }`;
  const chars = payload?.chars ?? item.chars;
  const subtitleHelp = [
    chars > 0 ? gt`${{ chars: chars.toLocaleString(locale) }} chars` : null,
    props.showOffset
      ? props.measured
        ? gt`offset ${{ tokens: item.offsetTokens.toLocaleString(locale) }} tok`
        : gt`offset ~${{ tokens: item.offsetTokens.toLocaleString(locale) }} tok`
      : null,
    payload?.meta ?? item.meta ?? null,
  ]
    .filter((entry): entry is string => entry !== null && entry.length > 0)
    .join(" · ");

  const onBodyScroll = (event: UIEvent<HTMLDivElement>) => {
    if (tab !== "all") return;
    const top = event.currentTarget.scrollTop + 8;
    let current: ToolTab = sections[0]?.id ?? "input";
    for (const id of ["input", "output", "error"] as const) {
      const element = sectionRefs.current.get(id);
      if (element !== undefined && element.offsetTop <= top) current = id;
    }
    if (current !== activeScrollSection) setScrollSection(current);
  };

  const sectionLabel = (id: ToolTab) =>
    id === "input"
      ? gt({ context: "tool call input" })`Input`
      : id === "output"
        ? gt({ context: "tool call output" })`Output`
        : id === "error"
          ? gt({ context: "tool call error" })`Error`
          : gt({ context: "every section of a tool call" })`All`;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        className={cn(
          CTX_HAIRLINE_BOTTOM,
          "flex h-[60px] shrink-0 items-center justify-between gap-3 border-(--ctx-border-weak) ps-6 pe-3.75",
        )}
      >
        <div className="flex min-w-0 flex-1 flex-col gap-0.75">
          <div className="flex min-w-0 items-center gap-2">
            <Icon
              aria-hidden
              className="size-[13px] shrink-0"
              style={{ color: contextCategoryStyle(props.palette, item.cat).icon }}
            />
            <span className={cn(CTX_LINE, "min-w-0 truncate font-medium text-(--ctx-text-chrome)")}>
              {item.title}
            </span>
          </div>
          <SharedTooltipTrigger
            label={subtitleHelp || subtitle}
            render={
              <span className="min-w-0 truncate text-2xs tabular-nums text-(--ctx-text-faint)" />
            }
          >
            {subtitle}
          </SharedTooltipTrigger>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {[
            { label: gt`Previous part`, glyph: "‹", target: props.previous },
            { label: gt`Next part`, glyph: "›", target: props.next },
          ].map(({ label, glyph, target }) => (
            <button
              key={glyph}
              type="button"
              aria-label={label}
              disabled={target === null}
              onClick={() => target !== null && props.onSelect(target.partId)}
              className={cn(
                "inline-flex size-[26px] items-center justify-center rounded-md text-base text-(--ctx-text-muted) disabled:opacity-25",
                CTX_PRESSABLE,
              )}
            >
              {glyph}
            </button>
          ))}
          <button
            type="button"
            disabled={!payload || copyText.length === 0}
            onClick={() => copyToClipboard(copyText, undefined)}
            className={cn(
              "inline-flex h-[26px] items-center gap-1.25 rounded-md px-2.25 text-2xs whitespace-nowrap text-(--ctx-text-muted) disabled:opacity-42",
              CTX_PRESSABLE,
            )}
          >
            <Copy aria-hidden className="size-3 text-(--ctx-icon-weak)" />
            {isCopied ? gt`Copied` : gt({ context: "button, copies the part's text" })`Copy`}
          </button>
        </div>
      </div>
      {sections.length > 0 ? (
        <div
          className={cn(
            CTX_HAIRLINE_BOTTOM,
            "flex h-8 shrink-0 items-center gap-1 border-(--ctx-border-weak)/65 px-4.5",
          )}
        >
          <div className="flex items-center gap-0.5">
            {(["all", ...sections.map((section) => section.id)] as ToolTab[]).map((id) => {
              const active = tab === id;
              const scrollHere = id !== "all" && tab === "all" && activeScrollSection === id;
              const tokens = sections.find((section) => section.id === id)?.estTokens ?? 0;
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setTab(id === "all" || active ? "all" : id)}
                  className={cn(
                    "inline-flex h-[22px] items-center gap-1.25 rounded-sm px-1.5 text-2xs whitespace-nowrap",
                    CTX_PRESSABLE,
                    "transition-none",
                    active && "bg-(--ctx-surface-2)",
                    active || scrollHere ? "font-medium" : "",
                    id === "error"
                      ? active || scrollHere
                        ? "text-error-foreground"
                        : "text-(--ctx-text-faint)"
                      : active || scrollHere
                        ? "text-(--ctx-text-chrome)"
                        : "text-(--ctx-text-faint)",
                  )}
                >
                  {sectionLabel(id)}
                  {id !== "all" && tokens > 0 ? (
                    <span
                      className={cn(
                        "text-3xs font-normal tabular-nums text-(--ctx-text-faint)",
                        active || scrollHere ? "opacity-90" : "opacity-60",
                      )}
                    >
                      {fmtTok(tokens)}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
      <div
        onScroll={sections.length > 0 ? onBodyScroll : undefined}
        className={cn(
          "scrollbar-gutter-both relative flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-4.5",
          sections.length > 0 ? "gap-3" : "gap-3.5",
        )}
      >
        {query.error !== null && payload === null ? (
          <p className={cn(CTX_SUB, "m-auto px-7 text-(--ctx-text-muted)")}>{query.error}</p>
        ) : payload === null ? (
          <p className={cn(CTX_SUB, "m-auto text-(--ctx-text-faint)")}>{gt`Loading…`}</p>
        ) : sections.length > 0 && tab !== "all" ? (
          <>
            <pre
              className={cn(
                MONO,
                tab === "error" ? "text-error-foreground" : "text-(--ctx-text-chrome)",
              )}
            >
              {sectionText(tab) || gt`(empty)`}
            </pre>
            {tab === "output" ? <MediaCards media={payload.media ?? []} /> : null}
          </>
        ) : sections.length > 0 ? (
          <>
            {sections.map((section, index) => (
              <div
                key={section.id}
                ref={(element) => {
                  if (element) sectionRefs.current.set(section.id, element);
                  else sectionRefs.current.delete(section.id);
                }}
                className="flex flex-col gap-3"
              >
                {index > 0 ? (
                  <div className="my-1 h-[0.5px] w-full bg-(--ctx-border-weak)" />
                ) : null}
                <div className="flex flex-col gap-2">
                  <span
                    className={cn(
                      "text-2xs font-medium",
                      section.id === "error" ? "text-error-foreground" : "text-(--ctx-text-faint)",
                    )}
                  >
                    {sectionLabel(section.id)}
                  </span>
                  <pre
                    className={cn(
                      MONO,
                      section.id === "error"
                        ? "text-error-foreground"
                        : section.id === "output"
                          ? "text-(--ctx-text-muted)"
                          : "text-(--ctx-text-chrome)",
                    )}
                  >
                    {section.text || gt`(empty)`}
                  </pre>
                </div>
              </div>
            ))}
            <MediaCards media={payload.media ?? []} />
          </>
        ) : (
          <>
            {payload.text ? (
              <pre className={cn(MONO, "text-(--ctx-text-chrome)")}>{payload.text}</pre>
            ) : null}
            <MediaCards media={payload.media ?? []} />
          </>
        )}
      </div>
    </div>
  );
}

function MediaCards(props: { readonly media: ReadonlyArray<ContextInsightPartMedia> }) {
  const gt = useGT();
  return props.media.slice(0, 4).map((media, index) => {
    const key = `${index}:${media.name}:${media.sizeBytes}`;
    if (media.isImage && media.previewSkippedReason !== undefined) {
      return (
        <div
          key={key}
          className="flex h-[72px] items-center justify-center rounded-md bg-(--ctx-surface-2) text-2xs text-(--ctx-text-faint)"
        >
          {gt`Preview skipped (over 4 MB)`}
        </div>
      );
    }
    if (!media.isImage || !media.assetUrl) {
      const dimensions = media.width && media.height ? ` · ${media.width}×${media.height}` : "";
      return (
        <div
          key={key}
          className={cn(
            CTX_HAIRLINE,
            "flex items-center gap-2.5 rounded-md border-(--ctx-border-weak) bg-(--ctx-bg) px-3.5 py-3",
          )}
        >
          <FileText aria-hidden className="size-[15px] shrink-0 text-(--ctx-text-muted)" />
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-xs font-medium text-(--ctx-text-chrome)">
              {media.name}
            </span>
            <span className="truncate text-2xs tabular-nums text-(--ctx-text-faint)">
              {media.isImage
                ? `${media.mimeType} · ${fmtBytes(media.sizeBytes)}${dimensions}`
                : gt`${{ mime: media.mimeType }} · ${{ size: fmtBytes(media.sizeBytes) }} · Sent natively as binary part`}
            </span>
          </span>
        </div>
      );
    }
    const width = media.width ?? 480;
    const height = media.height ?? 180;
    const scale = Math.min(1, 480 / width, 320 / height);
    const meta = [
      media.name,
      media.mimeType.replace(/^image\//, "").toUpperCase(),
      fmtBytes(media.sizeBytes),
      media.width && media.height ? `${media.width}×${media.height}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <div
        key={key}
        className={cn(
          CTX_HAIRLINE,
          "flex flex-col items-start gap-2 rounded-md border-(--ctx-border-weak) bg-(--ctx-bg) p-2.5",
        )}
      >
        <img
          src={media.assetUrl}
          alt={media.name}
          className="rounded-sm object-contain"
          style={{
            width: Math.max(48, Math.round(width * scale)),
            height: Math.max(48, Math.round(height * scale)),
          }}
        />
        <span className="text-3xs tabular-nums text-(--ctx-text-faint)">{meta}</span>
      </div>
    );
  });
}
