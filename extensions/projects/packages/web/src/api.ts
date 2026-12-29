/* oxlint-disable effecttsgo/global-fetch, effecttsgo/extends-native-error -- standalone browser app without an Effect runtime */
import type {
  ChannelStateSnapshot,
  ChannelUsageResponse,
  CreateChannelRequest,
  CreateChannelResponse,
  HealthStatus,
  ListChannelsResponse,
  OutputFileContentResponse,
  RespondDecisionRequest,
  T3MetaSnapshot,
  ThreadActionKind,
  UpdateChannelRequest,
} from "@t3-projects/contracts";

import { t } from "./i18n/index.ts";

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const errorText = (error: unknown) =>
  error instanceof ApiError
    ? error.message
    : error instanceof TypeError
      ? t("common.serviceUnreachable")
      : String(error);

const UI_HEADER = { "x-t3-projects-ui": "1" };

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const body = (await response.json().catch(() => null)) as { readonly error?: string } | null;
  if (!response.ok) {
    throw new ApiError(response.status, body?.error ?? `HTTP ${response.status}`);
  }
  return body as T;
}

const send = <T>(method: "POST" | "PATCH", path: string, body: object, keepalive = false) =>
  request<T>(path, {
    method,
    headers: { "content-type": "application/json", ...UI_HEADER },
    body: JSON.stringify(body),
    keepalive,
  });

const post = <T>(path: string, body: object = {}, keepalive = false) =>
  send<T>("POST", path, body, keepalive);

const channelPath = (channelId: string) => `/api/channels/${encodeURIComponent(channelId)}`;
const threadPath = (channelId: string, threadId: string) =>
  `${channelPath(channelId)}/threads/${encodeURIComponent(threadId)}`;

export const api = {
  health: () => request<HealthStatus>("/api/health"),
  meta: () => request<T3MetaSnapshot>("/api/t3/meta"),
  channels: () => request<ListChannelsResponse>("/api/channels?includeArchived=1"),
  channelState: (channelId: string) =>
    request<ChannelStateSnapshot>(`${channelPath(channelId)}/state`),
  createChannel: (input: CreateChannelRequest) =>
    post<CreateChannelResponse>("/api/channels", input),
  updateChannel: (channelId: string, patch: UpdateChannelRequest) =>
    send("PATCH", channelPath(channelId), patch),
  pause: (channelId: string) => post(`${channelPath(channelId)}/pause`),
  resume: (channelId: string) => post(`${channelPath(channelId)}/resume`),
  restartCoordinator: (channelId: string) => post(`${channelPath(channelId)}/restart-coordinator`),
  archive: (channelId: string) => post(`${channelPath(channelId)}/archive`),
  unarchive: (channelId: string) => post(`${channelPath(channelId)}/unarchive`),
  usage: (channelId: string, signal: AbortSignal) =>
    request<ChannelUsageResponse>(`${channelPath(channelId)}/usage`, { signal }),
  outputContent: (messageId: string, index: number) =>
    request<OutputFileContentResponse>(
      `/api/messages/${encodeURIComponent(messageId)}/outputs/${index}/content`,
      { headers: UI_HEADER },
    ),
  sendToChannel: (channelId: string, content: string) =>
    post(`${channelPath(channelId)}/messages`, { content }),
  flushHeld: (channelId: string) => post(`${channelPath(channelId)}/flush-held`),
  retryCoordinator: (channelId: string) => post(`${channelPath(channelId)}/retry-coordinator`),
  presenceReturn: (channelId: string) => post(`${channelPath(channelId)}/presence/return`),
  sendToThread: (channelId: string, threadId: string, content: string) =>
    post(`${threadPath(channelId, threadId)}/messages`, { content }),
  setThreadViewing: (channelId: string, threadId: string, viewing: boolean) =>
    post(`${threadPath(channelId, threadId)}/viewing`, { viewing }, true),
  threadAction: (channelId: string, threadId: string, action: ThreadActionKind) =>
    post(`${threadPath(channelId, threadId)}/actions`, { action }),
  respondDecision: (decisionId: string, input: RespondDecisionRequest) =>
    post(`/api/decisions/${encodeURIComponent(decisionId)}/respond`, input),
};
