import type { ChannelStateSnapshot } from "@t3-projects/contracts";
import { type ReactNode, useState } from "react";

import { api } from "./api.ts";
import { CopyButton } from "./CopyButton.tsx";
import { togglePause } from "./governance.tsx";
import { useI18n } from "./i18n/index.ts";
import { Icon, type IconName } from "./icons.tsx";
import { QuestionPanel } from "./QuestionPanel.tsx";
import { store } from "./store.ts";
import { type BannerKind, currentFault, openQuestion } from "./view.ts";

const START_COMMAND = "pnpm --dir extensions/projects dev";

function Note({
  tone,
  icon,
  text,
  extra,
  children,
}: {
  readonly tone?: "warning" | "error";
  readonly icon: IconName;
  readonly text: string;
  readonly extra?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className={tone ? `banner ${tone}` : "banner"} role={tone ? "alert" : "status"}>
      <div className="note">
        <Icon name={icon} className="s" />
        <span className="text">{text}</span>
        {extra}
        <span className="acts">{children}</span>
      </div>
    </div>
  );
}

function ActionButton({
  label,
  disabled = false,
  run,
}: {
  readonly label: string;
  readonly disabled?: boolean;
  readonly run: () => Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="btn line tiny"
      disabled={busy || disabled}
      onClick={() => {
        setBusy(true);
        void run().finally(() => setBusy(false));
      }}
    >
      {label}
    </button>
  );
}

function Reconnect() {
  const { t } = useI18n();
  return (
    <button type="button" className="btn line tiny" onClick={store.reconnect}>
      {t("common.retry")}
    </button>
  );
}

/** Also stands alone when the service is gone before any Channel has loaded. */
export function OfflineBanner() {
  const { t } = useI18n();
  const copyLabel = t("common.labelled", {
    label: t("banner.copyCommand"),
    value: START_COMMAND,
  });
  return (
    <Note
      tone="warning"
      icon="unplug"
      text={t("common.serviceOffline")}
      extra={
        <CopyButton text={START_COMMAND} className="copy" label={copyLabel}>
          <span className="cut">{START_COMMAND}</span>
        </CopyButton>
      }
    >
      <Reconnect />
    </Note>
  );
}

export function Banner({
  state,
  kind,
}: {
  readonly state: ChannelStateSnapshot;
  readonly kind: BannerKind | null;
}) {
  const { t } = useI18n();
  const { channel } = state;
  const retry = () => store.run(channel.id, api.retryCoordinator(channel.id));

  switch (kind) {
    case "offline":
      return <OfflineBanner />;
    case "t3_offline":
      return (
        <Note tone="warning" icon="unplug" text={t("common.t3Offline")}>
          <Reconnect />
        </Note>
      );
    case "fault": {
      const text = currentFault(state)?.text ?? "";
      // The sidecar refuses a retry while paused, so continuing comes first.
      return channel.pausedAt ? (
        <Note tone="error" icon="circle-alert" text={t("banner.faultPaused", { error: text })}>
          <ActionButton key="resume" label={t("common.resume")} run={() => togglePause(channel)} />
        </Note>
      ) : (
        <Note tone="error" icon="circle-alert" text={text}>
          <ActionButton key="retry" label={t("common.retry")} run={retry} />
        </Note>
      );
    }
    case "paused": {
      const running = state.threads.filter((thread) => thread.activeWakeId !== null).length;
      return (
        <Note
          icon="pause"
          text={running > 0 ? t("banner.pausedRunning", { count: running }) : t("banner.paused")}
        >
          <ActionButton label={t("common.resume")} run={() => togglePause(channel)} />
        </Note>
      );
    }
    case "breaker":
      return (
        <Note tone="warning" icon="triangle-alert" text={t("banner.breaker")}>
          <ActionButton label={t("common.retry")} disabled={state.coordinatorRunning} run={retry} />
        </Note>
      );
    case "held":
      return (
        <Note icon="inbox" text={t("banner.held", { count: state.heldUpdatesCount })}>
          <ActionButton
            label={t("banner.reportNow")}
            disabled={state.coordinatorRunning}
            run={() => store.run(channel.id, api.flushHeld(channel.id))}
          />
        </Note>
      );
    case "question": {
      const decision = openQuestion(state)!;
      const thread = state.threads.find((entry) => entry.id === decision.threadId) ?? null;
      return (
        <div className="banner">
          <QuestionPanel key={decision.id} decision={decision} thread={thread} docked />
        </div>
      );
    }
    case null:
      return null;
  }
}
