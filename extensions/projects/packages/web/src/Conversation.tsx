/* oxlint-disable effecttsgo/global-date -- standalone browser app without an Effect runtime */
import type { ChannelStateSnapshot } from "@t3-projects/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { api } from "./api.ts";
import { Banner } from "./Banner.tsx";
import { WIDE_PX } from "./columns.ts";
import { Composer } from "./Composer.tsx";
import { DecisionCard } from "./DecisionCard.tsx";
import { useI18n } from "./i18n/index.ts";
import { Icon } from "./icons.tsx";
import { Message } from "./Message.tsx";
import { RUNTIME_MODES } from "./runtimeModes.ts";
import { store, useProjects } from "./store.ts";
import { usePageVisible } from "./usePageVisible.ts";
import { useStickToEnd } from "./useStickToEnd.ts";
import {
  bannerKind,
  buildTimeline,
  currentFault,
  dockedQuestion,
  elapsedSeconds,
  formatDay,
  isBreakerText,
  isUntouched,
  modelLabel,
  repoName,
  type TimelineItem,
} from "./view.ts";

const DOCK_GAP_PX = 20;

const itemId = (item: TimelineItem) =>
  item.type === "message" ? item.message.id : item.decision.id;

function Running({ startedAt }: { readonly startedAt: string | null }) {
  const { t } = useI18n();
  const visible = usePageVisible();
  const { link } = useProjects();
  const ticking = visible && link === "online" && startedAt !== null;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    const tick = () => setNow(Date.now());
    const immediate = window.setTimeout(tick, 0);
    const timer = window.setInterval(tick, 1_000);
    return () => {
      window.clearTimeout(immediate);
      window.clearInterval(timer);
    };
  }, [ticking]);
  return (
    <p className="busy">
      <i className="dot primary ring" />
      <span>
        {t("conversation.coordinating")}
        {startedAt && <span aria-hidden="true"> · {elapsedSeconds(startedAt, now)}s</span>}
      </span>
    </p>
  );
}

/** Drawn by the client only: never stored, never sent to a model. */
function Opening({ state }: { readonly state: ChannelStateSnapshot }) {
  const { t } = useI18n();
  const [now] = useState(() => new Date());
  const { channel } = state;
  const [before, after] = t("conversation.openingSettings").split("{settings}");
  return (
    <>
      <div className="day">{formatDay(channel.createdAt, now)}</div>
      <div className="md">
        <p>{t("conversation.opening", { title: channel.title, repo: repoName(channel) })}</p>
        <p>
          {before}
          <button
            type="button"
            className="gear"
            onClick={() =>
              store.openDialog({ type: "settings", channelId: channel.id, focus: "instructions" })
            }
          >
            <Icon name="settings" className="s" />
            <span>{t("channel.settings")}</span>
          </button>
          {after}
        </p>
      </div>
    </>
  );
}

export function Conversation({ state }: { readonly state: ChannelStateSnapshot }) {
  const { t } = useI18n();
  const { channel } = state;
  const { meta, link, health } = useProjects();
  const { ref, settle, follow, onScroll } = useStickToEnd(true);
  const dock = useRef<HTMLDivElement>(null);
  const lane = useRef<HTMLDivElement>(null);
  const timeline = buildTimeline(state.channelMessages, state.decisions);
  const [initial] = useState(() => new Set(timeline.map(itemId)));
  const fault = currentFault(state);
  const banner = bannerKind(state, link !== "offline", health?.t3Connected !== false);
  const docked = dockedQuestion(state, banner);

  // The dock floats over the stream, which pads its end by the dock's height.
  useLayoutEffect(() => {
    const element = dock.current!;
    const observer = new ResizeObserver(() => {
      if (!element.offsetHeight) return;
      element.parentElement!.style.setProperty("--dock", `${element.offsetHeight + DOCK_GAP_PX}px`);
      settle();
    });
    observer.observe(element);
    // File cards grow when their excerpt arrives, which renders only the card.
    observer.observe(lane.current!);
    return () => observer.disconnect();
  }, [settle]);

  return (
    <>
      <div
        ref={ref}
        className="scroll stream"
        role="log"
        aria-label={t("conversation.label")}
        tabIndex={-1}
        onScroll={onScroll}
      >
        <div ref={lane} className="lane">
          {isUntouched(state) && <Opening state={state} />}
          {timeline.map((item) => {
            const arrived = !initial.has(itemId(item));
            if (item.type === "decision") {
              const { decision } = item;
              const thread = state.threads.find((entry) => entry.id === decision.threadId) ?? null;
              if (decision.id === docked?.id) return null;
              return (
                <DecisionCard
                  key={decision.id}
                  decision={decision}
                  thread={thread}
                  arrived={arrived}
                />
              );
            }
            const { message } = item;
            // The banner carries a current failure, so the stream does not repeat it.
            if (message.id === fault?.messageId) return null;
            if (state.circuitBreakerTripped && isBreakerText(message.content)) return null;
            return <Message key={message.id} message={message} state={state} arrived={arrived} />;
          })}
          {state.coordinatorRunning && (
            <Running key={state.activeWakeStartedAt} startedAt={state.activeWakeStartedAt} />
          )}
        </div>
      </div>
      <div ref={dock} className="dock">
        <Banner state={state} kind={banner} />
        <Composer
          id="channel-composer"
          draftKey={channel.id}
          label={t("composer.toCoordinator")}
          meta={[
            modelLabel(meta, channel.coordinatorModelSelection),
            t(RUNTIME_MODES[channel.defaultRuntimeMode].label),
            ...(channel.pausedAt ? [t("common.queuedHint")] : []),
          ].join(" · ")}
          onSend={async (text) => {
            follow();
            const sent = await store.run(channel.id, api.sendToChannel(channel.id, text));
            // Below this width an open file covers the conversation.
            if (sent && store.get().file && window.innerWidth < WIDE_PX) {
              store.toast(t("composer.sent"), "success");
            }
            return sent;
          }}
        />
      </div>
    </>
  );
}
