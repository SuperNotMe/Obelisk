import { APP_THEME_VAR_NAMES, type ProjectsBridgeTheme } from "@t3-projects/contracts";

import { pickThemeVars } from "./themeVars.ts";

const STORAGE_KEY = "t3-projects:theme";
const root = document.documentElement;
const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
const systemTheme = (): ProjectsBridgeTheme => (systemDark.matches ? "dark" : "light");

/** Applies a host theme message. Returns false when the data is not one. */
export function applyHostTheme(data: unknown): boolean {
  if (typeof data !== "object" || data === null) return false;
  const message = data as Record<string, unknown>;
  if (message.type !== "t3-projects:theme") return false;
  if (message.theme !== "light" && message.theme !== "dark") return false;

  root.dataset.theme = message.theme;
  const vars = pickThemeVars(message.themeVars, (value) => CSS.supports("color", value));
  for (const name of APP_THEME_VAR_NAMES) {
    const value = vars.get(name);
    if (value) root.style.setProperty(name, value);
    else root.style.removeProperty(name);
  }
  if (typeof message.themeId === "string" && vars.size > 0) root.dataset.themeId = message.themeId;
  else delete root.dataset.themeId;
  return true;
}

/** Follows the system until the user picks the other theme. */
export function followSystemTheme(): void {
  systemDark.addEventListener("change", () => {
    if (!localStorage.getItem(STORAGE_KEY)) root.dataset.theme = systemTheme();
  });
}

export function toggleTheme(): void {
  const next = root.dataset.theme === "dark" ? "light" : "dark";
  root.dataset.theme = next;
  // Matching the system again drops the override, so later system changes apply.
  if (next === systemTheme()) localStorage.removeItem(STORAGE_KEY);
  else localStorage.setItem(STORAGE_KEY, next);
}
