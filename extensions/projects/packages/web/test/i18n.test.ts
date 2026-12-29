/* oxlint-disable effecttsgo/global-date -- standalone node:test suite without an Effect runtime */
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { type DecisionCard, isProjectsBridgeMessage } from "@t3-projects/contracts";

import {
  activateLocale,
  getFormattingLocale,
  getLocale,
  loadLocale,
  t,
} from "../src/i18n/index.ts";
import { en } from "../src/i18n/en.ts";
import { resolveInitialLocale, resolveSystemLocale } from "../src/i18n/locale.ts";
import { formatCount, formatDay, formatShare, systemText, verdictOf } from "../src/view.ts";

NodeTest.afterEach(() => activateLocale("en", en));

NodeTest.test("system languages match a catalog and keep their region", () => {
  const resolve = (...languages: string[]) => {
    const { locale, formattingLocale } = resolveSystemLocale(languages);
    return [locale, formattingLocale];
  };
  NodeAssert.deepEqual(resolve("zh-CN"), ["zh", "zh-CN"]);
  NodeAssert.deepEqual(resolve("pt_br"), ["pt-BR", "pt-br"]);
  NodeAssert.deepEqual(resolve("ar", "de-AT-u-nu-latn"), ["de", "de-AT-u-nu-latn"]);
  NodeAssert.deepEqual(resolve("ar"), ["en", undefined]);
});

NodeTest.test("Traditional Chinese never falls back to the Simplified catalog", () => {
  for (const tag of ["zh-TW", "zh-HK", "zh-MO", "zh-Hant", "zh_Hant_TW"]) {
    NodeAssert.equal(resolveSystemLocale([tag]).locale, "en");
    NodeAssert.equal(resolveSystemLocale([tag, "fr-CA"]).locale, "fr");
  }
});

NodeTest.test("the host's language in the URL wins over the browser's", () => {
  NodeAssert.deepEqual(resolveInitialLocale("?locale=en&formattingLocale=en-GB", ["de"]), {
    locale: "en",
    formattingLocale: "en-GB",
  });
  NodeAssert.equal(resolveInitialLocale("?locale=zh-TW", ["de"]).locale, "de");
  NodeAssert.equal(resolveInitialLocale("", ["ja-JP"]).locale, "ja");
});

NodeTest.test("the bridge accepts only known languages and plain regional tags", () => {
  const accepts = (message: object) =>
    isProjectsBridgeMessage({ type: "t3-projects:locale", ...message });
  NodeAssert.equal(accepts({ locale: "pt-BR" }), true);
  NodeAssert.equal(accepts({ locale: "zh", formattingLocale: "zh-CN" }), true);
  NodeAssert.equal(accepts({}), false);
  NodeAssert.equal(accepts({ locale: "zh-TW" }), false);
  for (const formattingLocale of ["", " ", "en GB", "en_GB", "x".repeat(65), 7, null]) {
    NodeAssert.equal(accepts({ locale: "en", formattingLocale }), false);
  }
});

NodeTest.test("the last requested language wins, and every caller waits for it", async () => {
  const first = loadLocale("de");
  void loadLocale("ja", "ja-JP");
  await first;
  NodeAssert.equal(getLocale(), "ja");
  NodeAssert.equal(getFormattingLocale(), "ja-JP");
  await loadLocale("en", "a-malformed-");
  NodeAssert.equal(getFormattingLocale(), undefined);
});

NodeTest.test("plural forms follow the language", async () => {
  const threads = (count: number) => t("message.threadCount", { count });
  NodeAssert.deepEqual([1, 2].map(threads), ["1 thread", "2 threads"]);
  await loadLocale("ru");
  NodeAssert.deepEqual([1, 3, 5].map(threads), ["1 тред", "3 треда", "5 тредов"]);
  await loadLocale("zh");
  NodeAssert.equal(threads(1).includes("{"), false);
});

NodeTest.test("dates and numbers follow the region, and words follow the language", async () => {
  const now = new Date(2026, 5, 1);
  const march = new Date(2025, 2, 5).toISOString();
  await loadLocale("de");
  NodeAssert.equal(formatDay(now.toISOString(), now), "Heute");
  NodeAssert.equal(formatCount(1234567), "1.234.567");
  NodeAssert.equal(formatShare(0.4567), "45,7\u00a0%");
  NodeAssert.equal(formatCount(1234567, "en-US"), "1,234,567");
  await loadLocale("en", "en-GB");
  NodeAssert.equal(formatDay(march, now), "5 Mar 2025");
  await loadLocale("zh");
  NodeAssert.equal(formatDay(march, now), "2025\u5e743\u67085\u65e5");
});

NodeTest.test("sidecar events and verdicts use the active language", async () => {
  const answered = {
    kind: "agent_decision",
    status: "answered",
    selectedOptionId: "a",
    answerText: "B",
    options: [{ id: "a", label: "A" }],
  } as unknown as DecisionCard;
  NodeAssert.equal(verdictOf(answered).text, "A; B");
  await loadLocale("zh");
  NodeAssert.equal(verdictOf(answered).text, "A\uff1bB");
  NodeAssert.equal(systemText("Thread stopped."), "\u5df2\u505c\u6b62");
  NodeAssert.equal(systemText("ENOENT: x"), "ENOENT: x");
  await loadLocale("fr");
  NodeAssert.equal(systemText("Approval required (command)"), "Approbation de commande");
});
