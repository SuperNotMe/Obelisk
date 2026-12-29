import { useNavigate, useRouter } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT, useLocale } from "gt-react";
import { ArrowLeftIcon, LayersIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { isElectron } from "~/env";
import { isLoopbackHostname } from "~/environments/primary/target";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { getThemeColorVariable, THEME_COLOR_ROLES } from "~/themePalette";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { isSidebarUtilityPage } from "../sidebar/mainAppLocation";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

const DEFAULT_SIDECAR_ORIGIN = "http://127.0.0.1:43118";
const SIDECAR_URL_KEY = "t3_projects_sidecar_url";

// Crossing the mobile breakpoint remounts the sidebar, so the open state outlives an entry.
let overlayOpen = false;
const entries = new Map<object, () => void>();

function notifyEntries() {
  for (const listener of entries.values()) listener();
}

function setOverlayOpen(open: boolean) {
  overlayOpen = open;
  notifyEntries();
}

const closeOverlay = () => setOverlayOpen(false);

/** Of the mounted entries, only the first presents the overlay. */
function createOverlayEntry(isEntryHidden: () => boolean) {
  const entry = {
    subscribe: (listener: () => void) => {
      entries.set(entry, listener);
      return () => {
        entries.delete(entry);
        // These pages have no entry, and the overlay must not reappear on the way back.
        if (isEntryHidden()) overlayOpen = false;
        notifyEntries();
      };
    },
    isPresenting: () => overlayOpen && entries.keys().next().value === entry,
  };
  return entry;
}

function holdFocus(dialog: HTMLDivElement) {
  const previous = document.activeElement;
  dialog.focus();
  return () => {
    if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
  };
}

function readSidecarOrigin(): string {
  const url = URL.parse(localStorage.getItem(SIDECAR_URL_KEY) ?? "");
  return url?.protocol === "http:" && isLoopbackHostname(url.hostname)
    ? url.origin
    : DEFAULT_SIDECAR_ORIGIN;
}

const readTheme = () =>
  document.documentElement.classList.contains("dark") ? ("dark" as const) : ("light" as const);

function readThemeMessage() {
  const { dataset, style } = document.documentElement;
  const themeVars = Object.fromEntries(
    THEME_COLOR_ROLES.map(getThemeColorVariable)
      .map((name) => [name, style.getPropertyValue(name).trim()])
      .filter(([, value]) => value),
  );
  return {
    type: "t3-projects:theme",
    theme: readTheme(),
    ...(dataset.themeId ? { themeId: dataset.themeId } : {}),
    ...(Object.keys(themeVars).length > 0 ? { themeVars } : {}),
  };
}

const localeMessage = (locale: string, formattingLocale: string | undefined) => ({
  type: "t3-projects:locale",
  locale,
  ...(formattingLocale ? { formattingLocale } : {}),
});

function readBridgeMessage(data: unknown): { type: string; t3ThreadId?: string } | null {
  if (typeof data !== "object" || data === null || !("type" in data)) return null;
  if (typeof data.type !== "string") return null;
  const t3ThreadId =
    "t3ThreadId" in data && typeof data.t3ThreadId === "string" ? data.t3ThreadId.trim() : "";
  return { type: data.type, ...(t3ThreadId ? { t3ThreadId } : {}) };
}

export function ProjectsSidebarEntry({ onOpen }: { onOpen: () => void }) {
  const gt = useGT();
  const router = useRouter();
  const [entry] = useState(() =>
    createOverlayEntry(() => isSidebarUtilityPage(router.state.location.pathname)),
  );
  const presenting = useSyncExternalStore(entry.subscribe, entry.isPresenting);
  // The sidecar listens on this machine only, so a remote browser cannot reach it.
  if (!isElectron && !isLoopbackHostname(window.location.hostname)) return null;

  return (
    <SidebarMenuItem className="min-w-0 *:max-w-full">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            aria-label={gt`Projects`}
            onClick={() => {
              onOpen();
              setOverlayOpen(true);
            }}
            size="icon"
          >
            <LayersIcon />
          </SidebarMenuButton>
        }
        label={gt`Projects`}
      />
      {presenting ? createPortal(<ProjectsOverlay />, document.body) : null}
    </SidebarMenuItem>
  );
}

function ProjectsOverlay() {
  const gt = useGT();
  const navigate = useNavigate();
  const environmentId = usePrimaryEnvironmentId();
  const locale = useLocale();
  const formattingLocale = useFormattingLocale();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [iframeReady, setIframeReady] = useState(false);
  const [loadCount, setLoadCount] = useState(0);
  const [{ origin, src }] = useState(() => {
    const sidecarOrigin = readSidecarOrigin();
    const chrome = isElectron ? "electron" : "web";
    const region = formattingLocale
      ? `&formattingLocale=${encodeURIComponent(formattingLocale)}`
      : "";
    return {
      origin: sidecarOrigin,
      src: `${sidecarOrigin}/?embedded=1&chrome=${chrome}&theme=${readTheme()}&locale=${encodeURIComponent(locale)}${region}`,
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to messages from the cross-origin iframe
  useEffect(() => {
    const handleMessage = (event: MessageEvent<unknown>) => {
      const frame = iframeRef.current?.contentWindow;
      if (event.origin !== origin || !frame || event.source !== frame) return;
      const message = readBridgeMessage(event.data);
      if (message?.type === "t3-projects:ready") {
        setIframeReady(true);
        frame.postMessage(readThemeMessage(), origin);
        frame.postMessage(localeMessage(locale, formattingLocale), origin);
        iframeRef.current?.focus();
      } else if (message?.type === "t3-projects:close") {
        closeOverlay();
      } else if (message?.type === "t3-projects:open-thread" && message.t3ThreadId) {
        if (environmentId === null) return;
        closeOverlay();
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(
            scopeThreadRef(environmentId, ThreadId.make(message.t3ThreadId)),
          ),
        });
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [environmentId, formattingLocale, locale, navigate, origin]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the document theme into the cross-origin iframe
  useEffect(() => {
    const observer = new MutationObserver(() => {
      iframeRef.current?.contentWindow?.postMessage(readThemeMessage(), origin);
    });
    observer.observe(document.documentElement, {
      attributeFilter: ["class", "style", "data-theme-id"],
    });
    return () => observer.disconnect();
  }, [origin]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the active language into the cross-origin iframe
  useEffect(() => {
    // Until the frame is ready it still has another origin, and `ready` sends the language itself.
    if (!iframeReady) return;
    iframeRef.current?.contentWindow?.postMessage(localeMessage(locale, formattingLocale), origin);
  }, [formattingLocale, iframeReady, locale, origin]);

  const reload = () => {
    setIframeReady(false);
    setLoadCount((count) => count + 1);
  };
  const controls = (
    <>
      <Button onClick={closeOverlay} size="sm" variant="ghost">
        <ArrowLeftIcon />
        {gt`Back`}
      </Button>
      {iframeReady ? null : (
        <span className="transition-opacity delay-300 starting:opacity-0">
          <Button onClick={reload} size="sm" variant="ghost">
            {gt`Reload`}
          </Button>
        </span>
      )}
    </>
  );

  return (
    <div
      aria-label={gt`Projects`}
      aria-modal="true"
      className="fixed inset-0 z-[140] flex flex-col bg-background outline-none"
      onKeyDown={(event) => {
        if (event.key === "Escape") closeOverlay();
      }}
      ref={holdFocus}
      role="dialog"
      tabIndex={-1}
    >
      {isElectron ? (
        <div className="drag-region flex h-[var(--workspace-topbar-height)] shrink-0 items-center border-b border-border bg-background pr-3 pl-(--workspace-controls-left)">
          {controls}
        </div>
      ) : iframeReady ? null : (
        <div className="absolute top-3 left-3 z-10 flex items-center rounded-lg border border-border bg-background transition-opacity delay-300 starting:opacity-0">
          {controls}
        </div>
      )}
      <iframe
        className="min-h-0 w-full flex-1 border-0"
        key={loadCount}
        ref={iframeRef}
        // oxlint-disable-next-line react/iframe-missing-sandbox -- cross-origin, so allow-same-origin only gives the sidecar its own storage and API
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
        src={src}
        title={gt`Projects`}
      />
    </div>
  );
}
