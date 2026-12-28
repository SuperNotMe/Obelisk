import type { ThreadContextInsightSnapshot } from "@t3tools/contracts/contextInsight";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { useOwnerWindow } from "../../lib/ownerWindow";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { contextInsightEnvironment } from "../../state/contextInsight";
import { useEnvironmentQuery } from "../../state/query";
import { type ContextFocusId, deriveContextInsightView } from "./contextInsightModel";
import { ContextInsightHeader, type ContextTimeMode } from "./ContextInsightHeader";
import { ContextLedger } from "./ContextLedger";
import { ContextRawDialog } from "./ContextRawDialog";
import { CTX_HAIRLINE, CTX_LINE, CTX_MICRO, CTX_PRESSABLE, CTX_SUB } from "./contextStyles";
import { ContextTimelineChart } from "./ContextTimelineChart";
import { ContextTreemap } from "./ContextTreemap";
import { useContextFocus } from "./useContextFocus";
import { useContextPalette } from "./useContextPalette";

const REFRESH_THROTTLE_MS = 500;

/**
 * The right panel's breakdown of what fills the thread's context window. It reads the server's
 * snapshot only while visible and re-reads it, throttled, as the thread's turns change.
 */
export function ContextInsightPanel(props: {
  /** Null until the thread exists on the server. */
  readonly threadRef: ScopedThreadRef | null;
  readonly visible: boolean;
  /** The thread's provider reports enough to attribute its context. */
  readonly available: boolean;
  /** Changes whenever the thread's turns or run status change. */
  readonly revision: string;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const rootRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(440);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the panel's DOM width with a ResizeObserver to lay out the charts
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    if (root.clientWidth > 0) setWidth(root.clientWidth);
    return observeResize(root, (entries) => {
      const next = entries.at(-1)?.contentRect.width;
      if (next !== undefined && next > 0) setWidth(next);
    });
  }, []);

  const active = props.visible && props.available && props.threadRef !== null;
  const atom =
    active && props.threadRef !== null
      ? contextInsightEnvironment.threadContextInsightQueryAtomFamily({
          environmentId: props.threadRef.environmentId,
          input: { threadId: props.threadRef.threadId },
        })
      : null;
  const query = useEnvironmentQuery(atom);
  const { refresh } = query;

  const refreshState = useRef<{
    revision: string;
    last: number;
    timer: number | null;
  }>({ revision: props.revision, last: 0, timer: null });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-reads the server snapshot at most every 500ms while the thread's turns change
  useEffect(() => {
    const state = refreshState.current;
    if (!active) {
      if (state.timer !== null) {
        view.clearTimeout(state.timer);
        state.timer = null;
      }
      state.revision = props.revision;
      return;
    }
    if (state.revision === props.revision) return;
    state.revision = props.revision;
    if (state.timer !== null) return;
    state.timer = view.setTimeout(
      () => {
        state.timer = null;
        state.last = Date.now();
        refresh();
      },
      Math.max(0, state.last + REFRESH_THROTTLE_MS - Date.now()),
    );
  }, [active, props.revision, refresh, view]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels a pending throttled refresh when the panel unmounts
  useEffect(
    () => () => {
      const timer = refreshState.current.timer;
      if (timer !== null) view.clearTimeout(timer);
    },
    [view],
  );

  const padX = width < 380 ? 14 : 20;
  const innerW = Math.max(210, Math.floor(width - padX * 2));
  const snapshot = query.data;

  let content: ReactNode;
  if (!props.available || snapshot?.supported === false) {
    content = <StatusCard title={gt`Context breakdown isn't available for this provider`} />;
  } else if (props.threadRef === null) {
    content = <StatusCard title={gt`No context yet`} />;
  } else if (snapshot === null) {
    content =
      query.error !== null ? (
        <StatusCard title={gt`Could not load breakdown`} detail={query.error}>
          <button
            type="button"
            onClick={refresh}
            className={cn(
              CTX_MICRO,
              CTX_PRESSABLE,
              "inline-flex h-6 items-center rounded-sm bg-(--ctx-surface-2) px-2.5 text-(--ctx-text-chrome)",
            )}
          >
            {gt({ context: "button, loads the context breakdown again" })`Retry`}
          </button>
        </StatusCard>
      ) : (
        <StatusCard title={gt`Reading active context…`} muted />
      );
  } else {
    content = (
      <ContextInsightBody
        snapshot={snapshot}
        threadRef={props.threadRef}
        innerW={innerW}
        refreshError={query.error}
        onRetry={refresh}
      />
    );
  }

  return (
    <div
      ref={rootRef}
      data-context-insight
      className="flex h-full min-h-0 w-full flex-col bg-background pt-1.5"
    >
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div
          className="flex w-full flex-col gap-2.25 pt-2.5 pb-4.5"
          style={{ paddingInline: padX }}
        >
          {content}
        </div>
      </div>
    </div>
  );
}

function StatusCard(props: {
  readonly title: string;
  readonly detail?: string;
  readonly muted?: boolean;
  readonly children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        CTX_HAIRLINE,
        "flex w-full flex-col items-center gap-2 rounded-md border-(--ctx-border-base) bg-(--ctx-bg) px-4 py-8 text-center",
      )}
    >
      <p
        className={cn(
          props.muted
            ? cn(CTX_SUB, "text-(--ctx-text-muted)")
            : cn(CTX_LINE, "font-medium text-(--ctx-text-chrome)"),
        )}
      >
        {props.title}
      </p>
      {props.detail ? (
        <p className={cn(CTX_MICRO, "w-full break-words text-(--ctx-text-faint)")}>
          {props.detail}
        </p>
      ) : null}
      {props.children}
    </div>
  );
}

function ContextInsightBody(props: {
  readonly snapshot: ThreadContextInsightSnapshot;
  readonly threadRef: ScopedThreadRef;
  readonly innerW: number;
  readonly refreshError: string | null;
  readonly onRetry: () => void;
}) {
  const { snapshot, threadRef, innerW } = props;
  const gt = useGT();
  const view = useOwnerWindow();
  const palette = useContextPalette();
  const focus = useContextFocus<ContextFocusId>();
  const [timeMode, setTimeMode] = useState<ContextTimeMode>("added");
  const [raw, setRaw] = useState<{ open: boolean; partId: string | null; request: number }>({
    open: false,
    partId: null,
    request: 0,
  });
  const model = deriveContextInsightView(snapshot);
  const openRaw = (partId?: string) =>
    setRaw((current) => ({ open: true, partId: partId ?? null, request: current.request + 1 }));
  const exportJson = () => {
    const blob = new Blob(
      [
        JSON.stringify(
          {
            exportedAt: new Date().toISOString(),
            environmentId: threadRef.environmentId,
            snapshot,
          },
          null,
          2,
        ),
      ],
      { type: "application/json" },
    );
    const urlApi = (view as Window & typeof globalThis).URL;
    const url = urlApi.createObjectURL(blob);
    const link = view.document.createElement("a");
    const safeThreadId = snapshot.threadId.replace(/[^a-zA-Z0-9._-]+/g, "-");
    link.href = url;
    link.download = `context-${safeThreadId}.json`;
    link.click();
    // Browsers may start downloading after the click's task; defer revocation.
    view.setTimeout(() => urlApi.revokeObjectURL(url), 60_000);
  };

  return (
    <>
      <ContextInsightHeader
        snapshot={snapshot}
        view={model}
        palette={palette}
        innerW={innerW}
        focus={focus}
        timeMode={timeMode}
        onTimeModeChange={setTimeMode}
        rawOpen={raw.open}
        onOpenRaw={() => openRaw()}
        onExport={exportJson}
      />
      {!model.showContent ? (
        <StatusCard title={gt`No context yet`} />
      ) : (
        <>
          {props.refreshError !== null ? (
            <div
              className={cn(
                CTX_HAIRLINE,
                "flex w-full min-w-0 items-center justify-between gap-2 rounded-md border-(--ctx-border-base) bg-(--ctx-surface-1) px-2.5 py-1.5",
              )}
            >
              <p className={cn(CTX_MICRO, "min-w-0 flex-1 break-words text-warning-foreground")}>
                {gt`Refresh failed: ${{ error: props.refreshError }}`}
              </p>
              <button
                type="button"
                onClick={props.onRetry}
                className={cn(
                  CTX_MICRO,
                  CTX_PRESSABLE,
                  "inline-flex h-[22px] shrink-0 items-center rounded-sm bg-(--ctx-surface-2) px-2 text-(--ctx-text-chrome)",
                )}
              >
                {gt({ context: "button, loads the context breakdown again" })`Retry`}
              </button>
            </div>
          ) : null}
          {model.showMap ? (
            <ContextTreemap
              snapshot={snapshot}
              view={model}
              palette={palette}
              innerW={innerW}
              focus={focus}
            />
          ) : model.suppressed ? (
            <p
              className={cn(
                CTX_MICRO,
                CTX_HAIRLINE,
                "w-full rounded-md border-(--ctx-border-base) bg-(--ctx-surface-1) px-3 py-2 text-warning-foreground",
              )}
            >
              {gt`Estimates exceed the model's total by ${{ pct: snapshot.reconcile.overPct }}%. Showing unscaled counts.`}
            </p>
          ) : null}
          {snapshot.reconcile.kind === "drift" ? (
            <p className={cn(CTX_MICRO, "w-full text-(--ctx-text-faint)")}>
              {gt`Breakdown scaled down ${{ pct: snapshot.reconcile.overPct }}% to match the provider's prompt total.`}
            </p>
          ) : null}
          {model.showSteps ? (
            <ContextTimelineChart
              snapshot={snapshot}
              view={model}
              palette={palette}
              innerW={innerW}
              focusKey={focus.focus}
              mode={timeMode}
              onModeChange={setTimeMode}
            />
          ) : null}
          {model.sessionBuckets.length > 0 ? (
            <ContextLedger
              title={gt({ context: "context ledger group" })`Session`}
              buckets={model.sessionBuckets}
              sum={model.sessionSum}
              includeFooter={model.setupBuckets.length === 0}
              snapshot={snapshot}
              view={model}
              palette={palette}
              innerW={innerW}
              focus={focus}
              onOpenRaw={openRaw}
            />
          ) : null}
          {model.setupBuckets.length > 0 ? (
            <ContextLedger
              title={gt`Setup & rules`}
              buckets={model.setupBuckets}
              sum={model.setupSum}
              includeFooter
              snapshot={snapshot}
              view={model}
              palette={palette}
              innerW={innerW}
              focus={focus}
              onOpenRaw={openRaw}
            />
          ) : null}
        </>
      )}
      <ContextRawDialog
        open={raw.open}
        onOpenChange={(open) => setRaw((current) => ({ ...current, open }))}
        environmentId={threadRef.environmentId}
        threadId={threadRef.threadId}
        snapshot={snapshot}
        palette={palette}
        initialPartId={raw.partId}
        openRequest={raw.request}
      />
    </>
  );
}
