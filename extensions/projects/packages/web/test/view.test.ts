/* oxlint-disable effecttsgo/global-date -- standalone node:test suite without an Effect runtime */
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import type {
  ChannelStateSnapshot,
  DecisionCard,
  DecisionQuestion,
  ManagedThread,
  OutputRef,
  ProjectMessage,
  T3MetaSnapshot,
  T3ModelOption,
} from "@t3-projects/contracts";

import { fitColumns, resizeColumn } from "../src/columns.ts";
import {
  choicesOf,
  isFast,
  optionValue,
  searchModels,
  selectModel,
  splitOptions,
} from "../src/modelOptions.ts";
import { createReadCache } from "../src/readCache.ts";
import { pickThemeVars } from "../src/themeVars.ts";
import {
  answerLabel,
  bannerKind,
  buildAnswers,
  currentFault,
  dockedQuestion,
  escapeTarget,
  externalUrl,
  formatDay,
  formatShare,
  isPermanentPreviewFailure,
  isUnread,
  linkedThreads,
  modelLabel,
  pullRequestLabel,
  readKey,
  systemText,
  toggleOption,
  uniqueOutputs,
  usageSegments,
} from "../src/view.ts";

const message = (id: string, author: ProjectMessage["author"], retryable?: boolean) =>
  ({ id, author, content: id, retryable }) as ProjectMessage;

const snapshot = (
  channelMessages: readonly ProjectMessage[],
  patch: Partial<ChannelStateSnapshot> = {},
) =>
  ({
    channelMessages,
    coordinatorRunning: false,
    coordinatorLastError: "stale",
    circuitBreakerTripped: false,
    ...patch,
  }) as ChannelStateSnapshot;

NodeTest.test("a failure offers retry only until the conversation moves on", () => {
  const failed = [message("ask", "user"), message("failure", "system", true)];
  NodeAssert.equal(currentFault(snapshot(failed))?.messageId, "failure");
  NodeAssert.equal(currentFault(snapshot(failed, { coordinatorRunning: true })), null);
  NodeAssert.equal(currentFault(snapshot([...failed, message("reply", "coordinator")])), null);
  NodeAssert.equal(currentFault(snapshot([]))?.text, "stale");
});

NodeTest.test("only http links leave the app", () => {
  NodeAssert.equal(externalUrl("https://github.com/a/b/pull/7"), "https://github.com/a/b/pull/7");
  NodeAssert.equal(externalUrl("javascript:alert(1)"), null);
  NodeAssert.equal(externalUrl("src/main.ts:12"), null);
});

NodeTest.test("pull request refs share one label", () => {
  NodeAssert.equal(pullRequestLabel("https://github.com/a/b/pull/412"), "PR #412");
  NodeAssert.equal(pullRequestLabel("PR #412"), "PR #412");
  NodeAssert.equal(pullRequestLabel("feature/x"), "feature/x");
});

NodeTest.test("answers are keyed by question id and wait for every question", () => {
  const options = [
    { id: "pg", label: "Postgres" },
    { id: "redis", label: "Redis" },
  ];
  const one: DecisionQuestion = { id: "q-one", question: "Which?", options };
  const many: DecisionQuestion = { ...one, id: "q-many", multiSelect: true };
  const text: DecisionQuestion = { id: "q-text", question: "Name?", options: [] };
  const questions = [one, many, text];
  const picked = {
    "q-one": toggleOption(one, toggleOption(one, undefined, "pg"), "redis"),
    "q-many": toggleOption(many, toggleOption(many, undefined, "pg"), "redis"),
  };
  NodeAssert.equal(buildAnswers(questions, picked), null);

  const answers = buildAnswers(questions, { ...picked, "q-text": { selected: [], text: " x " } });
  NodeAssert.deepEqual(answers, { "q-one": "redis", "q-many": ["pg", "redis"], "q-text": "x" });

  const answered = { answerText: JSON.stringify(answers) } as DecisionCard;
  NodeAssert.equal(answerLabel(answered, many), "Postgres, Redis");
  NodeAssert.equal(answerLabel(answered, text), "x");

  const cleared = toggleOption(many, toggleOption(many, undefined, "pg"), "pg");
  NodeAssert.equal(buildAnswers([many], { "q-many": cleared }), null);
});

NodeTest.test("a thread is unread for a new reply or decision, not for an answered one", () => {
  const state = (messages: readonly ProjectMessage[], open: readonly string[]) =>
    snapshot([], {
      threadMessagesByThreadId: { t1: messages },
      decisions: open.map((id) => ({ id, threadId: "t1", status: "open" }) as DecisionCard),
    });
  const reply = message("m1", "worker");
  const seen = readKey(state([reply], ["d1"]), "t1");
  NodeAssert.equal(isUnread(seen, undefined), true);
  NodeAssert.equal(
    isUnread(readKey(state([reply, message("mine", "user")], []), "t1"), seen),
    false,
  );
  NodeAssert.equal(isUnread(readKey(state([reply], ["d1", "d2"]), "t1"), seen), true);
  NodeAssert.equal(
    isUnread(readKey(state([reply, message("m2", "worker")], []), "t1"), seen),
    true,
  );
  NodeAssert.equal(isUnread(readKey(state([], []), "t1"), undefined), false);
});

NodeTest.test("days are named by the local calendar", () => {
  const now = new Date(2026, 0, 2, 0, 30);
  const day = (...parts: [number, number, number, number]) =>
    formatDay(new Date(...parts).toISOString(), now);
  NodeAssert.equal(day(2026, 0, 2, 0), "Today");
  NodeAssert.equal(day(2026, 0, 1, 23), "Yesterday");
  NodeAssert.equal(day(2025, 11, 31, 23), "Dec 31, 2025");
  NodeAssert.equal(formatDay(new Date(2026, 2, 5).toISOString(), new Date(2026, 5, 1)), "Mar 5");
});

NodeTest.test("usage splits only as far as the providers report", () => {
  const four = usageSegments({
    mode: "four",
    uncachedInput: 1,
    cacheWrite: 2,
    cacheRead: 3,
    output: 4,
  });
  NodeAssert.deepEqual(
    four.map((segment) => segment.tokens),
    [1, 2, 3, 4],
  );
  const three = usageSegments({ mode: "three", inputWithCacheWrite: 3, cacheRead: 3, output: 4 });
  NodeAssert.equal(three[0]?.label, "Input (incl. cache write)");
  NodeAssert.equal(usageSegments({ mode: "two", input: 6, output: 4 }).length, 2);
  NodeAssert.deepEqual(usageSegments({ mode: "none" }), []);
  NodeAssert.equal(formatShare(0), "0.0%");
  NodeAssert.equal(formatShare(0.0004), "<0.1%");
  NodeAssert.equal(formatShare(0.4567), "45.7%");
});

NodeTest.test("the theme bridge drops unknown names and values that are not colors", () => {
  const picked = pickThemeVars(
    {
      "--app-theme-canvas": "#111",
      "--app-theme-text": "url(https://example.com/x)",
      "--app-theme-border": 7,
      "--background": "#222",
    },
    (value) => value.startsWith("#"),
  );
  NodeAssert.deepEqual([...picked], [["--app-theme-canvas", "#111"]]);
  NodeAssert.equal(pickThemeVars(undefined, () => true).size, 0);
});

NodeTest.test("a message shows its reported and dispatched threads apart", () => {
  const threads = ["t1", "t2"].map((id) => ({ id }) as ManagedThread);
  const linked = {
    ...message("m1", "coordinator"),
    threadLinks: [
      { threadId: "t1", kind: "reported" },
      { threadId: "t2", kind: "dispatched" },
      { threadId: "gone", kind: "dispatched" },
    ],
  } as ProjectMessage;
  const ids = (kind: "reported" | "dispatched") =>
    linkedThreads(snapshot([], { threads }), linked, kind).map((thread) => thread.id);
  NodeAssert.deepEqual(ids("reported"), ["t1"]);
  NodeAssert.deepEqual(ids("dispatched"), ["t2"]);
});

NodeTest.test("a file repeats only within one thread", () => {
  const file: OutputRef = { kind: "file", ref: "docs/a.md", title: "A" };
  const from = (id: string, threadId: string | null) =>
    ({
      ...message(id, "worker"),
      scope: threadId ? "thread" : "channel",
      threadId,
      outputs: [file],
    }) as ProjectMessage;
  const unique = uniqueOutputs([
    from("m1", "t1"),
    from("m2", "t1"),
    from("m3", "t2"),
    from("m4", null),
  ]);
  NodeAssert.deepEqual(
    unique.map((entry) => entry.message.id),
    ["m2", "m3"],
  );
});

NodeTest.test("the most urgent banner wins", () => {
  const channel = { pausedAt: "2026-01-01T00:00:00Z" } as ChannelStateSnapshot["channel"];
  const paused = snapshot([message("ask", "user"), message("failure", "system", true)], {
    channel,
    circuitBreakerTripped: true,
    heldUpdatesCount: 2,
  });
  NodeAssert.equal(bannerKind(paused, false, false), "offline");
  NodeAssert.equal(bannerKind(paused, true, true), "fault");
  const quiet = { ...paused, channelMessages: [], coordinatorLastError: null };
  NodeAssert.equal(bannerKind(quiet, true, true), "paused");
  const running = { ...quiet, channel: { ...channel, pausedAt: null } };
  NodeAssert.equal(bannerKind(running, true, true), "breaker");
  NodeAssert.equal(bannerKind({ ...running, circuitBreakerTripped: false }, true, true), "held");
});

NodeTest.test("Escape closes one layer at a time", () => {
  const layers = {
    composing: true,
    overlay: true,
    file: true,
    typing: true,
    threadVisible: true,
    phonePanel: true,
  };
  const order = Object.keys(layers).map((layer, index, all) =>
    escapeTarget({
      ...layers,
      ...Object.fromEntries(all.slice(0, index).map((name) => [name, false])),
    }),
  );
  NodeAssert.deepEqual(order, ["ignore", "overlay", "file", "field", "thread", "panel"]);
  const none = Object.fromEntries(Object.keys(layers).map((name) => [name, false]));
  NodeAssert.equal(escapeTarget({ ...layers, ...none }), "app");
});

NodeTest.test("columns give way right, then left, then the right one hides", () => {
  const chosen = { left: 300, right: 400, side: true };
  NodeAssert.deepEqual(fitColumns(1400, chosen), chosen);
  NodeAssert.deepEqual(fitColumns(1050, chosen), { left: 300, right: 330, side: true });
  // At the narrowest three-column window both columns still fit.
  NodeAssert.deepEqual(fitColumns(1024, { ...chosen, left: 340 }), {
    left: 340,
    right: 264,
    side: true,
  });
  NodeAssert.equal(resizeColumn(1100, chosen, "right", 900).right, 1100 - 420 - 300);
  NodeAssert.equal(resizeColumn(1400, chosen, "left", 10).left, 208);
});

NodeTest.test("sidecar notices are localized and other text is kept", () => {
  NodeAssert.equal(
    systemText("Coordinator run failed: Provider run failed."),
    "Coordinator run failed: Provider run failed",
  );
  NodeAssert.equal(systemText("Coordinator \u5df2\u91cd\u542f"), "Coordinator restarted");
  NodeAssert.equal(systemText("ENOENT: x"), "ENOENT: x");
});

NodeTest.test("the conversation keeps a question whenever the dock does not ask it", () => {
  const question = (id: string) =>
    ({
      id,
      threadId: "t1",
      status: "open",
      kind: "runtime_request",
      questions: [{ id: "q", question: "Which?", options: [] }],
    }) as unknown as DecisionCard;
  const idle = snapshot([], {
    channel: { pausedAt: null } as ChannelStateSnapshot["channel"],
    coordinatorLastError: null,
    heldUpdatesCount: 0,
    decisions: [question("d1"), question("d2")],
  });
  const docked = (patch: Partial<ChannelStateSnapshot>, online = true, t3 = true) => {
    const state = { ...idle, ...patch };
    return dockedQuestion(state, bannerKind(state, online, t3))?.id ?? null;
  };
  NodeAssert.equal(docked({}), "d1");
  const paused = { pausedAt: "2026-01-01T00:00:00Z" } as ChannelStateSnapshot["channel"];
  NodeAssert.equal(docked({ channel: paused }), null);
  NodeAssert.equal(docked({ heldUpdatesCount: 1 }), null);
  NodeAssert.equal(docked({ circuitBreakerTripped: true }), null);
  NodeAssert.equal(docked({ coordinatorLastError: "failed" }), null);
  NodeAssert.equal(docked({}, false), null);
  NodeAssert.equal(docked({}, true, false), null);
});

NodeTest.test("a refused file is read once, and a passing failure is read again", async () => {
  const read = createReadCache<string>(4, (error) => isPermanentPreviewFailure(Number(error)));
  let calls = 0;
  const failWith = (status: number) => () => {
    calls += 1;
    return Promise.reject(status);
  };
  for (const status of [400, 403, 404, 409, 413, 415]) {
    calls = 0;
    NodeAssert.equal(await read(`${status}`, failWith(status)), null);
    NodeAssert.equal(await read(`${status}`, failWith(status)), null);
    NodeAssert.equal(calls, 1);
  }
  for (const status of [500, Number.NaN]) {
    calls = 0;
    NodeAssert.equal(await read(`${status}`, failWith(status)), null);
    NodeAssert.equal(await read(`${status}`, () => Promise.resolve("ok")), "ok");
    NodeAssert.equal(calls, 1);
  }
});

NodeTest.test("file reads wait for a free slot and all finish", async () => {
  const read = createReadCache<number>(2, () => false);
  let active = 0;
  let peak = 0;
  const reads = Array.from({ length: 7 }, (_, index) =>
    read(`${index}`, async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      if (index === 1) throw new Error("one failure must free its slot");
      return index;
    }),
  );
  NodeAssert.deepEqual(await Promise.all(reads), [0, null, 2, 3, 4, 5, 6]);
  NodeAssert.equal(peak, 2);
});

const sonnet: T3ModelOption = {
  id: "sonnet",
  label: "Claude Sonnet 5.6",
  optionDescriptors: [
    { id: "fastMode", label: "Fast Mode", type: "boolean" },
    {
      id: "effort",
      label: "Reasoning",
      type: "select",
      promptInjectedValues: ["ultrathink"],
      options: [
        { id: "low", label: "Low" },
        { id: "high", label: "High", isDefault: true },
        { id: "ultrathink", label: "Ultrathink" },
      ],
    },
  ],
};
const haiku: T3ModelOption = { id: "haiku", label: "Claude Haiku 5.5" };
const astra: T3ModelOption = {
  id: "astra",
  label: "GPT-6.3-Astra",
  optionDescriptors: [
    {
      id: "depth",
      label: "Depth",
      type: "select",
      role: "reasoning",
      currentValue: "medium",
      options: [
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
      ],
    },
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        { id: "default", label: "Standard", isDefault: true },
        { id: "priority", label: "Fast" },
      ],
    },
  ],
};
const modelMeta = {
  providers: [
    { instanceId: "claude", displayName: "Claude", available: true, models: [sonnet, haiku] },
    { instanceId: "codex", displayName: "Codex", available: true, models: [astra] },
  ],
} as unknown as T3MetaSnapshot;

NodeTest.test("the reasoning option is found by role or by a known id", () => {
  NodeAssert.equal(splitOptions(astra).reasoning?.id, "depth");
  NodeAssert.equal(splitOptions(sonnet).reasoning?.id, "effort");
  NodeAssert.deepEqual(
    splitOptions(sonnet).others.map((option) => option.id),
    ["fastMode"],
  );
  NodeAssert.equal(splitOptions(haiku).reasoning, undefined);
});

NodeTest.test("levels that only work in the prompt are neither offered nor kept", () => {
  const effort = splitOptions(sonnet).reasoning!;
  NodeAssert.deepEqual(
    choicesOf(effort).map((choice) => choice.value),
    ["low", "high"],
  );
  NodeAssert.equal(optionValue(effort, { effort: "ultrathink" }), "high");
  NodeAssert.deepEqual(selectModel("claude", sonnet, { effort: "ultrathink" }), {
    instanceId: "claude",
    model: "sonnet",
  });
});

NodeTest.test("changing the model keeps only options that the new model supports", () => {
  NodeAssert.deepEqual(selectModel("claude", sonnet, { effort: "low", serviceTier: "priority" }), {
    instanceId: "claude",
    model: "sonnet",
    options: { effort: "low" },
  });
  NodeAssert.equal("options" in selectModel("codex", astra, { depth: "max" }), false);
  NodeAssert.equal("options" in selectModel("claude", haiku, { effort: "low" }), false);
});

NodeTest.test("a model label names the chosen or default reasoning level", () => {
  const label = (instanceId: string, model: string, options?: Record<string, string>) =>
    modelLabel(modelMeta, { instanceId, model, ...(options ? { options } : {}) });
  NodeAssert.equal(label("claude", "sonnet"), "Claude Sonnet 5.6 · High");
  NodeAssert.equal(label("claude", "sonnet", { effort: "low" }), "Claude Sonnet 5.6 · Low");
  NodeAssert.equal(label("codex", "astra"), "GPT-6.3-Astra · Medium");
  NodeAssert.equal(label("claude", "haiku"), "Claude Haiku 5.5");
  NodeAssert.equal(label("gone", "old-model"), "old-model");
});

NodeTest.test("fast speed comes from a tier or a toggle", () => {
  NodeAssert.equal(isFast(astra, undefined), false);
  NodeAssert.equal(isFast(astra, { serviceTier: "priority" }), true);
  NodeAssert.equal(isFast(sonnet, { fastMode: true }), true);
});

NodeTest.test("model search matches every word across providers", () => {
  const found = (query: string) =>
    searchModels(modelMeta.providers, query).map((entry) => entry.model.id);
  NodeAssert.deepEqual(found("claude 5.5"), ["haiku"]);
  NodeAssert.deepEqual(found("a"), ["sonnet", "haiku", "astra"]);
  NodeAssert.deepEqual(found("nothing"), []);
});
