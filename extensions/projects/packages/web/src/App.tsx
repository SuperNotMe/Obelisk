import type { Channel, ChannelStateSnapshot } from "@t3-projects/contracts";
import { type CSSProperties, type ReactNode, useEffect, useRef } from "react";

import { api } from "./api.ts";
import { OfflineBanner } from "./Banner.tsx";
import { closeProjects } from "./bridge.ts";
import { WIDE_PX } from "./columns.ts";
import { Conversation } from "./Conversation.tsx";
import { CreateChannelDialog } from "./CreateChannelDialog.tsx";
import { Dialog } from "./Dialog.tsx";
import { NoChannels } from "./EmptyStates.tsx";
import { FilePreview } from "./FilePreview.tsx";
import { useI18n } from "./i18n/index.ts";
import { Icon } from "./icons.tsx";
import { isPhone, layout, useColumns, useIsPhone } from "./layout.ts";
import { MenuButton } from "./Menu.tsx";
import { channelSignal, Rail } from "./Rail.tsx";
import { SettingsDialog } from "./SettingsDialog.tsx";
import { SidePanel, WaitingBadge } from "./SidePanel.tsx";
import { Splitter } from "./Splitter.tsx";
import { focusSoon, store, useProjects } from "./store.ts";
import { usePageVisible } from "./usePageVisible.ts";
import { escapeTarget, liveChannels, repoName, waitingCount } from "./view.ts";

const RETURN_DWELL_MS = 3_000;

function handleEscape(event: KeyboardEvent): void {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  const { file, threadId, tab, pane } = store.get();
  const focused = document.activeElement;
  const phonePanel = isPhone() && pane === "panel";
  const target = escapeTarget({
    composing: event.isComposing || event.keyCode === 229,
    overlay: document.querySelector("dialog[open], .menu:popover-open") !== null,
    file: file !== null,
    typing: focused?.matches("input, textarea") ?? false,
    threadVisible:
      threadId !== null && tab === "threads" && (isPhone() ? phonePanel : layout.fitted().side),
    phonePanel,
  });
  switch (target) {
    case "ignore":
      // The browser would otherwise close a dialog with the key that ends a composition.
      event.preventDefault();
      return;
    case "overlay":
      return;
    case "file":
      store.closeFile();
      return;
    case "field":
      (focused as HTMLElement).blur();
      return;
    case "thread":
      store.closeThread();
      return;
    case "panel":
      store.showSide(false);
      focusSoon("#show-side");
      return;
    case "app":
      closeProjects();
  }
}

function useReportReturn(channelId: string | null): void {
  const visible = usePageVisible();
  const online = useProjects().link === "online";
  useEffect(() => {
    if (!channelId || !visible || !online) return;
    const timer = window.setTimeout(() => {
      // Held updates stay behind their banner when this fails, so nothing is lost.
      api.presenceReturn(channelId).catch(() => {});
    }, RETURN_DWELL_MS);
    return () => window.clearTimeout(timer);
  }, [channelId, visible, online]);
}

function ChannelSwitch({ channel }: { readonly channel: Channel }) {
  const { t } = useI18n();
  const projects = useProjects();
  return (
    <MenuButton
      className="btn ghost switch lt-lg"
      label={t("channel.switch", { title: channel.title })}
      items={[
        ...liveChannels(projects.channels).map((entry) => ({
          label: entry.title,
          lead: <i className={`dot ${channelSignal(entry, projects)?.tone ?? ""}`} />,
          checked: entry.id === channel.id,
          run: () => store.selectChannel(entry.id),
        })),
        { separator: true },
        {
          label: t("channel.new"),
          lead: <Icon name="plus" />,
          run: () => store.openDialog({ type: "create" }),
        },
      ]}
    >
      <span className="cut">{channel.title}</span>
      <Icon name="chevron-down" className="s" />
    </MenuButton>
  );
}

function ChatBar({
  channel,
  state,
  sideVisible,
}: {
  readonly channel: Channel | null;
  readonly state: ChannelStateSnapshot | null;
  readonly sideVisible: boolean;
}) {
  const { t } = useI18n();
  const waiting = state ? waitingCount(state) : 0;
  return (
    <header className="bar">
      <button
        type="button"
        className="btn ghost icon lt-lg"
        aria-label={t("channel.list")}
        aria-haspopup="dialog"
        onClick={() => store.openDialog({ type: "channels" })}
      >
        <Icon name="panel-left" />
      </button>
      {channel && (
        <>
          <nav className="crumbs ge-lg" aria-label={t("layout.breadcrumb")}>
            <ol>
              <li>{repoName(channel)}</li>
              <li aria-hidden="true">/</li>
              <li className="cut" aria-current="page">
                <h1 className="cut">{channel.title}</h1>
              </li>
            </ol>
          </nav>
          <ChannelSwitch channel={channel} />
          <button
            type="button"
            className="btn ghost icon"
            aria-label={t("channel.settings")}
            onClick={() =>
              store.openDialog({ type: "settings", channelId: channel.id, focus: null })
            }
          >
            <Icon name="settings" />
          </button>
        </>
      )}
      <span className="grow" />
      {state && !sideVisible && (
        <button
          id="show-side"
          type="button"
          className="btn ghost icon wide"
          aria-label={
            waiting > 0
              ? `${t("layout.showSide")}, ${t("thread.waiting", { count: waiting })}`
              : t("layout.showSide")
          }
          onClick={() => {
            store.showSide(true);
            focusSoon('.side [role="tab"][aria-selected="true"]');
          }}
        >
          <Icon name="panel-right" />
          <WaitingBadge count={waiting} />
        </button>
      )}
    </header>
  );
}

/** Takes its panes as children so that dragging a splitter does not render them. */
function Shell({
  className,
  pane,
  children,
}: {
  readonly className: string;
  readonly pane: "chat" | "panel";
  readonly children: ReactNode;
}) {
  const { left, right } = useColumns();
  const style = { "--l": `${left}px`, "--r": `${right}px` } as CSSProperties;
  return (
    <div className={className} data-pane={pane} style={style}>
      {children}
    </div>
  );
}

function ToastRegion() {
  const { toast } = useProjects();
  const ref = useRef<HTMLDivElement>(null);
  // The top layer keeps it above an open dialog, and showing it again moves it back to the top.
  useEffect(() => {
    if (!toast) return;
    const element = ref.current;
    element?.showPopover();
    return () => element?.hidePopover();
  }, [toast]);
  return (
    <div ref={ref} className="toast" popover="manual" role="status">
      {toast && (
        <>
          <Icon
            name={toast.tone === "error" ? "circle-alert" : "circle-check"}
            className={toast.tone}
          />
          <b>{toast.text}</b>
        </>
      )}
    </div>
  );
}

function ChannelDrawer() {
  const { t } = useI18n();
  useEffect(() => {
    // The rail itself shows from this width on.
    const wide = window.matchMedia(`(min-width: ${WIDE_PX}px)`);
    wide.addEventListener("change", store.closeDialog);
    return () => wide.removeEventListener("change", store.closeDialog);
  }, []);
  return (
    <Dialog className="drawer" label={t("channel.list")} closeButton={false}>
      <div className="rail">
        <Rail />
      </div>
    </Dialog>
  );
}

function Dialogs() {
  const { dialog, channels } = useProjects();
  switch (dialog?.type) {
    case "channels":
      return <ChannelDrawer />;
    case "create":
      return <CreateChannelDialog />;
    case "settings": {
      const channel = channels?.find((entry) => entry.id === dialog.channelId);
      return channel ? (
        <SettingsDialog key={channel.id} channel={channel} focus={dialog.focus} />
      ) : null;
    }
    default:
      return null;
  }
}

export function App() {
  const { t } = useI18n();
  const { activeId, channels, states, link, file, pane } = useProjects();
  const { side } = useColumns();
  const phone = useIsPhone();
  const channel = channels?.find((entry) => entry.id === activeId) ?? null;
  const state = channel ? (states[channel.id] ?? null) : null;
  const sideVisible = state !== null && (phone ? pane === "panel" : side);

  useReportReturn(channel?.id ?? null);
  useEffect(() => {
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, []);

  const openKey = file && `${file.entry.message.id}/${file.entry.index}`;
  useEffect(() => {
    if (!openKey) return;
    // Phones and wider windows show different close buttons; focusing the hidden one does nothing.
    for (const button of document.querySelectorAll<HTMLElement>("[data-close-file]")) {
      button.focus();
    }
  }, [openKey]);

  const className = ["app", state ? "" : "bare", sideVisible ? "" : "closed", file ? "reading" : ""]
    .filter(Boolean)
    .join(" ");

  return (
    <Shell className={className} pane={state ? pane : "chat"}>
      <aside className="pane rail" aria-label="Channel">
        <Rail />
      </aside>
      <Splitter edge="left" />
      <main className="pane chat">
        <ChatBar channel={channel} state={state} sideVisible={sideVisible} />
        {state && <Conversation key={state.channel.id} state={state} />}
        {!state && (
          <div className="blank">
            {link === "offline" && <OfflineBanner />}
            {channels && !channel && <NoChannels />}
          </div>
        )}
      </main>
      <Splitter edge="right" />
      {/* An open file covers the panel, so the panel leaves and its thread stops counting as viewed. */}
      {sideVisible && !file && (
        <aside className="pane side" aria-label={t("layout.sidePanel")}>
          <SidePanel key={state.channel.id} state={state} />
        </aside>
      )}
      {state && file && (
        <section className="pane doc" aria-label={t("layout.filePreview")}>
          <FilePreview key={openKey} entry={file.entry} state={state} />
        </section>
      )}
      <ToastRegion />
      <Dialogs />
    </Shell>
  );
}
