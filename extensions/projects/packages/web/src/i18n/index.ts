/* oxlint-disable effecttsgo/global-console -- standalone browser app without an Effect runtime */
import type { ProjectsBridgeLocale } from "@t3-projects/contracts";
import { useSyncExternalStore } from "react";

import { en, type MessageKey, type Messages } from "./en.ts";

export type { MessageKey } from "./en.ts";

type Values = Readonly<Record<string, string | number>>;

export interface I18n {
  readonly locale: ProjectsBridgeLocale;
  readonly formattingLocale: string | undefined;
  /** Fills `{name}` and `{count, plural, one {# thread} other {# threads}}`. */
  readonly t: (key: MessageKey, values?: Values) => string;
}

/** Literal imports, so that the bundler makes one chunk per language. */
const CATALOGS: Readonly<
  Record<Exclude<ProjectsBridgeLocale, "en">, () => Promise<{ readonly default: Messages }>>
> = {
  de: () => import("./locales/de.ts"),
  es: () => import("./locales/es.ts"),
  fr: () => import("./locales/fr.ts"),
  ja: () => import("./locales/ja.ts"),
  ko: () => import("./locales/ko.ts"),
  pl: () => import("./locales/pl.ts"),
  "pt-BR": () => import("./locales/pt-BR.ts"),
  ru: () => import("./locales/ru.ts"),
  sv: () => import("./locales/sv.ts"),
  zh: () => import("./locales/zh.ts"),
};

const PLURAL = /\{(\w+), plural, ((?:\w+ \{[^{}]*\} ?)+)\}/g;

function format(message: string, values: Values, locale: string): string {
  return message
    .replace(PLURAL, (_, name: string, forms: string) => {
      const count = Number(values[name]);
      const form = (category: string) =>
        new RegExp(`(?:^| )${category} \\{([^{}]*)\\}`).exec(forms)?.[1];
      const text = form(new Intl.PluralRules(locale).select(count)) ?? form("other") ?? "";
      return text.replace("#", String(count));
    })
    .replace(/\{(\w+)\}/g, (slot, name: string) => String(values[name] ?? slot));
}

const createI18n = (
  locale: ProjectsBridgeLocale,
  messages: Messages,
  formattingLocale: string | undefined,
): I18n => ({
  locale,
  formattingLocale,
  t: (key, values) => (values ? format(messages[key], values, locale) : messages[key]),
});

let current = createI18n("en", en, undefined);
const listeners = new Set<() => void>();

/** `Intl` throws on a malformed tag, and the browser or the URL can supply one. */
function usableTag(tag: string | undefined): string | undefined {
  try {
    return tag && Intl.getCanonicalLocales(tag)[0];
  } catch {
    return undefined;
  }
}

/** Switches at once to a catalog that is already loaded. */
export function activateLocale(
  locale: ProjectsBridgeLocale,
  messages: Messages,
  formattingLocale?: string,
): void {
  const tag = usableTag(formattingLocale);
  if (locale === current.locale && tag === current.formattingLocale) return;
  current = createI18n(locale, messages, tag);
  if (typeof document !== "undefined") {
    document.documentElement.lang = locale === "zh" ? "zh-CN" : locale;
  }
  for (const listener of listeners) listener();
}

let latest: Promise<void> = Promise.resolve();
let requests = 0;

async function load(
  request: number,
  locale: ProjectsBridgeLocale,
  formattingLocale: string | undefined,
): Promise<void> {
  try {
    const messages = locale === "en" ? en : (await CATALOGS[locale]()).default;
    if (request === requests) activateLocale(locale, messages, formattingLocale);
  } catch (error) {
    // The language on screen stays, which is better than none.
    console.warn("Could not load language", locale, error);
  }
  // A newer request replaced this one, so whoever waits here waits for that language.
  if (request !== requests) await latest;
}

/** Resolves once the language is on screen. The last request wins, whichever loads first. */
export function loadLocale(locale: ProjectsBridgeLocale, formattingLocale?: string): Promise<void> {
  requests += 1;
  latest = load(requests, locale, formattingLocale);
  return latest;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const useI18n = () => useSyncExternalStore(subscribe, () => current);

/** For code outside components. During a render it agrees with `useI18n`. */
export const t: I18n["t"] = (key, values) => current.t(key, values);
export const getLocale = () => current.locale;
export const getFormattingLocale = () => current.formattingLocale;
