import {
  isProjectsBridgeMessage,
  PROJECTS_SUPPORTED_LOCALES,
  type ProjectsBridgeLocale,
} from "@t3-projects/contracts";

export interface LocaleSelection {
  readonly locale: ProjectsBridgeLocale;
  /** The regional tag for dates and numbers. */
  readonly formattingLocale: string | undefined;
}

// Our `zh` is Simplified, so Traditional tags only match an exact locale.
const TRADITIONAL_CHINESE = /^zh-(hant|tw|hk|mo)\b/;

/** Matches as `packages/client-runtime/src/locales.ts` does, which this workspace cannot import. */
function matchLocale(tag: string): ProjectsBridgeLocale | undefined {
  const normalized = tag.trim().toLowerCase().replaceAll("_", "-");
  const language = normalized.split("-")[0];
  // BCP 47 extensions (`-u-nu-latn`, `-x-…`) start at a single-character subtag.
  const base = normalized.split(/-[0-9a-z](?=-|$)/)[0];
  const exact = PROJECTS_SUPPORTED_LOCALES.find((locale) => {
    const candidate = locale.toLowerCase();
    return candidate === normalized || candidate === base;
  });
  if (exact || TRADITIONAL_CHINESE.test(normalized)) return exact;
  return PROJECTS_SUPPORTED_LOCALES.find((locale) => locale.toLowerCase() === language);
}

export function resolveSystemLocale(languages: readonly string[]): LocaleSelection {
  for (const tag of languages) {
    const locale = matchLocale(tag);
    if (locale) return { locale, formattingLocale: tag.trim().replaceAll("_", "-") };
  }
  return { locale: "en", formattingLocale: undefined };
}

/** The language in the URL, which the host sets, or else the browser's. */
export function resolveInitialLocale(
  search: string,
  languages: readonly string[],
): LocaleSelection {
  const query = new URLSearchParams(search);
  const message: unknown = {
    type: "t3-projects:locale",
    locale: query.get("locale"),
    formattingLocale: query.get("formattingLocale") ?? undefined,
  };
  return isProjectsBridgeMessage(message) && message.type === "t3-projects:locale"
    ? { locale: message.locale, formattingLocale: message.formattingLocale }
    : resolveSystemLocale(languages);
}
