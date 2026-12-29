/* oxlint-disable t3code/no-native-title-tooltip -- standalone web package without shadcn tooltip primitives */
import type { ChannelStateSnapshot, ManagedThread, ThreadActionKind } from "@t3-projects/contracts";
import { useEffect, useState } from "react";

import { api } from "./api.ts";
import { embedded, openThreadInT3 } from "./bridge.ts";
import { Composer } from "./Composer.tsx";
import { DecisionCard } from "./DecisionCard.tsx";
import { type MessageKey, useI18n } from "./i18n/index.ts";
import { Icon, type IconName } from "./icons.tsx";
import { Message } from "./Message.tsx";
import { Outputs } from "./Outputs.tsx";
import { StatusDot, statusTone } from "./StatusDot.tsx";
import { focusSoon, store, useProjects } from "./store.ts";
import { usePageVisible } from "./usePageVisible.ts";
import { useStickToEnd } from "./useStickToEnd.ts";
import {
  buildTimeline,
  modelLabel,
  readKey,
  stageOf,
  statusLabel,
  systemText,
  uniqueOutputs,
} from "./view.ts";

const ACTIONS: Readonly<
  Record<ThreadActionKind, { readonly label: MessageKey; readonly icon: IconName }>
> = {
  stop: { label: "thread.stop", icon: "square" },
  retry: { label: "common.retry", icon: "rotate-ccw" },
  archive: { label: "common.archive", icon: "archive" },
  unarchive: { label: "common.unarchive", icon: "archive-restore" },
};

function availableActions(thread: ManagedThread, waiting: boolean): readonly ThreadActionKind[] {
  if (thread.archivedAt) return ["unarchive"];
  if (thread.status === "working") return ["stop", "archive"];
  // A thread that waits for an answer continues from the card, not from a retry.
  const retryable = thread.status === "needs_you" && (thread.lastError !== null || !waiting);
  return retryable ? ["retry", "archive"] : ["archive"];
}

function useReportViewing(channelId: string, threadId: string): void {
  const viewing = usePageVisible();
  const online = useProjects().link === "online";
  useEffect(() => {
    if (!viewing || !online) return;
    const report = (value: boolean) => {
      // Only tunes how much the Coordinator repeats, so a lost report needs no message.
      api.setThreadViewing(channelId, threadId, value).catch(() => {});
    };
    const leave = () => report(false);
    report(true);
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, [channelId, threadId, viewing, online]);
}

function Checklist({ thread }: { readonly thread: ManagedThread }) {
  const { t } = useI18n();
  if (thread.checklist.length === 0) return null;
  return (
    <div className="steps">
      <div className="sh">
        <span>{t("thread.progress")}</span>
        <span>
          {thread.checklist.filter((item) => item.done).length}/{thread.checklist.length}
        </span>
      </div>
      <ul>
        {thread.checklist.map((item) => (
          <li key={item.id} className={item.done ? "on" : undefined}>
            <i>{item.done && <Icon name="check" className="s" />}</i>
            <span>{item.text}</span>
            {item.done && <span className="sr">, {t("thread.itemDone")}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Mount only while it is on screen: mounting is what reports the thread as being viewed. */
export function ThreadDetail({
  state,
  thread,
}: {
  readonly state: ChannelStateSnapshot;
  readonly thread: ManagedThread;
}) {
  const { t } = useI18n();
  const { link, health, meta } = useProjects();
  const visible = usePageVisible();
  const [busy, setBusy] = useState(false);
  const { ref, follow, onScroll } = useStickToEnd(false);
  const channelId = state.channel.id;
  useReportViewing(channelId, thread.id);

  const unreadKey = readKey(state, thread.id);
  useEffect(() => {
    if (visible && unreadKey) store.markThreadRead(channelId, thread.id);
  }, [channelId, thread.id, unreadKey, visible]);

  const messages = state.threadMessagesByThreadId[thread.id] ?? [];
  const decisions = state.decisions.filter((decision) => decision.threadId === thread.id);
  const waiting = decisions.some((decision) => decision.status === "open");
  const reachable = link === "online" && health?.t3Connected === true;
  const stage = stageOf(thread);

  const act = async (action: ThreadActionKind) => {
    setBusy(true);
    await store.run(channelId, api.threadAction(channelId, thread.id, action));
    setBusy(false);
  };
  const reopen = async () => {
    // A finished thread reopens with the next message, so it only needs the field.
    if (thread.archivedAt) await act("unarchive");
    focusSoon("#thread-composer");
  };

  return (
    <>
      <div className="here">
        <button
          id="thread-back"
          type="button"
          className="btn ghost tiny icon"
          aria-label={t("thread.backToList")}
          onClick={store.closeThread}
        >
          <Icon name="chevron-left" />
        </button>
        <h2 className="cut" title={thread.title}>
          {thread.title}
        </h2>
        {availableActions(thread, waiting).map((action) => {
          // The sidecar refuses a retry while the Channel is paused.
          const blocked = action === "retry" && state.channel.pausedAt !== null;
          const label = t(blocked ? "thread.retryBlocked" : ACTIONS[action].label);
          return (
            // A disabled button takes no pointer, so the hint sits around it.
            <span key={action} title={label}>
              <button
                type="button"
                className="btn ghost tiny icon"
                aria-label={label}
                disabled={busy || !reachable || blocked}
                onClick={() => void act(action)}
              >
                <Icon name={ACTIONS[action].icon} className="s" />
              </button>
            </span>
          );
        })}
      </div>
      <div className="scroll" ref={ref} onScroll={onScroll}>
        <div className="detail">
          <div className="between">
            <span className={`badge ${statusTone(stage)}`}>
              <StatusDot status={stage} />
              {thread.archivedAt ? t("common.archived") : statusLabel(stage)}
            </span>
            {embedded && (
              <button
                type="button"
                className="btn soft tiny"
                onClick={() => openThreadInT3(thread.t3ThreadId, state.channel.targetT3ProjectId)}
              >
                {t("common.openInT3")}
                <Icon name="arrow-up-right" className="s" />
              </button>
            )}
          </div>
          <div className="facts">
            <span className="fact" title={t("thread.createdModel")}>
              <span className="cut">{modelLabel(meta, thread.modelSelection)}</span>
            </span>
            {thread.branch && (
              <span className="fact b" title={thread.branch}>
                <Icon name="git-branch" className="xs" />
                <span className="cut">{thread.branch}</span>
              </span>
            )}
          </div>
          {stage === "needs_you" && thread.lastError && (
            <p className="fail">{systemText(thread.lastError)}</p>
          )}
          {thread.originalUserIntents.map((intent) => (
            <blockquote key={intent.messageId} className="quote">
              {intent.content}
            </blockquote>
          ))}
          <Checklist thread={thread} />
          <Outputs entries={uniqueOutputs(messages)} state={state} />
          {(messages.length > 0 || decisions.length > 0) && <div className="rule" />}
          {buildTimeline(messages, decisions).map((item) =>
            item.type === "decision" ? (
              <DecisionCard key={item.decision.id} decision={item.decision} thread={null} />
            ) : (
              <Message key={item.message.id} message={item.message} state={state} />
            ),
          )}
        </div>
      </div>
      <div className="reply">
        {stage === "done" && (
          <div className="banner">
            <div className="note">
              <span className="text">
                {t(thread.archivedAt ? "thread.archivedNote" : "thread.doneNote")}
              </span>
              <span className="acts">
                <button
                  type="button"
                  className="btn line tiny"
                  disabled={busy || (thread.archivedAt !== null && !reachable)}
                  onClick={() => void reopen()}
                >
                  {t("thread.reopen")}
                </button>
              </span>
            </div>
          </div>
        )}
        <Composer
          id="thread-composer"
          draftKey={thread.id}
          label={t("composer.toThread")}
          meta={state.channel.pausedAt ? t("common.queuedHint") : ""}
          onSend={(text) => {
            follow();
            return store.run(channelId, api.sendToThread(channelId, thread.id, text));
          }}
        />
      </div>
    </>
  );
}
