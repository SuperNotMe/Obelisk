import type {
  Channel,
  ChannelStateSnapshot,
  DecisionCard,
  HealthStatus,
  RespondDecisionRequest,
  SidecarWsEvent,
  T3MetaSnapshot,
} from "@t3-projects/contracts";
import { useSyncExternalStore } from "react";

import { api, errorText } from "./api.ts";
import { isPhone, layout } from "./layout.ts";
import { type Deliverable, isUnread, type QuestionDraft, readKey, resolveActive } from "./view.ts";

export type SettingsFocus = "instructions" | null;

export type DialogState =
  | { readonly type: "channels" }
  | { readonly type: "create" }
  | { readonly type: "settings"; readonly channelId: string; readonly focus: SettingsFocus };

export interface OpenFile {
  readonly entry: Deliverable;
  /** Where the card that opened it is, so closing returns the focus there. */
  readonly fromSide: boolean;
}

export interface Toast {
  readonly text: string;
  readonly tone: "error" | "success";
}

export interface ProjectsState {
  readonly link: "connecting" | "online" | "offline";
  readonly health: HealthStatus | null;
  readonly meta: T3MetaSnapshot | null;
  /** Includes archived Channels, newest first. */
  readonly channels: readonly Channel[] | null;
  readonly states: Readonly<Record<string, ChannelStateSnapshot>>;
  readonly activeId: string | null;
  /** Kept while the panel shows its other tab. */
  readonly threadId: string | null;
  readonly tab: "threads" | "context";
  readonly file: OpenFile | null;
  readonly dialog: DialogState | null;
  /** Which pane a phone-width window shows. */
  readonly pane: "chat" | "panel";
  readonly seen: Readonly<Record<string, string>>;
  /** The `readKey` each thread had when it was last on screen. */
  readonly read: Readonly<Record<string, string>>;
  /** Decisions with an answer on its way. */
  readonly answering: Readonly<Record<string, true>>;
  /** Shared so a card shown in both the chat and its thread keeps one answer. */
  readonly decisionDrafts: Readonly<Record<string, string>>;
  readonly questionDrafts: Readonly<Record<string, Readonly<Record<string, QuestionDraft>>>>;
  readonly toast: Toast | null;
}

const ACTIVE_KEY = "t3-projects:channel";
const SEEN_KEY = "t3-projects:seen";
const READ_KEY = "t3-projects:read";
const MAX_RECONNECT_MS = 8_000;
const TOAST_MS = 4_000;

const VIEW_RESET = { threadId: null, tab: "threads", file: null, pane: "chat" } as const;

function readRecord(key: string): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

let state: ProjectsState = {
  link: "connecting",
  health: null,
  meta: null,
  channels: null,
  states: {},
  activeId: localStorage.getItem(ACTIVE_KEY),
  ...VIEW_RESET,
  dialog: null,
  seen: readRecord(SEEN_KEY),
  read: readRecord(READ_KEY),
  answering: {},
  decisionDrafts: {},
  questionDrafts: {},
  toast: null,
};
const listeners = new Set<() => void>();

function set(patch: Partial<ProjectsState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const useProjects = () => useSyncExternalStore(subscribe, () => state);

let toastTimer: number | undefined;
function showToast(text: string, tone: Toast["tone"] = "error"): void {
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => set({ toast: null }), TOAST_MS);
  set({ toast: { text, tone } });
}

function markSeen(channel: Channel | undefined): void {
  if (!channel || state.seen[channel.id] === channel.updatedAt) return;
  const seen = { ...state.seen, [channel.id]: channel.updatedAt };
  localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
  set({ seen });
}

/** Focuses what the current update is about to render. */
export function focusSoon(selector: string): void {
  requestAnimationFrame(() => document.querySelector<HTMLElement>(selector)?.focus());
}

const reportFailure = (error: unknown) => showToast(errorText(error));

/** Archiving the open Channel moves on to the next one. */
function setChannels(channels: readonly Channel[]): void {
  const activeId = resolveActive(channels, state.activeId);
  const moved = activeId !== state.activeId;
  set({ channels, activeId, ...(moved ? VIEW_RESET : {}) });
  if (!moved || !activeId) return;
  localStorage.setItem(ACTIVE_KEY, activeId);
  loadState(activeId).catch(reportFailure);
}

/** Counts pushed snapshots, so a slower HTTP read never overwrites a newer push. */
const pushes = new Map<string, number>();

function putState(next: ChannelStateSnapshot): void {
  const { channel } = next;
  set({ states: { ...state.states, [channel.id]: next } });
  if (state.channels) {
    setChannels(state.channels.map((entry) => (entry.id === channel.id ? channel : entry)));
  }
  if (channel.id === state.activeId) markSeen(channel);
}

async function loadState(channelId: string): Promise<void> {
  const before = pushes.get(channelId) ?? 0;
  const next = await api.channelState(channelId);
  if ((pushes.get(channelId) ?? 0) === before) putState(next);
}

async function loadChannels(): Promise<void> {
  const { channels } = await api.channels();
  setChannels(channels.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt)));
}

async function loadMeta(): Promise<void> {
  // Without it models show by id, and the dialogs offer their own retry.
  const meta = await api.meta().catch(() => null);
  if (meta) set({ meta });
}

async function refresh(): Promise<void> {
  try {
    const before = state.activeId;
    const [health] = await Promise.all([api.health(), loadChannels(), loadMeta()]);
    set({ health });
    if (before && before === state.activeId) await loadState(before);
  } catch (error) {
    reportFailure(error);
  }
}

function handleEvent(event: SidecarWsEvent): void {
  switch (event.type) {
    case "channel_updated":
      pushes.set(event.channelId, (pushes.get(event.channelId) ?? 0) + 1);
      putState(event.state);
      if (!state.channels?.some((channel) => channel.id === event.channelId)) void refresh();
      return;
    case "state_invalidated":
      void refresh();
      return;
    case "health_updated":
      if (event.health.t3Connected !== state.health?.t3Connected) void loadMeta();
      set({ health: event.health });
      return;
    case "toast":
      showToast(event.message, event.level === "info" ? "success" : "error");
  }
}

let socket: WebSocket | null = null;
let reconnectTimer: number | undefined;
let reconnectMs = 500;

function connect(): void {
  window.clearTimeout(reconnectTimer);
  const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/api/ws`);
  socket = ws;
  ws.addEventListener("open", () => {
    reconnectMs = 500;
    set({ link: "online" });
    void refresh();
  });
  ws.addEventListener("message", (message: MessageEvent<string>) => {
    handleEvent(JSON.parse(message.data) as SidecarWsEvent);
  });
  ws.addEventListener("close", () => {
    if (socket !== ws) return;
    set({ link: "offline" });
    reconnectTimer = window.setTimeout(connect, reconnectMs);
    reconnectMs = Math.min(reconnectMs * 2, MAX_RECONNECT_MS);
  });
}

function reconnect(): void {
  if (state.link === "online") {
    void refresh();
  } else if (socket?.readyState !== WebSocket.CONNECTING) {
    reconnectMs = 500;
    connect();
  }
}

/** Runs a mutation, reports its failure, and returns whether it succeeded. */
async function run(channelId: string, action: Promise<unknown>): Promise<boolean> {
  try {
    await action;
  } catch (error) {
    reportFailure(error);
    return false;
  }
  loadState(channelId).catch(reportFailure);
  return true;
}

function selectChannel(channelId: string): void {
  if (channelId === state.activeId) return;
  localStorage.setItem(ACTIVE_KEY, channelId);
  set({ activeId: channelId, ...VIEW_RESET });
  markSeen(state.channels?.find((channel) => channel.id === channelId));
  loadState(channelId).catch(reportFailure);
}

/** Phones switch panes and leave the column for wider windows as it was. */
function showSide(on: boolean): void {
  set({ pane: on ? "panel" : "chat" });
  if (on || !isPhone()) layout.set({ side: on });
}

function without<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const { [key]: _, ...rest } = record;
  return rest;
}

/** The card stays busy until the answered decision arrives, so it cannot be sent twice. */
async function respond(decision: DecisionCard, input: RespondDecisionRequest): Promise<void> {
  if (state.answering[decision.id]) return;
  set({ answering: { ...state.answering, [decision.id]: true } });
  if (await run(decision.channelId, api.respondDecision(decision.id, input))) {
    set({
      decisionDrafts: without(state.decisionDrafts, decision.id),
      questionDrafts: without(state.questionDrafts, decision.id),
    });
  } else {
    set({ answering: without(state.answering, decision.id) });
  }
}

export const store = {
  start(): void {
    connect();
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.link === "offline") reconnect();
    });
  },
  reconnect,
  run,
  respond,
  loadMeta,
  toast: showToast,
  selectChannel,
  addChannel(next: ChannelStateSnapshot): void {
    const others = (state.channels ?? []).filter((channel) => channel.id !== next.channel.id);
    // A push for this Channel can arrive before the response that created it, and is newer.
    const pushed = state.states[next.channel.id];
    set({ channels: [(pushed ?? next).channel, ...others] });
    if (!pushed) putState(next);
    selectChannel(next.channel.id);
  },
  showSide,
  selectTab: (tab: ProjectsState["tab"]) => set({ tab }),
  openThread(threadId: string): void {
    set({ threadId, tab: "threads", file: null });
    showSide(true);
    focusSoon("#thread-back");
  },
  closeThread(): void {
    const { threadId } = state;
    set({ threadId: null });
    if (threadId) focusSoon(`[data-thread="${CSS.escape(threadId)}"]`);
  },
  openFile: (file: OpenFile) => set({ file }),
  closeFile(): void {
    if (!state.file) return;
    const { entry, fromSide } = state.file;
    set({ file: null });
    const card = `[data-file="${CSS.escape(`${entry.message.id}/${entry.index}`)}"]`;
    focusSoon(`${fromSide ? ".side" : ".chat"} ${card}`);
  },
  openDialog: (dialog: DialogState) => set({ dialog }),
  closeDialog: () => set({ dialog: null }),
  markThreadRead(channelId: string, threadId: string): void {
    const snapshot = state.states[channelId];
    const key = snapshot ? readKey(snapshot, threadId) : "";
    if (!isUnread(key, state.read[threadId])) return;
    const read = { ...state.read, [threadId]: key };
    localStorage.setItem(READ_KEY, JSON.stringify(read));
    set({ read });
  },
  draftDecision(decisionId: string, text: string): void {
    set({ decisionDrafts: { ...state.decisionDrafts, [decisionId]: text } });
  },
  draftQuestion(decisionId: string, questionId: string, draft: QuestionDraft): void {
    const drafts = { ...state.questionDrafts[decisionId], [questionId]: draft };
    set({ questionDrafts: { ...state.questionDrafts, [decisionId]: drafts } });
  },
  get: () => state,
};
