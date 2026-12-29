import type { ReactNode } from "react";

import { type MessageKey, useI18n } from "./i18n/index.ts";
import { Icon, type IconName } from "./icons.tsx";
import { store, useProjects } from "./store.ts";

const ABILITIES: readonly (readonly [IconName, MessageKey])[] = [
  ["message-square", "empty.channels.fork"],
  ["folder-git-2", "empty.channels.share"],
  ["shield", "empty.channels.confirm"],
  ["file-text", "empty.channels.collect"],
];

export function NoChannels() {
  const { t } = useI18n();
  const offline = useProjects().link !== "online";
  return (
    <div className="land">
      <div className="stack" aria-hidden="true">
        <span className="tile">
          <Icon name="messages-square" />
        </span>
      </div>
      <h2>{t("empty.channels.title")}</h2>
      <p>{t("empty.channels.body")}</p>
      <ul>
        {ABILITIES.map(([icon, text]) => (
          <li key={icon}>
            <Icon name={icon} />
            <span>{t(text)}</span>
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="btn main md"
        disabled={offline}
        onClick={() => store.openDialog({ type: "create" })}
      >
        <Icon name="plus" />
        {t("channel.new")}
      </button>
    </div>
  );
}

function StateTile({
  icon,
  tone,
  children,
}: {
  readonly icon: IconName;
  readonly tone: string;
  readonly children: ReactNode;
}) {
  return (
    <span className="tile">
      <Icon name={icon} />
      <span className={`mini ${tone}`}>{children}</span>
    </span>
  );
}

export function NoThreads() {
  const { t } = useI18n();
  return (
    <div className="void">
      <div className="trio-tiles" aria-hidden="true">
        <StateTile icon="message-square" tone="success">
          <Icon name="check" />
        </StateTile>
        <StateTile icon="hand" tone="warning">
          <Icon name="pause" />
        </StateTile>
        <StateTile icon="git-branch" tone="primary">
          <i className="dot ring" />
        </StateTile>
      </div>
      <b>{t("empty.threads.title")}</b>
      <span>{t("empty.threads.body")}</span>
    </div>
  );
}

export function NoUsage({ missingTurns }: { readonly missingTurns: number }) {
  const { t } = useI18n();
  return (
    <div className="void">
      <span className="tile" aria-hidden="true">
        <Icon name="chart-no-axes-column" />
      </span>
      <b>{t("empty.usage.title")}</b>
      <span>
        {missingTurns > 0
          ? t("usage.missingTurns", { count: missingTurns })
          : t("empty.usage.body")}
      </span>
    </div>
  );
}
