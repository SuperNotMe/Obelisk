import type { ChannelStateSnapshot, ManagedThread, ThreadStatus } from "@t3-projects/contracts";
import { useState } from "react";

import { ContextTab } from "./ContextTab.tsx";
import { NoThreads } from "./EmptyStates.tsx";
import { useI18n } from "./i18n/index.ts";
import { Icon } from "./icons.tsx";
import { StatusDot } from "./StatusDot.tsx";
import { focusSoon, store, useProjects } from "./store.ts";
import { Tabs } from "./Tabs.tsx";
import { ThreadDetail } from "./ThreadDetail.tsx";
import {
  isUnread,
  pullRequestLabel,
  readKey,
  stageOf,
  statusLabel,
  systemText,
  waitingCount,
} from "./view.ts";

const ORDER: readonly ThreadStatus[] = ["needs_you", "ready", "working", "done"];
const SEARCH_FROM = 8;

export function WaitingBadge({ count }: { readonly count: number }) {
  const { t } = useI18n();
  if (count === 0) return null;
  return (
    <span className="count">
      <span aria-hidden="true">{count}</span>
      <span className="sr">{t("thread.waiting", { count })}</span>
    </span>
  );
}

function ThreadRow({
  thread,
  unread,
}: {
  readonly thread: ManagedThread;
  readonly unread: boolean;
}) {
  const { t } = useI18n();
  const failed = stageOf(thread) === "needs_you" ? thread.lastError : null;
  return (
    <button
      type="button"
      className="row"
      data-thread={thread.id}
      onClick={() => store.openThread(thread.id)}
    >
      <span className="top">
        <span className="cut">{thread.title}</span>
        {thread.activePrRef && <span className="pr">{pullRequestLabel(thread.activePrRef)}</span>}
        {unread && (
          <>
            <i className="dot blue" />
            <span className="sr">{t("thread.unread")}</span>
          </>
        )}
      </span>
      <span className={failed ? "sub cut fail" : "sub cut"}>
        {thread.archivedAt ? t("common.archived") : systemText(failed ?? thread.summaryLine)}
      </span>
    </button>
  );
}

function ThreadList({ state }: { readonly state: ChannelStateSnapshot }) {
  const { t } = useI18n();
  const { read } = useProjects();
  const [doneOpen, setDoneOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const searchable = state.threads.length >= SEARCH_FROM;
  const query = searchable ? typed.trim().toLowerCase() : "";
  const found = state.threads.filter((thread) =>
    `${thread.title} ${pullRequestLabel(thread.activePrRef ?? "")}`.toLowerCase().includes(query),
  );

  return (
    <>
      {searchable && (
        <div className="find">
          <input
            className="field"
            aria-label={t("thread.search")}
            placeholder={t("thread.search")}
            autoComplete="off"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
          />
        </div>
      )}
      <div className="scroll">
        {state.threads.length === 0 && <NoThreads />}
        {state.threads.length > 0 && found.length === 0 && (
          <p className="none">{t("thread.noMatch")}</p>
        )}
        {ORDER.map((status) => {
          const threads = found.filter((thread) => stageOf(thread) === status);
          if (threads.length === 0) return null;
          // A search shows every match, folded group or not.
          const foldable = status === "done" && !query;
          const label = (
            <>
              <StatusDot status={status} />
              {statusLabel(status)}
              <span className="n">{threads.length}</span>
            </>
          );
          return (
            <section key={status} className="grp">
              <h3>
                {foldable ? (
                  <button
                    type="button"
                    className="ghead"
                    aria-expanded={doneOpen}
                    onClick={() => setDoneOpen(!doneOpen)}
                  >
                    {label}
                    <Icon name="chevron-right" className="s" />
                  </button>
                ) : (
                  <span className="ghead">{label}</span>
                )}
              </h3>
              {(!foldable || doneOpen) &&
                threads.map((thread) => (
                  <ThreadRow
                    key={thread.id}
                    thread={thread}
                    unread={isUnread(readKey(state, thread.id), read[thread.id])}
                  />
                ))}
            </section>
          );
        })}
      </div>
    </>
  );
}

export function SidePanel({ state }: { readonly state: ChannelStateSnapshot }) {
  const { t } = useI18n();
  const { tab, threadId } = useProjects();
  const thread = state.threads.find((entry) => entry.id === threadId) ?? null;
  const hide = () => {
    store.showSide(false);
    focusSoon("#show-side");
  };
  return (
    <>
      <header className="bar">
        <button
          type="button"
          className="btn ghost icon lt-sm"
          aria-label={t("layout.backToChat")}
          onClick={hide}
        >
          <Icon name="arrow-left" />
        </button>
        <Tabs
          tabs={[
            {
              id: "threads",
              label: t("thread.threads"),
              extra: <WaitingBadge count={waitingCount(state)} />,
            },
            { id: "context", label: t("thread.context") },
          ]}
          selected={tab}
          onSelect={(next) => {
            if (next === "threads" && tab === "threads" && thread) store.closeThread();
            else store.selectTab(next);
          }}
        />
        <span className="grow" />
        <button
          type="button"
          className="btn ghost icon ge-sm"
          aria-label={t("layout.hideSide")}
          onClick={hide}
        >
          <Icon name="panel-right" />
        </button>
      </header>
      <div className="tabpanel" role="tabpanel">
        {tab === "context" ? (
          <ContextTab state={state} />
        ) : thread ? (
          <ThreadDetail key={thread.id} state={state} thread={thread} />
        ) : (
          <ThreadList state={state} />
        )}
      </div>
    </>
  );
}
