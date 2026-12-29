export type ProjectsBridgeTheme = "light" | "dark";

export const PROJECTS_SUPPORTED_LOCALES = [
  "en",
  "de",
  "es",
  "fr",
  "ja",
  "ko",
  "pl",
  "pt-BR",
  "ru",
  "sv",
  "zh",
] as const;

export type ProjectsBridgeLocale = (typeof PROJECTS_SUPPORTED_LOCALES)[number];

export const isProjectsBridgeLocale = (value: unknown): value is ProjectsBridgeLocale =>
  PROJECTS_SUPPORTED_LOCALES.some((locale) => locale === value);

const MAX_LOCALE_TAG_LENGTH = 64;
const LOCALE_TAG_RE = /^[A-Za-z0-9-]+$/;

const isLocaleTag = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_LOCALE_TAG_LENGTH && LOCALE_TAG_RE.test(value);

export const APP_THEME_VAR_NAMES = [
  "--app-theme-canvas",
  "--app-theme-chrome",
  "--app-theme-toolbar",
  "--app-theme-toolbar-foreground",
  "--app-theme-toolbar-border",
  "--app-theme-toolbar-control",
  "--app-theme-toolbar-control-foreground",
  "--app-theme-toolbar-control-hover",
  "--app-theme-surface",
  "--app-theme-surface-raised",
  "--app-theme-surface-overlay",
  "--app-theme-text",
  "--app-theme-text-muted",
  "--app-theme-border",
  "--app-theme-input",
  "--app-theme-focus",
  "--app-theme-accent",
  "--app-theme-accent-foreground",
  "--app-theme-secondary",
  "--app-theme-secondary-foreground",
  "--app-theme-muted",
  "--app-theme-muted-foreground",
  "--app-theme-placeholder",
  "--app-theme-secondary-label",
  "--app-theme-icon-muted",
  "--app-theme-error",
  "--app-theme-error-foreground",
  "--app-theme-error-surface",
  "--app-theme-warning",
  "--app-theme-warning-foreground",
  "--app-theme-warning-surface",
  "--app-theme-update",
  "--app-theme-update-foreground",
  "--app-theme-update-surface",
  "--app-theme-accent-surface",
  "--app-theme-accent-surface-foreground",
  "--app-theme-message-surface",
  "--app-theme-message-foreground",
  "--app-theme-message-action",
  "--app-theme-message-action-foreground",
  "--app-theme-message-action-hover",
  "--app-theme-code-background",
  "--app-theme-code-foreground",
  "--app-theme-search-match-background",
  "--app-theme-search-match-foreground",
  "--app-theme-search-match-active-background",
  "--app-theme-search-match-active-foreground",
  "--app-theme-sidebar",
  "--app-theme-sidebar-foreground",
  "--app-theme-sidebar-muted-foreground",
  "--app-theme-sidebar-control-surface",
  "--app-theme-sidebar-row-hover",
  "--app-theme-sidebar-row-active",
  "--app-theme-sidebar-row-selected",
  "--app-theme-sidebar-border",
  "--app-theme-terminal-background",
  "--app-theme-terminal-foreground",
  "--app-theme-terminal-cursor",
  "--app-theme-terminal-selection-background",
  "--app-theme-terminal-scrollbar",
  "--app-theme-terminal-scrollbar-hover",
] as const;

export const APP_THEME_VAR_NAME_SET: ReadonlySet<string> = new Set(APP_THEME_VAR_NAMES);

const UNSAFE_CSS_VALUE_RE = /[;{}\r\n]/;

function isValidThemeVars(value: unknown): value is Readonly<Record<string, string>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!APP_THEME_VAR_NAME_SET.has(key)) return false;
    if (
      typeof entry !== "string" ||
      entry.trim().length === 0 ||
      entry.length > 256 ||
      UNSAFE_CSS_VALUE_RE.test(entry)
    ) {
      return false;
    }
  }
  return true;
}

export type ProjectsBridgeMessage =
  | { readonly type: "t3-projects:ready" }
  | { readonly type: "t3-projects:close" }
  | {
      readonly type: "t3-projects:open-thread";
      readonly t3ThreadId: string;
      readonly projectId?: string;
    }
  | {
      readonly type: "t3-projects:theme";
      readonly theme: ProjectsBridgeTheme;
      readonly themeId?: string;
      readonly themeVars?: Readonly<Record<string, string>>;
    }
  | {
      readonly type: "t3-projects:locale";
      readonly locale: ProjectsBridgeLocale;
      /** The regional tag for dates and numbers, such as `en-GB` with the `en` catalog. */
      readonly formattingLocale?: string;
    };

export function isProjectsBridgeMessage(value: unknown): value is ProjectsBridgeMessage {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  switch (candidate.type) {
    case "t3-projects:ready":
    case "t3-projects:close":
      return true;
    case "t3-projects:open-thread":
      return (
        typeof candidate.t3ThreadId === "string" &&
        candidate.t3ThreadId.trim().length > 0 &&
        (candidate.projectId === undefined || typeof candidate.projectId === "string")
      );
    case "t3-projects:theme":
      return (
        (candidate.theme === "light" || candidate.theme === "dark") &&
        (candidate.themeId === undefined ||
          (typeof candidate.themeId === "string" &&
            candidate.themeId.trim().length > 0 &&
            candidate.themeId.length <= 128)) &&
        (candidate.themeVars === undefined || isValidThemeVars(candidate.themeVars))
      );
    case "t3-projects:locale":
      return (
        isProjectsBridgeLocale(candidate.locale) &&
        (candidate.formattingLocale === undefined || isLocaleTag(candidate.formattingLocale))
      );
    default:
      return false;
  }
}
