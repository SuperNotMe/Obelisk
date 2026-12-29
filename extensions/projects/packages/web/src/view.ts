/* oxlint-disable effecttsgo/global-date -- standalone browser app without an Effect runtime */
import type {
  Channel,
  ChannelStateSnapshot,
  ChannelUsageBreakdown,
  DecisionCard,
  DecisionQuestion,
  ManagedThread,
  MessageThreadLinkKind,
  ModelSelectionRef,
  OutputRef,
  ProjectMessage,
  T3MetaSnapshot,
  ThreadStatus,
} from "@t3-projects/contracts";

import { getFormattingLocale, getLocale, type MessageKey, t } from "./i18n/index.ts";
import { effortLabel, findModel } from "./modelOptions.ts";

export const statusLabel = (status: ThreadStatus) => t(`status.${status}`);

export type TimelineItem =
  | { readonly type: "message"; readonly at: string; readonly message: ProjectMessage }
  | { readonly type: "decision"; readonly at: string; readonly decision: DecisionCard };

export function buildTimeline(
  messages: readonly ProjectMessage[],
  decisions: readonly DecisionCard[],
): readonly TimelineItem[] {
  return [
    ...messages.map((message) => ({ type: "message" as const, at: message.createdAt, message })),
    ...decisions.map((decision) => ({
      type: "decision" as const,
      at: decision.createdAt,
      decision,
    })),
  ].sort((a, b) => a.at.localeCompare(b.at));
}

const BREAKER_TEXT = /^(Background updates paused after|Auto-wake circuit breaker reached)/;

export const isBreakerText = (text: string) => BREAKER_TEXT.test(text);

const APPROVAL_TITLE: Readonly<Record<string, MessageKey>> = {
  command: "approval.command",
  "file-read": "approval.fileRead",
  "file-change": "approval.fileChange",
  "mcp-elicitation": "approval.tool",
  permission: "approval.permission",
};

/** The sidecar writes this one notice in Chinese and all others in English. */
const RESTARTED_TEXT = "Coordinator \u5df2\u91cd\u542f";

/** Localizes the events that the sidecar reports. Text it did not write is returned as is. */
export function systemText(text: string): string {
  if (isBreakerText(text)) return t("banner.breaker");
  if (text === "Provider run failed.") return t("system.providerFailed");
  if (text === "Thread stopped.") return t("system.stopped");
  if (text === RESTARTED_TEXT) return t("system.coordinatorRestarted");
  if (text.startsWith("Coordinator completed twice")) return t("system.coordinatorUnclosed");
  if (text.startsWith("Worker completed twice")) return t("system.workerUnclosed");
  const failed = /^(Wake dispatch rejected by T3 server|Coordinator run failed): (.*)$/s.exec(text);
  if (failed) {
    const reason = systemText(failed[2]!);
    return t(failed[1]!.startsWith("Wake") ? "system.wakeRejected" : "system.coordinatorFailed", {
      reason,
    });
  }
  const approval = /^Approval required \((.+)\)$/.exec(text)?.[1];
  if (approval) return t(APPROVAL_TITLE[approval] ?? "approval.other");
  const asker = /^Input requested by (.+)$/.exec(text)?.[1];
  if (asker) return t("system.inputRequested", { name: asker });
  if (/^Worker ".*" requires .+ to continue\.$/.test(text)) return t("system.confirmRequired");
  return text;
}

export interface CoordinatorFault {
  readonly messageId: string | null;
  readonly text: string;
}

/**
 * The sidecar clears `coordinatorLastError` only on retry or restart, so a failure counts as
 * current only while nobody has spoken since it was reported.
 */
export function currentFault(state: ChannelStateSnapshot): CoordinatorFault | null {
  const { coordinatorLastError: error } = state;
  if (state.coordinatorRunning || error === null || isBreakerText(error)) return null;
  const last = state.channelMessages.findLast(
    (message) => message.author !== "system" || message.retryable,
  );
  if (last?.author === "system") {
    return isBreakerText(last.content)
      ? null
      : { messageId: last.id, text: systemText(last.content) };
  }
  const reported = state.channelMessages.some((message) => message.retryable);
  return reported ? null : { messageId: null, text: systemText(error) };
}

export type BannerKind =
  | "offline"
  | "t3_offline"
  | "fault"
  | "paused"
  | "breaker"
  | "held"
  | "question";

/** Only the most urgent banner shows. */
export function bannerKind(
  state: ChannelStateSnapshot,
  online: boolean,
  t3Connected: boolean,
): BannerKind | null {
  if (!online) return "offline";
  if (!t3Connected) return "t3_offline";
  if (currentFault(state)) return "fault";
  if (state.channel.pausedAt !== null) return "paused";
  if (state.circuitBreakerTripped) return "breaker";
  if (state.heldUpdatesCount > 0) return "held";
  return openQuestion(state) ? "question" : null;
}

export function externalUrl(ref: string): string | null {
  const url = URL.parse(ref.trim());
  return url && (url.protocol === "https:" || url.protocol === "http:") ? url.href : null;
}

export function pullRequestLabel(ref: string): string {
  const number = /(?:#|\/(?:pull|pulls|merge_requests)\/|^)(\d+)\/?$/.exec(ref.trim())?.[1];
  return number ? `PR #${number}` : ref;
}

const isFile = (output: OutputRef) => output.kind === "file";

/** The thread whose workspace holds a message's files, or null when the message names none or several. */
export function sourceThreadId(message: ProjectMessage): string | null {
  if (message.scope === "thread") return message.threadId;
  const ids = new Set((message.threadLinks ?? []).map((link) => link.threadId));
  return ids.size === 1 ? [...ids][0]! : null;
}

export interface Deliverable {
  readonly output: OutputRef;
  readonly message: ProjectMessage;
  /** Position in `message.outputs`, which is how the sidecar addresses a file. */
  readonly index: number;
  readonly threadId: string | null;
}

export const deliverablesOf = (message: ProjectMessage): readonly Deliverable[] =>
  message.outputs.map((output, index) => ({
    output,
    message,
    index,
    threadId: sourceThreadId(message),
  }));

/** Two worktrees can hold the same path, so files are the same only within one thread. */
export function uniqueOutputs(messages: readonly ProjectMessage[]): readonly Deliverable[] {
  const all = messages.flatMap(deliverablesOf);
  const sourced = new Set(
    all.filter((entry) => isFile(entry.output) && entry.threadId).map((entry) => entry.output.ref),
  );
  const byKey = new Map<string, Deliverable>();
  for (const entry of all) {
    const { kind, ref } = entry.output;
    if (isFile(entry.output) && !entry.threadId && sourced.has(ref)) continue;
    byKey.set(isFile(entry.output) ? `file:${entry.threadId}:${ref}` : `${kind}:${ref}`, entry);
  }
  return [...byKey.values()];
}

export function threadForOutput(
  state: ChannelStateSnapshot,
  { output, threadId }: Deliverable,
): ManagedThread | null {
  return (
    state.threads.find((thread) => thread.id === threadId) ??
    state.threads.find(
      (thread) =>
        thread.activePrRef === output.ref ||
        state.threadMessagesByThreadId[thread.id]?.some((message) =>
          message.outputs.some((entry) => entry.ref === output.ref),
        ),
    ) ??
    null
  );
}

export function linkedThreads(
  state: ChannelStateSnapshot,
  message: ProjectMessage,
  kind: MessageThreadLinkKind,
): readonly ManagedThread[] {
  const ids = new Set(
    (message.threadLinks ?? []).filter((link) => link.kind === kind).map((link) => link.threadId),
  );
  return [...ids].flatMap((id) => state.threads.find((thread) => thread.id === id) ?? []);
}

/** An archived thread has no work left, whatever status it was archived with. */
export const stageOf = (thread: ManagedThread): ThreadStatus =>
  thread.archivedAt ? "done" : thread.status;

export const waitingCount = (state: ChannelStateSnapshot) =>
  state.threads.filter((thread) => stageOf(thread) === "needs_you").length;

/**
 * What a thread wants read: its last message that is not the user's, and its open decisions.
 * `updatedAt` also moves on bookkeeping, so it cannot tell.
 */
export function readKey(state: ChannelStateSnapshot, threadId: string): string {
  const last = state.threadMessagesByThreadId[threadId]?.findLast(
    (message) => message.author !== "user",
  );
  const open = state.decisions.filter(
    (decision) => decision.threadId === threadId && decision.status === "open",
  );
  return [...(last ? [last.id] : []), ...open.map((decision) => decision.id)].join("|");
}

/** Compares by part, so answering a decision does not mark its thread unread. */
export function isUnread(key: string, read: string | undefined): boolean {
  const known = new Set((read ?? "").split("|"));
  return key !== "" && key.split("|").some((id) => !known.has(id));
}

/** A message sent while paused waits until the Channel continues. */
export const isQueued = (message: ProjectMessage, channel: Channel) =>
  message.author === "user" && channel.pausedAt !== null && message.createdAt >= channel.pausedAt;

export const isUntouched = (state: ChannelStateSnapshot) =>
  !state.coordinatorRunning &&
  state.decisions.length === 0 &&
  state.channelMessages.every((message) => message.author === "system");

const defaultLocale = () => getFormattingLocale() ?? getLocale();

export function formatDay(iso: string, now: Date, locale = defaultLocale()): string {
  const date = new Date(iso);
  const startOfDay = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  // Rounded because a day with a clock change is not 24 hours long.
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (days === 0) return t("day.today");
  if (days === 1) return t("day.yesterday");
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  }).format(date);
}

export const elapsedSeconds = (startedAt: string, nowMs: number) =>
  Math.max(0, Math.floor((nowMs - Date.parse(startedAt)) / 1000));

export const formatCount = (value: number, locale = defaultLocale()) =>
  new Intl.NumberFormat(locale).format(value);

const SMALLEST_SHARE = 0.001;

export function formatShare(share: number, locale = defaultLocale()): string {
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  return share > 0 && share < SMALLEST_SHARE
    ? `<${percent.format(SMALLEST_SHARE)}`
    : percent.format(share);
}

export interface UsageSegment {
  readonly label: string;
  readonly tokens: number;
  /** Percent of the foreground color. */
  readonly ink: number;
}

export function usageSegments(breakdown: ChannelUsageBreakdown): readonly UsageSegment[] {
  switch (breakdown.mode) {
    case "four":
      return [
        { label: t("usage.uncachedInput"), tokens: breakdown.uncachedInput, ink: 72 },
        { label: t("usage.cacheWrite"), tokens: breakdown.cacheWrite, ink: 48 },
        { label: t("usage.cacheRead"), tokens: breakdown.cacheRead, ink: 30 },
        { label: t("usage.output"), tokens: breakdown.output, ink: 100 },
      ];
    case "three":
      return [
        { label: t("usage.inputWithCacheWrite"), tokens: breakdown.inputWithCacheWrite, ink: 72 },
        { label: t("usage.cacheRead"), tokens: breakdown.cacheRead, ink: 30 },
        { label: t("usage.output"), tokens: breakdown.output, ink: 100 },
      ];
    case "two":
      return [
        { label: t("usage.input"), tokens: breakdown.input, ink: 72 },
        { label: t("usage.output"), tokens: breakdown.output, ink: 100 },
      ];
    case "none":
      return [];
  }
}

export const baseName = (path: string) => path.split(/[\\/]/).findLast(Boolean) ?? path;

export function fileExtension(path: string): string {
  const name = baseName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toUpperCase() : "TXT";
}

export const isMarkdown = (path: string) => /^(MD|MDX|MARKDOWN)$/.test(fileExtension(path));

const EXCERPT_CHARS = 160;

/** The first lines of prose, without Markdown marks. */
export function excerptOf(content: string): string {
  return content
    .slice(0, 4_000)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^(#|```|---)/.test(line))
    .slice(0, 3)
    .map((line) => line.replace(/^([-*]|\d+\.) /, "").replace(/\*\*|`/g, ""))
    .join(" ")
    .slice(0, EXCERPT_CHARS);
}

/** Workers deliver a file after they write it, so a later write means it changed since. */
export const editedAfterDelivery = (updatedAt: string | null, deliveredAt: string) =>
  updatedAt !== null && Date.parse(updatedAt) > Date.parse(deliveredAt);

/** The sidecar refuses these files, so asking again gives the same answer. */
export const isPermanentPreviewFailure = (status: number) =>
  [400, 403, 404, 409, 413, 415].includes(status);

/** `status` is null when the sidecar did not answer. */
export function previewProblem(status: number | null): string {
  switch (status) {
    case 403:
      return t("file.problem.forbidden");
    case 404:
      return t("file.problem.missing");
    case 409:
      return t("file.problem.unknownSource");
    case 413:
      return t("file.problem.tooLarge");
    case 415:
      return t("file.problem.binary");
    default:
      return t("file.problem.unreadable");
  }
}

export const liveChannels = (channels: readonly Channel[] | null) =>
  channels?.filter((channel) => channel.archivedAt === null) ?? [];

/** Keeps the open Channel, or falls back to the first one that is not archived. */
export function resolveActive(channels: readonly Channel[], activeId: string | null) {
  const live = liveChannels(channels);
  return live.some((channel) => channel.id === activeId) ? activeId : (live[0]?.id ?? null);
}

export const repoName = (channel: Channel) => baseName(channel.targetWorkspaceRoot);

/** The model name and its reasoning level, such as `Claude Sonnet 5.6 · High`. */
export function modelLabel(meta: T3MetaSnapshot | null, selection: ModelSelectionRef): string {
  const { model } = findModel(meta, selection);
  const effort = effortLabel(model, selection.options);
  return [model?.label ?? selection.model, ...(effort ? [effort] : [])].join(" · ");
}

export interface EscapeContext {
  readonly composing: boolean;
  /** An open menu or dialog. The browser closes the top one itself. */
  readonly overlay: boolean;
  readonly file: boolean;
  readonly typing: boolean;
  readonly threadVisible: boolean;
  readonly phonePanel: boolean;
}

export type EscapeTarget = "ignore" | "overlay" | "file" | "field" | "thread" | "panel" | "app";

/** Escape closes one layer at a time, from the top. */
export function escapeTarget(context: EscapeContext): EscapeTarget {
  if (context.composing) return "ignore";
  if (context.overlay) return "overlay";
  if (context.file) return "file";
  if (context.typing) return "field";
  if (context.threadVisible) return "thread";
  return context.phonePanel ? "panel" : "app";
}

const APPROVAL_VERDICT: Readonly<Record<string, MessageKey>> = {
  accept: "verdict.approved",
  acceptForSession: "verdict.approvedSession",
  decline: "verdict.declined",
  cancel: "verdict.cancelled",
};

/** Structured questions from a provider, which the docked panel steps through. */
export const isQuestion = (decision: DecisionCard) =>
  decision.kind === "runtime_request" && (decision.questions?.length ?? 0) > 0;

export const openQuestion = (state: ChannelStateSnapshot) =>
  state.decisions.find((decision) => decision.status === "open" && isQuestion(decision));

export const isApproval = (decision: DecisionCard) =>
  decision.kind === "runtime_request" && decision.runtimeRequestKind !== "user_input";

/** The one question the dock asks. The conversation shows every other open one. */
export const dockedQuestion = (state: ChannelStateSnapshot, banner: BannerKind | null) =>
  banner === "question" ? (openQuestion(state) ?? null) : null;

/** As in T3, an answer is either picked options or typed text, so setting one clears the other. */
export interface QuestionDraft {
  readonly selected: readonly string[];
  readonly text: string;
}

export function toggleOption(
  question: DecisionQuestion,
  draft: QuestionDraft | undefined,
  optionId: string,
): QuestionDraft {
  if (!question.multiSelect) return { selected: [optionId], text: "" };
  const selected = draft?.selected ?? [];
  return {
    selected: selected.includes(optionId)
      ? selected.filter((id) => id !== optionId)
      : [...selected, optionId],
    text: "",
  };
}

/** Answers keyed by question id, or null while any question still needs one. */
export function buildAnswers(
  questions: readonly DecisionQuestion[],
  drafts: Readonly<Record<string, QuestionDraft>>,
): Record<string, string | readonly string[]> | null {
  const entries: [string, string | readonly string[]][] = [];
  for (const question of questions) {
    const draft = drafts[question.id];
    const answer =
      draft?.text.trim() || (question.multiSelect ? draft?.selected : draft?.selected[0]);
    if (!answer?.length) return null;
    entries.push([question.id, answer]);
  }
  return Object.fromEntries(entries);
}

/** The sidecar stores structured answers as JSON in `answerText`. */
export function answerLabel(decision: DecisionCard, question: DecisionQuestion): string | null {
  let answers: unknown;
  try {
    answers = JSON.parse(decision.answerText ?? "");
  } catch {
    return null;
  }
  if (typeof answers !== "object" || answers === null) return null;
  const answer = (answers as Record<string, string | readonly string[] | undefined>)[question.id];
  return (
    [answer ?? []]
      .flat()
      .map((id) => question.options.find((option) => option.id === id)?.label ?? id)
      .join(t("common.listSeparator")) || null
  );
}

export interface Verdict {
  readonly text: string;
  readonly ok: boolean;
}

export function verdictOf(decision: DecisionCard): Verdict {
  if (decision.status === "expired") return { text: t("verdict.expired"), ok: false };
  if (decision.status === "dismissed") {
    const agent = decision.kind === "agent_decision";
    return { text: t(agent ? "verdict.skipped" : "verdict.dismissed"), ok: false };
  }
  const picked = decision.selectedOptionId;
  const approval = isApproval(decision) && picked ? APPROVAL_VERDICT[picked] : undefined;
  const label =
    (approval && t(approval)) ?? decision.options.find((option) => option.id === picked)?.label;
  return {
    text:
      [label, decision.answerText].filter(Boolean).join(t("common.clauseSeparator")) ||
      t("verdict.answered"),
    ok: picked !== "decline" && picked !== "cancel",
  };
}
