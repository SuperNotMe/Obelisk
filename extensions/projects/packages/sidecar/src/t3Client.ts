/* oxlint-disable effecttsgo/global-timers, effecttsgo/extends-native-error -- standalone non-Effect Effect-RPC WebSocket client */
import type {
  ModelSelectionRef,
  ProviderOptionDescriptor,
  RuntimeMode,
} from "@t3-projects/contracts";
import WebSocket from "ws";

export class T3RpcError extends Error {
  readonly causeDetail: unknown;

  constructor(message: string, causeDetail?: unknown) {
    super(message);
    this.name = "T3RpcError";
    this.causeDetail = causeDetail;
  }
}

export interface T3RpcRequestFrame {
  readonly _tag: "Request";
  readonly id: string;
  readonly tag: string;
  readonly payload: unknown;
  readonly headers: readonly [string, string][];
}

export interface T3RpcAckFrame {
  readonly _tag: "Ack";
  readonly requestId: string | number;
}

export interface T3RpcInterruptFrame {
  readonly _tag: "Interrupt";
  readonly requestId: string | number;
}

export interface T3RpcPingFrame {
  readonly _tag: "Ping";
}

export interface T3RpcExitFrame {
  readonly _tag: "Exit";
  readonly requestId: string | number;
  readonly exit:
    | { readonly _tag: "Success"; readonly value: unknown }
    | { readonly _tag: "Failure"; readonly cause: unknown };
}

export interface T3RpcChunkFrame {
  readonly _tag: "Chunk";
  readonly requestId: string | number;
  readonly values: readonly unknown[];
}

export interface T3RpcPongFrame {
  readonly _tag: "Pong";
}

export interface T3RpcDefectFrame {
  readonly _tag: "Defect";
  readonly defect: unknown;
}

export interface T3RpcClientProtocolErrorFrame {
  readonly _tag: "ClientProtocolError";
  readonly error: unknown;
  readonly requestIds?: readonly (string | number)[];
}

export type T3RpcServerFrame =
  | T3RpcExitFrame
  | T3RpcChunkFrame
  | T3RpcPongFrame
  | T3RpcDefectFrame
  | T3RpcClientProtocolErrorFrame;

export interface T3McpServerOverrideInput {
  readonly enabled: boolean;
  readonly eager: boolean;
  readonly transport: {
    readonly type: "stdio";
    readonly command: string;
    readonly args: readonly string[];
    readonly env: readonly {
      readonly name: string;
      readonly value: string;
      readonly sensitive: boolean;
    }[];
  };
}

export interface T3ProjectSummary {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
}

export interface T3ServerModelCapabilities {
  readonly optionDescriptors?: readonly ProviderOptionDescriptor[];
  readonly optionProfileId?: string;
}

export interface T3ServerProviderModelSummary {
  readonly id?: string;
  readonly slug?: string;
  readonly name?: string;
  readonly shortName?: string;
  readonly subProvider?: string;
  readonly badge?: string;
  readonly isDefault?: boolean;
  readonly isLegacy?: boolean;
  readonly capabilities?: T3ServerModelCapabilities | null;
}

export interface T3ServerProviderSummary {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName?: string;
  readonly accentColor?: string;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly status?: string;
  readonly availability?: string;
  readonly models?: readonly T3ServerProviderModelSummary[];
  readonly supportedRuntimeModes?: readonly string[];
}

export interface T3ServerConfigResult {
  readonly providers?: readonly T3ServerProviderSummary[];
  readonly modelCapabilityProfiles?: Readonly<Record<string, readonly ProviderOptionDescriptor[]>>;
  readonly settings?: Record<string, unknown>;
}

export interface T3ThreadRunSummary {
  readonly id: string;
  readonly ordinal: number;
  readonly status: string;
  readonly userMessageId?: string;
  readonly failure?: { readonly message?: string } | null;
}

export interface T3TurnTokenUsage {
  readonly usageScope?: "main_agent";
  readonly usageStatus: "complete" | "partial" | "unavailable";
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
  readonly hasSubagents?: boolean;
  readonly models?: readonly string[];
  readonly localCommand?: boolean;
  readonly otherUsage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
  };
}

export interface T3ProviderTurnSummary {
  readonly id: string;
  readonly status: string;
  readonly turnTokenUsage?: T3TurnTokenUsage;
}

export interface T3ThreadProjectionResult {
  readonly thread: {
    readonly id: string;
    readonly projectId: string;
    readonly title: string;
    readonly worktreePath?: string | null;
    readonly branch?: string | null;
  };
  readonly runs?: readonly T3ThreadRunSummary[];
  readonly providerTurns?: readonly T3ProviderTurnSummary[];
  readonly runtimeRequests?: readonly {
    readonly id: string;
    readonly kind: string;
    readonly status: string;
    readonly nodeId?: string;
    readonly responseCapability?: {
      readonly type: string;
      readonly supportsFeedback?: boolean;
    };
  }[];
  readonly turnItems?: readonly Record<string, unknown>[];
}

export interface T3ThreadLaunchInput {
  readonly commandId: string;
  readonly creationSource?: "mcp" | "web" | "desktop" | "mobile" | "provider" | "server";
  readonly threadId?: string;
  readonly reuseExistingThread?: boolean;
  readonly projectId: string;
  readonly title: string;
  readonly modelSelection: ModelSelectionRef;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: "default" | "plan";
  readonly workspaceStrategy:
    | { readonly type: "worktree"; readonly baseRef?: string; readonly branch?: string }
    | { readonly type: "root"; readonly branch?: string }
    | {
        readonly type: "existing_worktree";
        readonly worktreePath: string;
        readonly branch?: string;
      };
  readonly initialMessage?: {
    readonly messageId?: string;
    readonly text: string;
    readonly attachments: readonly unknown[];
  };
}

export interface T3StreamSubscription {
  readonly close: () => void;
}

export interface T3BackendClient {
  readonly isConnected: () => boolean;
  readonly getOrigin: () => string | null;
  readonly getLastError: () => string | null;
  readonly onConnectionChange: (
    listener: (connected: boolean, error: string | null) => void,
  ) => () => void;
  readonly connect: () => Promise<void>;
  readonly close: () => void;
  readonly getConfig: () => Promise<T3ServerConfigResult>;
  readonly setProjectMcpServer: (
    projectId: string,
    name: string,
    server: T3McpServerOverrideInput,
  ) => Promise<unknown>;
  readonly createProject: (input: {
    readonly commandId: string;
    readonly projectId: string;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly createWorkspaceRootIfMissing?: boolean;
  }) => Promise<T3ProjectSummary>;
  readonly dispatchCommand: (command: Record<string, unknown>) => Promise<unknown>;
  readonly launchThread: (input: T3ThreadLaunchInput) => Promise<unknown>;
  readonly getThreadProjection: (
    threadId: string,
    options?: { readonly fields?: readonly string[] },
  ) => Promise<T3ThreadProjectionResult>;
  readonly subscribeShell: (
    onItem: (item: Record<string, unknown>) => void,
  ) => T3StreamSubscription;
  readonly subscribeThread: (
    threadId: string,
    onItem: (item: Record<string, unknown>) => void,
  ) => T3StreamSubscription;
}

export interface T3WsRpcClientOptions {
  readonly origin?: string | null;
  readonly originResolver?: () => string | null;
  readonly token: string;
  readonly pingIntervalMs?: number;
  readonly reconnectBaseDelayMs?: number;
  readonly reconnectMaxDelayMs?: number;
  readonly requestTimeoutMs?: number;
  readonly streamResubscribeBaseDelayMs?: number;
  readonly streamResubscribeMaxDelayMs?: number;
}

interface PendingUnaryRequest {
  readonly kind: "unary";
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface DesiredStreamEntry {
  readonly handle: number;
  readonly tag: string;
  readonly payload: unknown;
  readonly onValue: (value: unknown) => void;
  activeId: string | null;
  resubscribeAttempts: number;
  resubscribeTimer: ReturnType<typeof setTimeout> | null;
}

function toWsUrl(origin: string): string {
  const url = new URL("/ws", origin);
  url.searchParams.set("orchestrationProtocol", "2");
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

function formatFailureCause(cause: unknown): string {
  if (typeof cause === "string") return cause;
  if (Array.isArray(cause)) {
    const messages = cause
      .map((entry) => {
        if (typeof entry !== "object" || entry === null) return String(entry);
        const rec = entry as Record<string, unknown>;
        if (rec._tag === "Fail" && rec.error !== undefined) {
          if (typeof rec.error === "object" && rec.error !== null && "message" in rec.error) {
            return String((rec.error as Record<string, unknown>).message);
          }
          return JSON.stringify(rec.error);
        }
        if (rec._tag === "Die") return String(rec.defect ?? "Defect");
        return JSON.stringify(rec);
      })
      .filter((msg) => msg.length > 0);
    if (messages.length > 0) return messages.join("; ");
  }
  try {
    return JSON.stringify(cause);
  } catch {
    return String(cause);
  }
}

export class T3WsRpcClient implements T3BackendClient {
  private readonly token: string;
  private readonly originResolver?: () => string | null;
  private readonly pingIntervalMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly requestTimeoutMs: number;
  private readonly streamResubscribeBaseDelayMs: number;
  private readonly streamResubscribeMaxDelayMs: number;

  private currentOrigin: string | null;
  private socket: WebSocket | null = null;
  private connected = false;
  private closed = false;
  private lastError: string | null = null;
  private nextRequestId = 1;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private readonly pendingUnary = new Map<string, PendingUnaryRequest>();
  private readonly activeStreams = new Map<string, DesiredStreamEntry>();
  private readonly desiredStreams = new Map<number, DesiredStreamEntry>();
  private nextStreamHandle = 1;
  private readonly listeners = new Set<(connected: boolean, error: string | null) => void>();

  constructor(options: T3WsRpcClientOptions) {
    this.currentOrigin = options.origin ?? null;
    this.originResolver = options.originResolver;
    this.token = options.token;
    this.pingIntervalMs = options.pingIntervalMs ?? 20_000;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1_000;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 15_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.streamResubscribeBaseDelayMs = options.streamResubscribeBaseDelayMs ?? 500;
    this.streamResubscribeMaxDelayMs = options.streamResubscribeMaxDelayMs ?? 10_000;
  }

  isConnected(): boolean {
    return this.connected;
  }

  getOrigin(): string | null {
    return this.currentOrigin;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  onConnectionChange(listener: (connected: boolean, error: string | null) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitConnectionState(connected: boolean, error: string | null): void {
    this.connected = connected;
    this.lastError = error;
    for (const listener of this.listeners) {
      listener(connected, error);
    }
  }

  private resolveOrigin(): string | null {
    if (this.originResolver) {
      const discovered = this.originResolver();
      this.currentOrigin = discovered;
      return discovered;
    }
    return this.currentOrigin;
  }

  async connect(): Promise<void> {
    if (this.closed) {
      throw new Error("T3WsRpcClient is closed.");
    }
    if (this.connected && this.socket?.readyState === WebSocket.OPEN) return;

    const origin = this.resolveOrigin();
    if (!origin) {
      const message = "T3 Code server origin not discovered.";
      this.emitConnectionState(false, message);
      this.scheduleReconnect();
      throw new Error(message);
    }

    await new Promise<void>((resolve, reject) => {
      const wsUrl = toWsUrl(origin);
      const ws = new WebSocket(wsUrl, {
        headers: {
          authorization: `Bearer ${this.token}`,
        },
      });
      this.socket = ws;
      let settled = false;

      ws.once("open", () => {
        if (this.closed) {
          ws.close();
          return;
        }
        this.reconnectAttempts = 0;
        this.startKeepalive();
        this.emitConnectionState(true, null);
        this.resubscribeAllStreams();
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      ws.on("message", (data) => {
        this.handleRawMessage(typeof data === "string" ? data : data.toString("utf8"));
      });

      ws.on("error", (error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.lastError = message;
        if (!settled) {
          settled = true;
          reject(new Error(`T3 WS connection failed: ${message}`));
        }
      });

      ws.on("close", (code, reasonBuffer) => {
        const reason = reasonBuffer.toString("utf8");
        const errorText =
          code === 1000 ? null : `T3 WS disconnected (code ${code}${reason ? `: ${reason}` : ""})`;
        this.stopKeepalive();
        if (this.socket === ws) {
          this.socket = null;
        }
        this.failAllInFlight(new Error(errorText ?? "T3 WS closed."));
        this.clearActiveStreamIds();
        const wasConnected = this.connected;
        if (wasConnected || errorText !== null) {
          this.emitConnectionState(false, errorText);
        }
        if (!settled) {
          settled = true;
          reject(new Error(errorText ?? "T3 WS closed before opening."));
        }
        if (!this.closed) {
          this.scheduleReconnect();
        }
      });
    });
  }

  close(): void {
    this.closed = true;
    this.stopKeepalive();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const entry of this.desiredStreams.values()) {
      if (entry.resubscribeTimer !== null) {
        clearTimeout(entry.resubscribeTimer);
        entry.resubscribeTimer = null;
      }
      entry.activeId = null;
    }
    this.desiredStreams.clear();
    this.activeStreams.clear();
    this.failAllInFlight(new Error("T3WsRpcClient closed."));
    if (this.socket) {
      try {
        this.socket.close(1000, "sidecar shutdown");
      } catch {
        // Ignore close errors.
      }
      this.socket = null;
    }
    if (this.connected) {
      this.emitConnectionState(false, null);
    }
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    this.pingTimer = setInterval(() => {
      if (this.socket?.readyState === WebSocket.OPEN) {
        this.sendFrame({ _tag: "Ping" });
      }
    }, this.pingIntervalMs);
  }

  private stopKeepalive(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== null) return;
    const delay = Math.min(
      this.reconnectBaseDelayMs * 2 ** this.reconnectAttempts,
      this.reconnectMaxDelayMs,
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) return;
      void this.connect().catch(() => {
        // Reconnect loop continues via close handler or next timer.
      });
    }, delay);
  }

  private clearActiveStreamIds(): void {
    this.activeStreams.clear();
    for (const entry of this.desiredStreams.values()) {
      entry.activeId = null;
      if (entry.resubscribeTimer !== null) {
        clearTimeout(entry.resubscribeTimer);
        entry.resubscribeTimer = null;
      }
    }
  }

  private sendFrame(
    frame: T3RpcRequestFrame | T3RpcAckFrame | T3RpcInterruptFrame | T3RpcPingFrame,
  ): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw new Error("T3 WS socket is not open.");
    }
    this.socket.send(JSON.stringify(frame));
  }

  private failAllInFlight(error: Error): void {
    for (const [id, entry] of this.pendingUnary) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pendingUnary.delete(id);
    }
  }

  private handleRawMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const frames: readonly unknown[] = Array.isArray(parsed) ? parsed : [parsed];
    for (const frame of frames) {
      this.handleServerFrame(frame as T3RpcServerFrame);
    }
  }

  private scheduleStreamResubscribe(entry: DesiredStreamEntry): void {
    if (this.closed || !this.desiredStreams.has(entry.handle)) return;
    if (entry.resubscribeTimer !== null) return;
    const delay = Math.min(
      this.streamResubscribeBaseDelayMs * 2 ** entry.resubscribeAttempts,
      this.streamResubscribeMaxDelayMs,
    );
    entry.resubscribeAttempts += 1;
    entry.resubscribeTimer = setTimeout(() => {
      entry.resubscribeTimer = null;
      if (this.closed || !this.desiredStreams.has(entry.handle)) return;
      if (!this.connected || this.socket?.readyState !== WebSocket.OPEN) return;
      this.openStreamEntry(entry);
    }, delay);
  }

  private handleServerFrame(frame: T3RpcServerFrame): void {
    if (!frame || typeof frame !== "object" || !("_tag" in frame)) return;
    switch (frame._tag) {
      case "Pong":
        return;
      case "Chunk": {
        const key = String(frame.requestId);
        // Acknowledge every streamed chunk immediately per Effect-RPC flow control.
        if (this.socket?.readyState === WebSocket.OPEN) {
          this.sendFrame({ _tag: "Ack", requestId: frame.requestId });
        }
        const entry = this.activeStreams.get(key);
        if (entry && Array.isArray(frame.values)) {
          entry.resubscribeAttempts = 0;
          for (const value of frame.values) {
            entry.onValue(value);
          }
        }
        return;
      }
      case "Exit": {
        const key = String(frame.requestId);
        const unary = this.pendingUnary.get(key);
        if (unary) {
          clearTimeout(unary.timer);
          this.pendingUnary.delete(key);
          if (frame.exit._tag === "Success") {
            unary.resolve(frame.exit.value);
          } else {
            unary.reject(new T3RpcError(formatFailureCause(frame.exit.cause), frame.exit.cause));
          }
          return;
        }
        const entry = this.activeStreams.get(key);
        if (entry) {
          this.activeStreams.delete(key);
          if (entry.activeId === key) {
            entry.activeId = null;
          }
          if (this.connected && this.desiredStreams.has(entry.handle)) {
            this.scheduleStreamResubscribe(entry);
          }
        }
        return;
      }
      case "ClientProtocolError": {
        const message = `T3 RPC protocol error: ${formatFailureCause(frame.error)}`;
        const ids = frame.requestIds?.map(String);
        if (ids && ids.length > 0) {
          for (const id of ids) {
            const unary = this.pendingUnary.get(id);
            if (unary) {
              clearTimeout(unary.timer);
              this.pendingUnary.delete(id);
              unary.reject(new Error(message));
            }
            const entry = this.activeStreams.get(id);
            if (entry) {
              this.activeStreams.delete(id);
              if (entry.activeId === id) entry.activeId = null;
              this.scheduleStreamResubscribe(entry);
            }
          }
        } else {
          this.failAllInFlight(new Error(message));
        }
        return;
      }
      case "Defect": {
        this.lastError = `T3 RPC server defect: ${formatFailureCause(frame.defect)}`;
        return;
      }
      default:
        return;
    }
  }

  request<T = unknown>(tag: string, payload: unknown): Promise<T> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`Cannot invoke ${tag}: T3 WS is not connected.`));
    }
    const id = String(this.nextRequestId++);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingUnary.delete(id);
        reject(new Error(`T3 RPC request ${tag} timed out after ${this.requestTimeoutMs}ms.`));
      }, this.requestTimeoutMs);

      this.pendingUnary.set(id, {
        kind: "unary",
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      try {
        this.sendFrame({
          _tag: "Request",
          id,
          tag,
          payload,
          headers: [],
        });
      } catch (error) {
        clearTimeout(timer);
        this.pendingUnary.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private openStreamEntry(entry: DesiredStreamEntry): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return;
    }
    if (entry.activeId !== null) {
      this.activeStreams.delete(entry.activeId);
    }
    const id = String(this.nextRequestId++);
    entry.activeId = id;
    this.activeStreams.set(id, entry);
    this.sendFrame({
      _tag: "Request",
      id,
      tag: entry.tag,
      payload: entry.payload,
      headers: [],
    });
  }

  private resubscribeAllStreams(): void {
    this.clearActiveStreamIds();
    for (const desired of this.desiredStreams.values()) {
      desired.resubscribeAttempts = 0;
      this.openStreamEntry(desired);
    }
  }

  subscribeStream(
    tag: string,
    payload: unknown,
    onValue: (value: unknown) => void,
  ): T3StreamSubscription {
    const handle = this.nextStreamHandle++;
    const entry: DesiredStreamEntry = {
      handle,
      tag,
      payload,
      onValue,
      activeId: null,
      resubscribeAttempts: 0,
      resubscribeTimer: null,
    };
    this.desiredStreams.set(handle, entry);
    this.openStreamEntry(entry);

    return {
      close: () => {
        this.desiredStreams.delete(handle);
        if (entry.resubscribeTimer !== null) {
          clearTimeout(entry.resubscribeTimer);
          entry.resubscribeTimer = null;
        }
        const currentId = entry.activeId;
        entry.activeId = null;
        if (currentId !== null) {
          this.activeStreams.delete(currentId);
          if (this.socket?.readyState === WebSocket.OPEN) {
            try {
              this.sendFrame({ _tag: "Interrupt", requestId: currentId });
            } catch {
              // Ignore interrupt failure on closing socket.
            }
          }
        }
      },
    };
  }

  // ── Typed T3 Code RPC Operations ────────────────────────────────────

  getConfig(): Promise<T3ServerConfigResult> {
    return this.request<T3ServerConfigResult>("server.getConfig", {});
  }

  setProjectMcpServer(
    projectId: string,
    name: string,
    server: T3McpServerOverrideInput,
  ): Promise<unknown> {
    return this.request("server.updateSettings", {
      patch: {
        setProjectMcpServer: {
          projectId,
          name,
          server,
        },
      },
    });
  }

  createProject(input: {
    readonly commandId: string;
    readonly projectId: string;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly createWorkspaceRootIfMissing?: boolean;
  }): Promise<T3ProjectSummary> {
    return this.request<T3ProjectSummary>("projects.mutate", {
      type: "project.create",
      commandId: input.commandId,
      projectId: input.projectId,
      title: input.title,
      workspaceRoot: input.workspaceRoot,
      ...(input.createWorkspaceRootIfMissing !== undefined
        ? { createWorkspaceRootIfMissing: input.createWorkspaceRootIfMissing }
        : {}),
    });
  }

  dispatchCommand(command: Record<string, unknown>): Promise<unknown> {
    return this.request("orchestration.dispatchCommand", command);
  }

  launchThread(input: T3ThreadLaunchInput): Promise<unknown> {
    return this.request("orchestration.launchThread", input);
  }

  getThreadProjection(
    threadId: string,
    options?: { readonly fields?: readonly string[] },
  ): Promise<T3ThreadProjectionResult> {
    return this.request<T3ThreadProjectionResult>("orchestration.getThreadProjection", {
      threadId,
      ...(options?.fields !== undefined ? { fields: options.fields } : {}),
    });
  }

  subscribeShell(onItem: (item: Record<string, unknown>) => void): T3StreamSubscription {
    return this.subscribeStream("orchestration.subscribeShell", {}, (value) => {
      if (value && typeof value === "object") {
        onItem(value as Record<string, unknown>);
      }
    });
  }

  subscribeThread(
    threadId: string,
    onItem: (item: Record<string, unknown>) => void,
  ): T3StreamSubscription {
    return this.subscribeStream("orchestration.subscribeThread", { threadId }, (value) => {
      if (value && typeof value === "object") {
        onItem(value as Record<string, unknown>);
      }
    });
  }
}
