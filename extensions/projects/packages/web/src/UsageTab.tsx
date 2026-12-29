/* oxlint-disable t3code/no-native-title-tooltip -- standalone web package without shadcn tooltip primitives */
import type { ChannelUsageResponse, ChannelUsageRow } from "@t3-projects/contracts";
import { type CSSProperties, useEffect, useState } from "react";

import { api, errorText } from "./api.ts";
import { NoUsage } from "./EmptyStates.tsx";
import { useI18n } from "./i18n/index.ts";
import { store } from "./store.ts";
import { formatCount, formatShare, usageSegments } from "./view.ts";

const inkStyle = (ink: number): CSSProperties =>
  ({
    "--c": `color-mix(in oklab, var(--foreground) ${ink}%, var(--background))`,
  }) as CSSProperties;

function UsageRow({
  row,
  onOpen,
}: {
  readonly row: ChannelUsageRow;
  readonly onOpen: (() => void) | null;
}) {
  const { t } = useI18n();
  const outputs = row.outputs.join(t("common.listSeparator"));
  return (
    <tr className={onOpen ? "open" : undefined} onClick={onOpen ?? undefined}>
      <td>{onOpen ? <button type="button">{row.title}</button> : row.title}</td>
      <td title={outputs}>{outputs || "—"}</td>
      <td>{formatCount(row.tokens)}</td>
      <td>{formatShare(row.share)}</td>
    </tr>
  );
}

function UsageTabBody({
  channelId,
  onRetry,
}: {
  readonly channelId: string;
  readonly onRetry: () => void;
}) {
  const { t } = useI18n();
  const [usage, setUsage] = useState<ChannelUsageResponse | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    const request = new AbortController();
    api.usage(channelId, request.signal).then(setUsage, (cause: unknown) => {
      if (!request.signal.aborted) setError(cause);
    });
    return () => request.abort();
  }, [channelId]);

  if (error !== null) {
    return (
      <div className="void" role="alert">
        <b>{t("usage.failed")}</b>
        <span>{errorText(error)}</span>
        <button type="button" className="btn line" onClick={onRetry}>
          {t("common.retry")}
        </button>
      </div>
    );
  }
  if (!usage) {
    return (
      <div className="void" role="status">
        {t("common.loading")}
      </div>
    );
  }
  const { totalTokens: total } = usage;
  if (usage.breakdown.mode === "none" || total === 0) {
    return <NoUsage missingTurns={usage.missingTurns} />;
  }

  const segments = usageSegments(usage.breakdown);
  const openThread = (threadId: string) => {
    store.closeDialog();
    store.selectChannel(channelId);
    store.openThread(threadId);
  };
  return (
    <>
      <div className="total">
        <span>{t("usage.total")}</span>
        <span>
          {usage.missingTurns > 0 && (
            <small>{t("usage.missingTurns", { count: usage.missingTurns })}</small>
          )}
          {t(usage.isAtLeast ? "usage.tokensAtLeast" : "usage.tokens", {
            value: formatCount(total),
          })}
        </span>
      </div>
      <div className="ubar" aria-hidden="true">
        {segments
          .filter((segment) => segment.tokens > 0)
          .map((segment) => (
            <i
              key={segment.label}
              style={{ ...inkStyle(segment.ink), flexGrow: segment.tokens / total }}
              title={`${segment.label} · ${formatCount(segment.tokens)} · ${formatShare(segment.tokens / total)}`}
            />
          ))}
      </div>
      <ul className="legend">
        {segments.map((segment) => (
          <li key={segment.label}>
            <i style={inkStyle(segment.ink)} />
            {segment.label}
            <b>{formatCount(segment.tokens)}</b>
            <span className="sr">{formatShare(segment.tokens / total)}</span>
          </li>
        ))}
      </ul>
      <table className="utab">
        <thead>
          <tr>
            <th>{t("usage.thread")}</th>
            <th>{t("context.deliverables")}</th>
            <th>{t("usage.tokensColumn")}</th>
            <th>{t("usage.share")}</th>
          </tr>
        </thead>
        <tbody>
          {usage.rows.map((row) => {
            const { kind, threadId } = row;
            return (
              <UsageRow
                key={threadId ?? kind}
                row={row}
                onOpen={kind === "thread" && threadId ? () => openThread(threadId) : null}
              />
            );
          })}
        </tbody>
      </table>
      <p className="fine">{t("usage.footnote")}</p>
    </>
  );
}

export function UsageTab({ channelId }: { readonly channelId: string }) {
  const [attempt, setAttempt] = useState(0);
  return (
    <UsageTabBody
      key={`${channelId}:${attempt}`}
      channelId={channelId}
      onRetry={() => setAttempt((count) => count + 1)}
    />
  );
}
