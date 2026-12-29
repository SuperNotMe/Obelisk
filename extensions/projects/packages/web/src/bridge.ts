import { isProjectsBridgeMessage, type ProjectsBridgeMessage } from "@t3-projects/contracts";

import { loadLocale } from "./i18n/index.ts";
import { resolveInitialLocale } from "./i18n/locale.ts";
import { applyHostTheme, followSystemTheme } from "./theme.ts";

const HOST_THEME_WAIT_MS = 150;

export const embedded = window.parent !== window;
export const electronChrome = new URLSearchParams(location.search).get("chrome") === "electron";

function postToHost(message: ProjectsBridgeMessage): void {
  // The host origin varies (Electron scheme, dev port), and messages carry only thread ids.
  if (embedded) window.parent.postMessage(message, "*");
}

export const closeProjects = () => postToHost({ type: "t3-projects:close" });

export const openThreadInT3 = (t3ThreadId: string, projectId?: string) =>
  postToHost({ type: "t3-projects:open-thread", t3ThreadId, projectId });

function loadInitialLocale(): Promise<void> {
  const { locale, formattingLocale } = resolveInitialLocale(location.search, navigator.languages);
  return loadLocale(locale, formattingLocale);
}

function followHost(): Promise<void> {
  return new Promise((resolve) => {
    window.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (event.source !== window.parent) return;
      if (applyHostTheme(event.data)) resolve();
      else if (isProjectsBridgeMessage(event.data) && event.data.type === "t3-projects:locale") {
        void loadLocale(event.data.locale, event.data.formattingLocale);
      }
    });
    window.setTimeout(resolve, HOST_THEME_WAIT_MS);
    postToHost({ type: "t3-projects:ready" });
  });
}

/** Resolves once the palette and the language are applied, so the first paint flashes neither. */
export async function startBridge(): Promise<void> {
  const localized = loadInitialLocale();
  if (embedded) {
    await Promise.all([localized, followHost()]);
    return;
  }
  followSystemTheme();
  window.addEventListener("languagechange", () => void loadInitialLocale());
  await localized;
}
