import type { Channel } from "@t3-projects/contracts";
import { useState } from "react";

import { closeProjects, electronChrome, embedded } from "./bridge.ts";
import { channelMenu, unarchiveChannel } from "./governance.tsx";
import { t, useI18n } from "./i18n/index.ts";
import { Icon, Wordmark } from "./icons.tsx";
import { MenuButton } from "./Menu.tsx";
import { type ProjectsState, store, useProjects } from "./store.ts";
import { toggleTheme } from "./theme.ts";
import { externalUrl, liveChannels, repoName } from "./view.ts";

export type ChannelSignal = { readonly tone: "warning" | "primary"; readonly label: string } | null;

export function channelSignal(channel: Channel, { activeId, seen }: ProjectsState): ChannelSignal {
  if (channel.needsAttention) return { tone: "warning", label: t("status.needs_you") };
  const unread =
    channel.hasUnreadDeliverable &&
    channel.id !== activeId &&
    channel.updatedAt > (seen[channel.id] ?? "");
  return unread ? { tone: "primary", label: t("channel.newDeliverable") } : null;
}

function BackButton() {
  const { t } = useI18n();
  const home = externalUrl(useProjects().health?.t3Origin ?? "");
  // The desktop shell draws its own back button above the frame.
  if (electronChrome || (!embedded && !home)) return null;
  return (
    <button
      type="button"
      className="btn ghost icon"
      aria-label={t("layout.backToT3")}
      onClick={() => {
        if (embedded) closeProjects();
        else if (home) location.assign(home);
      }}
    >
      <Icon name="arrow-left" />
    </button>
  );
}

function ChannelRow({ channel }: { readonly channel: Channel }) {
  const { t } = useI18n();
  const projects = useProjects();
  const signal = channelSignal(channel, projects);
  return (
    <li>
      <button
        type="button"
        className="chan"
        aria-current={channel.id === projects.activeId ? "true" : undefined}
        onClick={() => {
          store.selectChannel(channel.id);
          store.closeDialog();
        }}
      >
        <span className="cut">{channel.title}</span>
        <span className="grow" />
        <span className="repo cut">{repoName(channel)}</span>
        <i className={signal?.tone} />
        {signal && <span className="sr">{signal.label}</span>}
      </button>
      <MenuButton
        className="btn ghost tiny icon"
        label={t("common.labelled", { label: t("channel.moreActions"), value: channel.title })}
        disabled={projects.link !== "online"}
        items={channelMenu(channel)}
      >
        <Icon name="ellipsis" className="s" />
      </MenuButton>
    </li>
  );
}

function ArchivedChannels({ channels }: { readonly channels: readonly Channel[] }) {
  const { t } = useI18n();
  const offline = useProjects().link !== "online";
  const [open, setOpen] = useState(false);
  const count = <span className="n">{channels.length}</span>;
  return (
    <section className="gone">
      {channels.length === 0 ? (
        <div className="gone-head">
          {t("common.archived")}
          {count}
        </div>
      ) : (
        <button
          type="button"
          className="gone-head"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {t("common.archived")}
          {count}
          <Icon name="chevron-down" className="xs" />
        </button>
      )}
      {open &&
        channels.map((channel) => (
          <div key={channel.id} className="past">
            <span className="cut grow">{channel.title}</span>
            <button
              type="button"
              className="btn ghost tiny"
              disabled={offline}
              onClick={() => void unarchiveChannel(channel)}
            >
              {t("common.unarchive")}
            </button>
          </div>
        ))}
    </section>
  );
}

export function Rail() {
  const { t } = useI18n();
  const { channels } = useProjects();
  return (
    <>
      <header className="bar">
        <BackButton />
        <span className="brand grow">
          <Wordmark />
          <span>Projects</span>
        </span>
        <button
          type="button"
          className="btn ghost icon"
          aria-label={t("channel.new")}
          onClick={() => store.openDialog({ type: "create" })}
        >
          <Icon name="plus" />
        </button>
      </header>
      <nav className="scroll channels" aria-label="Channel">
        <ul>
          {liveChannels(channels).map((channel) => (
            <ChannelRow key={channel.id} channel={channel} />
          ))}
        </ul>
        {channels && (
          <ArchivedChannels channels={channels.filter((channel) => channel.archivedAt !== null)} />
        )}
      </nav>
      {!embedded && (
        <footer className="foot">
          <button
            type="button"
            className="btn ghost icon"
            aria-label={t("layout.toggleTheme")}
            onClick={toggleTheme}
          >
            <Icon name="sun" className="when-dark" />
            <Icon name="moon" className="when-light" />
          </button>
        </footer>
      )}
    </>
  );
}
