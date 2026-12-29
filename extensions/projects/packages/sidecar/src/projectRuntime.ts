/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/global-console -- standalone non-Effect sidecar orchestration runtime */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  ArchiveChannelResponse,
  Channel,
  ChannelControlResponse,
  ChannelStateSnapshot,
  ChannelUsageResponse,
  CreateChannelRequest,
  DecisionCard,
  DecisionOption,
  DecisionQuestion,
  HealthStatus,
  ManagedThread,
  ModelSelectionRef,
  OutputFileContentResponse,
  ProjectMessage,
  ProviderOptionChoice,
  ProviderOptionDescriptor,
  ProviderOptionSelectionValue,
  RespondDecisionRequest,
  RuntimeMode,
  SidecarWsEvent,
  T3MetaSnapshot,
  T3ModelOption,
  T3ProjectOption,
  T3ProviderOption,
  ThreadActionKind,
  UpdateChannelRequest,
} from "@t3-projects/contracts";

import { SIDECAR_VERSION, type SidecarConfig } from "./config.ts";
import { ensureCoordinatorWorkspace } from "./coordinatorWorkspace.ts";
import { generateId, ProjectsDb } from "./db.ts";
import { readOutputFileContent } from "./filePreview.ts";
import { HearthbotMcpService, type StartWorkerThreadRequest } from "./hearthbotMcp.ts";
import { HttpError } from "./httpError.ts";
import { RelayAndApprovalsRouter, type IncomingRuntimeRequest } from "./relayAndApprovals.ts";
import type {
  T3BackendClient,
  T3McpServerOverrideInput,
  T3ServerModelCapabilities,
  T3ServerProviderSummary,
  T3StreamSubscription,
  T3ThreadProjectionResult,
  T3ThreadRunSummary,
} from "./t3Client.ts";
import { computeChannelUsage } from "./usage.ts";
import { WakeEngine, type RunTerminalStatus } from "./wakeEngine.ts";

export const MANAGED_THREAD_TAG = "t3-projects";
const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);
const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);
const ALL_RUNTIME_MODES: readonly RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

interface CachedShellThreadState {
  pendingBackgroundTasksCount: number;
  lastError: string | null;
}

export interface ProjectRuntimeOptions {
  readonly config: SidecarConfig;
  readonly db: ProjectsDb;
  readonly t3: T3BackendClient;
  readonly nowMs?: () => number;
  readonly schedulerIntervalMs?: number;
  readonly maxConsecutiveAutoWakes?: number;
}

function extractUserInputQuestions(rawQuestions: unknown): readonly DecisionQuestion[] {
  if (!Array.isArray(rawQuestions)) return [];
  const questions: DecisionQuestion[] = [];
  for (const entry of rawQuestions) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.id !== "string" || rec.id.trim().length === 0) continue;
    if (typeof rec.question !== "string" || rec.question.trim().length === 0) continue;

    const options: DecisionOption[] = [];
    if (Array.isArray(rec.options)) {
      for (const opt of rec.options) {
        if (!opt || typeof opt !== "object") continue;
        const optRec = opt as Record<string, unknown>;
        if (typeof optRec.label !== "string" || optRec.label.trim().length === 0) continue;
        const optId =
          typeof optRec.value === "string" && optRec.value.trim().length > 0
            ? optRec.value
            : optRec.label;
        options.push({
          id: optId,
          label: optRec.label,
          ...(typeof optRec.description === "string" ? { description: optRec.description } : {}),
        });
      }
    }

    questions.push({
      id: rec.id,
      ...(typeof rec.header === "string" && rec.header.trim().length > 0
        ? { header: rec.header }
        : {}),
      question: rec.question,
      options,
      ...(typeof rec.multiSelect === "boolean" ? { multiSelect: rec.multiSelect } : {}),
    });
  }
  return questions;
}

function normalizeAccentColor(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return /^#[0-9a-fA-F]{6}$/u.test(trimmed) ? trimmed : undefined;
}

function sanitizeOptionDescriptors(
  raw: readonly unknown[] | undefined,
): readonly ProviderOptionDescriptor[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const descriptors: ProviderOptionDescriptor[] = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const label = typeof rec.label === "string" ? rec.label.trim() : "";
    if (!id || !label) continue;
    const description =
      typeof rec.description === "string" && rec.description.trim().length > 0
        ? rec.description.trim()
        : undefined;

    if (rec.type === "select" && Array.isArray(rec.options)) {
      const choices: ProviderOptionChoice[] = [];
      for (const rawChoice of rec.options) {
        if (!rawChoice || typeof rawChoice !== "object") continue;
        const choiceRec = rawChoice as Record<string, unknown>;
        const choiceId = typeof choiceRec.id === "string" ? choiceRec.id.trim() : "";
        const choiceLabel = typeof choiceRec.label === "string" ? choiceRec.label.trim() : "";
        if (!choiceId || !choiceLabel) continue;
        const choiceDesc =
          typeof choiceRec.description === "string" && choiceRec.description.trim().length > 0
            ? choiceRec.description.trim()
            : undefined;
        choices.push({
          id: choiceId,
          label: choiceLabel,
          ...(choiceDesc !== undefined ? { description: choiceDesc } : {}),
          ...(typeof choiceRec.isDefault === "boolean" ? { isDefault: choiceRec.isDefault } : {}),
        });
      }
      const currentValue =
        typeof rec.currentValue === "string" && rec.currentValue.trim().length > 0
          ? rec.currentValue.trim()
          : undefined;
      const promptInjectedValues = Array.isArray(rec.promptInjectedValues)
        ? rec.promptInjectedValues
            .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
            .map((v) => v.trim())
        : undefined;
      const role = rec.role === "reasoning" || rec.role === "mode" ? rec.role : undefined;

      descriptors.push({
        id,
        label,
        ...(description !== undefined ? { description } : {}),
        type: "select",
        options: choices,
        ...(currentValue !== undefined ? { currentValue } : {}),
        ...(promptInjectedValues && promptInjectedValues.length > 0
          ? { promptInjectedValues }
          : {}),
        ...(role !== undefined ? { role } : {}),
      });
      continue;
    }

    if (rec.type === "boolean") {
      descriptors.push({
        id,
        label,
        ...(description !== undefined ? { description } : {}),
        type: "boolean",
        ...(typeof rec.currentValue === "boolean" ? { currentValue: rec.currentValue } : {}),
        ...(rec.role === "mode" ? { role: "mode" } : {}),
      });
    }
  }

  return descriptors.length > 0 ? descriptors : undefined;
}

function resolveModelOptionDescriptors(
  capabilities: T3ServerModelCapabilities | null | undefined,
  profiles: Readonly<Record<string, readonly ProviderOptionDescriptor[]>> | undefined,
): readonly ProviderOptionDescriptor[] | undefined {
  if (!capabilities) return undefined;
  const profileId = capabilities.optionProfileId;
  if (typeof profileId === "string" && profiles && Object.hasOwn(profiles, profileId)) {
    return sanitizeOptionDescriptors(profiles[profileId]);
  }
  return sanitizeOptionDescriptors(capabilities.optionDescriptors);
}

function isProviderAvailable(provider: T3ServerProviderSummary): boolean {
  if (provider.enabled === false) return false;
  if (provider.installed === false) return false;
  if (provider.status === "disabled" || provider.status === "error") return false;
  if (provider.availability === "unavailable") return false;
  return true;
}

function normalizeWireModelSelection(selection: ModelSelectionRef): ModelSelectionRef {
  if (!selection.options) {
    return { instanceId: selection.instanceId, model: selection.model };
  }
  const cleaned: Record<string, ProviderOptionSelectionValue> = {};
  for (const key of Object.keys(selection.options).sort()) {
    const trimmedKey = key.trim();
    if (!trimmedKey) continue;
    const val = selection.options[key];
    if (typeof val === "string") {
      const trimmedVal = val.trim();
      if (trimmedVal) cleaned[trimmedKey] = trimmedVal;
    } else if (typeof val === "boolean") {
      cleaned[trimmedKey] = val;
    }
  }
  return {
    instanceId: selection.instanceId,
    model: selection.model,
    ...(Object.keys(cleaned).length > 0 ? { options: cleaned } : {}),
  };
}

function extractSupportsFeedback(responseCapability: unknown): boolean {
  if (!responseCapability || typeof responseCapability !== "object") return false;
  const rec = responseCapability as Record<string, unknown>;
  return rec.type === "live" && rec.supportsFeedback === true;
}

function resolveWorktreeBaseRef(workspaceRoot: string): string | null {
  try {
    const branch = NodeChildProcess.execFileSync(
      "git",
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      { cwd: workspaceRoot, encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (branch) return branch;
  } catch {
    // Detached HEAD or non-git directory; fall through to rev-parse check.
  }
  try {
    const commit = NodeChildProcess.execFileSync(
      "git",
      ["rev-parse", "--verify", "--quiet", "HEAD"],
      {
        cwd: workspaceRoot,
        encoding: "utf8",
        timeout: 3_000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    if (commit) return "HEAD";
  } catch {
    return null;
  }
  return null;
}

function buildIncomingRequestFromTurnItem(
  t3ThreadId: string,
  turnItem: Record<string, unknown>,
  userOnly = false,
  supportsFeedback?: boolean,
): IncomingRuntimeRequest | null {
  // Ignore non-waiting items (e.g. historical resolved/expired approval_request turn items).
  if (turnItem.status !== "waiting") return null;

  if (turnItem.type === "approval_request" && typeof turnItem.requestId === "string") {
    const options = Array.isArray(turnItem.options)
      ? turnItem.options
          .map((opt) => {
            if (!opt || typeof opt !== "object") return null;
            const rec = opt as Record<string, unknown>;
            if (typeof rec.decision !== "string" || typeof rec.label !== "string") return null;
            return { id: rec.decision, label: rec.label } satisfies DecisionOption;
          })
          .filter((entry): entry is DecisionOption => entry !== null)
      : undefined;

    return {
      t3ThreadId,
      requestId: turnItem.requestId,
      kind: typeof turnItem.requestKind === "string" ? turnItem.requestKind : "permission",
      hasStructuredItem: true,
      ...(supportsFeedback !== undefined ? { supportsFeedback } : {}),
      userOnly,
      appName: typeof turnItem.appName === "string" ? turnItem.appName : null,
      prompt: typeof turnItem.prompt === "string" ? turnItem.prompt : null,
      reason: typeof turnItem.reason === "string" ? turnItem.reason : null,
      ...(options && options.length > 0 ? { options } : {}),
    };
  }

  if (turnItem.type === "user_input_request" && typeof turnItem.requestId === "string") {
    const questions = extractUserInputQuestions(turnItem.questions);
    const first = questions[0];
    return {
      t3ThreadId,
      requestId: turnItem.requestId,
      kind: "user_input",
      hasStructuredItem: true,
      userOnly,
      prompt: first?.question ?? "Worker requested user input.",
      questions,
      ...(first && first.options.length > 0 ? { options: first.options } : {}),
    };
  }

  return null;
}

export class ProjectRuntime {
  readonly config: SidecarConfig;
  readonly db: ProjectsDb;
  readonly t3: T3BackendClient;
  readonly wakeEngine: WakeEngine;
  readonly relay: RelayAndApprovalsRouter;
  readonly mcp: HearthbotMcpService;

  private readonly nowMs: () => number;
  private readonly startedAtMs: number;
  private readonly schedulerIntervalMs: number;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private shellSubscription: T3StreamSubscription | null = null;
  private readonly threadSubscriptions = new Map<string, T3StreamSubscription>();
  private readonly projectsById = new Map<string, T3ProjectOption>();
  private readonly shellThreadState = new Map<string, CachedShellThreadState>();
  private providersCache: readonly T3ProviderOption[] = [];
  private coordinatorParentProjectId: string | null = null;
  private readonly wsListeners = new Set<(event: SidecarWsEvent) => void>();
  private readonly handledTerminalRuns = new Set<string>();
  private readonly runtimeRequestSupportsFeedback = new Map<string, boolean>();
  private connectionUnsubscribe: (() => void) | null = null;

  constructor(options: ProjectRuntimeOptions) {
    this.config = options.config;
    this.db = options.db;
    this.t3 = options.t3;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.startedAtMs = this.nowMs();
    this.schedulerIntervalMs = options.schedulerIntervalMs ?? 1_000;

    this.wakeEngine = new WakeEngine({
      db: this.db,
      nowMs: this.nowMs,
      ...(options.maxConsecutiveAutoWakes !== undefined
        ? { maxConsecutiveAutoWakes: options.maxConsecutiveAutoWakes }
        : {}),
      dispatchWake: async ({ thread, wake, messageId, envelopeText }) => {
        const useWorktreeLaunch =
          thread.role === "worker" &&
          wake.kind === "bootstrap" &&
          thread.workspaceMode === "worktree" &&
          thread.worktreePath === null;

        if (useWorktreeLaunch) {
          const channel = this.db.getChannel(thread.channelId);
          if (!channel) {
            throw new Error(`Channel ${thread.channelId} not found for worktree launch.`);
          }
          // Worktree preparation runs through launchThread, not message.dispatch defer_start.
          const baseRef = resolveWorktreeBaseRef(channel.targetWorkspaceRoot) ?? "HEAD";
          await this.t3.launchThread({
            commandId: wake.commandId,
            creationSource: "mcp",
            threadId: thread.t3ThreadId,
            reuseExistingThread: true,
            projectId: channel.targetT3ProjectId,
            title: thread.title,
            modelSelection: normalizeWireModelSelection(thread.modelSelection),
            runtimeMode: channel.defaultRuntimeMode,
            interactionMode: "default",
            workspaceStrategy: { type: "worktree", baseRef },
            initialMessage: {
              messageId,
              text: envelopeText,
              attachments: [],
            },
          });
          return {};
        }

        await this.t3.dispatchCommand({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "mcp",
          commandId: wake.commandId,
          threadId: thread.t3ThreadId,
          messageId,
          text: envelopeText,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        return {};
      },
      onChannelChanged: (channelId, reason) => {
        this.broadcastChannelUpdate(channelId, reason);
      },
    });

    this.relay = new RelayAndApprovalsRouter({
      db: this.db,
      t3: this.t3,
      wakeEngine: this.wakeEngine,
      nowMs: this.nowMs,
      onChannelChanged: (channelId, reason) => {
        this.broadcastChannelUpdate(channelId, reason);
      },
    });

    this.mcp = new HearthbotMcpService({
      db: this.db,
      wakeEngine: this.wakeEngine,
      relay: this.relay,
      nowMs: this.nowMs,
      startWorkerThread: (input) => this.startWorkerThread(input),
      onChannelChanged: (channelId, reason) => {
        this.broadcastChannelUpdate(channelId, reason);
      },
    });
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  private runSafe(label: string, promise: Promise<unknown>): void {
    promise.catch((error: unknown) => {
      console.error(
        `[t3-projects-sidecar] ${label} failed:`,
        error instanceof Error ? error.message : String(error),
      );
    });
  }

  subscribeEvents(listener: (event: SidecarWsEvent) => void): () => void {
    this.wsListeners.add(listener);
    return () => {
      this.wsListeners.delete(listener);
    };
  }

  private emitEvent(event: SidecarWsEvent): void {
    for (const listener of this.wsListeners) {
      listener(event);
    }
  }

  private broadcastChannelUpdate(channelId: string, reason: string): void {
    const state = this.getChannelState(channelId);
    const timestamp = this.nowIso();
    if (state) {
      this.emitEvent({ type: "channel_updated", channelId, state, timestamp });
    } else {
      this.emitEvent({ type: "state_invalidated", channelId, reason, timestamp });
    }
  }

  start(): void {
    if (!this.connectionUnsubscribe) {
      this.connectionUnsubscribe = this.t3.onConnectionChange((connected) => {
        this.emitEvent({
          type: "health_updated",
          health: this.getHealthStatus(this.config.port),
          timestamp: this.nowIso(),
        });
        if (connected) {
          this.runSafe("onT3Connected", this.onT3Connected());
        }
      });
    }

    if (this.t3.isConnected()) {
      this.runSafe("onT3Connected", this.onT3Connected());
    }

    if (this.schedulerIntervalMs > 0 && this.schedulerTimer === null) {
      this.schedulerTimer = setInterval(() => {
        this.runSafe("tickScheduledWakes", this.wakeEngine.tickScheduledWakes());
      }, this.schedulerIntervalMs);
    }
  }

  stop(): void {
    if (this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.shellSubscription?.close();
    this.shellSubscription = null;
    for (const sub of this.threadSubscriptions.values()) {
      sub.close();
    }
    this.threadSubscriptions.clear();
    this.connectionUnsubscribe?.();
    this.connectionUnsubscribe = null;
  }

  async onT3Connected(): Promise<void> {
    try {
      await this.refreshT3Config();
    } catch {
      // Keep running even if config fetch fails temporarily.
    }

    if (!this.shellSubscription) {
      this.shellSubscription = this.t3.subscribeShell((item) => {
        this.handleShellStreamItem(item);
      });
    }

    // Reconcile from each subscribeThread initial snapshot (no duplicate getThreadProjection).
    for (const thread of this.db.listAllManagedThreads()) {
      const channel = this.db.getChannel(thread.channelId);
      if (!channel || channel.archivedAt !== null) continue;
      if (thread.role === "worker" && thread.archivedAt !== null) continue;
      this.ensureThreadSubscribed(thread.t3ThreadId);
    }

    await this.wakeEngine.replayUndispatchedActiveWakes();
  }

  async refreshT3Config(): Promise<void> {
    if (!this.t3.isConnected()) return;
    const serverConfig = await this.t3.getConfig();
    const providers = serverConfig.providers ?? [];
    const profiles = serverConfig.modelCapabilityProfiles;
    this.providersCache = providers.map((provider): T3ProviderOption => {
      const accentColor = normalizeAccentColor(provider.accentColor);
      const models: T3ModelOption[] = [];
      for (const m of provider.models ?? []) {
        const id = m.slug ?? m.id ?? "";
        if (!id) continue;
        const shortName = m.shortName?.trim() || undefined;
        const subProvider = m.subProvider?.trim() || undefined;
        const optionDescriptors = resolveModelOptionDescriptors(m.capabilities, profiles);
        models.push({
          id,
          label: m.name ?? id,
          ...(shortName !== undefined ? { shortName } : {}),
          ...(subProvider !== undefined ? { subProvider } : {}),
          ...(m.badge === "new" ? { badge: "new" } : {}),
          ...(typeof m.isDefault === "boolean" ? { isDefault: m.isDefault } : {}),
          ...(typeof m.isLegacy === "boolean" ? { isLegacy: m.isLegacy } : {}),
          ...(optionDescriptors !== undefined ? { optionDescriptors } : {}),
        });
      }
      return {
        instanceId: provider.instanceId,
        driver: provider.driver,
        displayName: provider.displayName ?? provider.instanceId,
        available: isProviderAvailable(provider),
        ...(typeof provider.enabled === "boolean" ? { enabled: provider.enabled } : {}),
        ...(typeof provider.installed === "boolean" ? { installed: provider.installed } : {}),
        ...(typeof provider.status === "string" ? { status: provider.status } : {}),
        ...(accentColor !== undefined ? { accentColor } : {}),
        models,
        supportedRuntimeModes:
          provider.supportedRuntimeModes?.filter((mode): mode is RuntimeMode =>
            ALL_RUNTIME_MODES.includes(mode as RuntimeMode),
          ) ?? ALL_RUNTIME_MODES,
      };
    });
  }

  private ensureThreadSubscribed(t3ThreadId: string): void {
    if (this.threadSubscriptions.has(t3ThreadId)) return;
    const sub = this.t3.subscribeThread(t3ThreadId, (item) => {
      this.handleThreadStreamItem(t3ThreadId, item);
    });
    this.threadSubscriptions.set(t3ThreadId, sub);
  }

  private unsubscribeThread(t3ThreadId: string): void {
    const sub = this.threadSubscriptions.get(t3ThreadId);
    if (sub) {
      sub.close();
      this.threadSubscriptions.delete(t3ThreadId);
    }
  }

  private handleShellStreamItem(item: Record<string, unknown>): void {
    const kind = item.kind;
    if (kind === "snapshot" && item.snapshot && typeof item.snapshot === "object") {
      const snap = item.snapshot as Record<string, unknown>;
      if (Array.isArray(snap.projects)) {
        this.projectsById.clear();
        for (const project of snap.projects) {
          this.ingestShellProject(project);
        }
      }
      if (Array.isArray(snap.threads)) {
        for (const thread of snap.threads) {
          this.ingestShellThread(thread);
        }
      }
      return;
    }

    if (kind === "project.updated") {
      this.ingestShellProject(item.project);
      return;
    }

    if (kind === "project.removed" && typeof item.projectId === "string") {
      this.projectsById.delete(item.projectId);
      return;
    }

    if (kind === "thread.updated") {
      this.ingestShellThread(item.thread);
      return;
    }

    if (kind === "thread.patched" && typeof item.threadId === "string") {
      const patch = item.patch;
      if (patch && typeof patch === "object") {
        this.ingestShellThread({ id: item.threadId, ...(patch as Record<string, unknown>) });
      }
    }
  }

  private ingestShellProject(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const proj = raw as Record<string, unknown>;
    if (
      typeof proj.id !== "string" ||
      typeof proj.title !== "string" ||
      typeof proj.workspaceRoot !== "string"
    ) {
      return;
    }
    this.projectsById.set(proj.id, {
      id: proj.id,
      title: proj.title,
      workspaceRoot: proj.workspaceRoot,
    });
    if (
      NodePath.resolve(proj.workspaceRoot) === NodePath.resolve(this.config.coordinatorsRootDir)
    ) {
      this.coordinatorParentProjectId = proj.id;
    }
  }

  private ingestShellThread(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const shell = raw as Record<string, unknown>;
    if (typeof shell.id !== "string") return;
    const managed = this.db.getThreadByT3ThreadId(shell.id);
    if (!managed) return;

    const prevShell = this.shellThreadState.get(shell.id) ?? {
      pendingBackgroundTasksCount: 0,
      lastError: null,
    };
    const nextPendingBg = Array.isArray(shell.pendingBackgroundTasks)
      ? shell.pendingBackgroundTasks.length
      : prevShell.pendingBackgroundTasksCount;
    const nextLastError =
      typeof shell.lastError === "string" || shell.lastError === null
        ? shell.lastError
        : prevShell.lastError;
    this.shellThreadState.set(shell.id, {
      pendingBackgroundTasksCount: nextPendingBg,
      lastError: nextLastError,
    });

    if (prevShell.pendingBackgroundTasksCount > 0 && nextPendingBg === 0) {
      this.runSafe(
        "handlePendingBackgroundTasksDrained",
        this.wakeEngine.handlePendingBackgroundTasksDrained(shell.id),
      );
    }

    const worktreePath =
      typeof shell.worktreePath === "string" || shell.worktreePath === null
        ? shell.worktreePath
        : undefined;
    const branch =
      typeof shell.branch === "string" || shell.branch === null ? shell.branch : undefined;

    if (worktreePath !== undefined || branch !== undefined) {
      this.db.updateThread(managed.id, {
        ...(worktreePath !== undefined ? { worktreePath } : {}),
        ...(branch !== undefined ? { branch } : {}),
        nowIso: this.nowIso(),
      });
    }

    if (shell.pendingRuntimeRequest && typeof shell.pendingRuntimeRequest === "object") {
      const pending = shell.pendingRuntimeRequest as Record<string, unknown>;
      if (typeof pending.id === "string" && typeof pending.kind === "string") {
        this.runSafe(
          "resolveAndHandleRuntimeRequest",
          this.resolveAndHandleRuntimeRequest(shell.id, {
            t3ThreadId: shell.id,
            requestId: pending.id,
            kind: pending.kind,
            hasStructuredItem: false,
            userOnly: pending.userOnly === true,
          }),
        );
      }
    }
  }

  private handleThreadStreamItem(t3ThreadId: string, item: Record<string, unknown>): void {
    if (item.kind === "snapshot" && item.projection && typeof item.projection === "object") {
      this.runSafe(
        "reconcileProjection",
        this.reconcileProjection(t3ThreadId, item.projection as T3ThreadProjectionResult),
      );
      return;
    }

    if (item.kind !== "event" || !item.event || typeof item.event !== "object") return;
    const event = item.event as Record<string, unknown>;
    const eventType = event.type;
    const payload =
      event.payload && typeof event.payload === "object"
        ? (event.payload as Record<string, unknown>)
        : null;
    if (!payload) return;

    if (eventType === "run.updated" && typeof payload.status === "string") {
      const status = payload.status;
      if (TERMINAL_RUN_STATUSES.has(status)) {
        const runId = typeof payload.id === "string" ? payload.id : "";
        const dedupeKey = `${t3ThreadId}:${runId}:${status}`;
        if (runId && this.handledTerminalRuns.has(dedupeKey)) return;
        if (runId) this.handledTerminalRuns.add(dedupeKey);

        const cachedShell = this.shellThreadState.get(t3ThreadId);
        const failure =
          payload.failure && typeof payload.failure === "object"
            ? (payload.failure as Record<string, unknown>)
            : null;
        const userMessageId =
          typeof payload.userMessageId === "string" ? payload.userMessageId : null;

        this.runSafe(
          "handleRunTerminal",
          this.wakeEngine.handleRunTerminal({
            t3ThreadId,
            runId,
            userMessageId,
            status: status as RunTerminalStatus,
            pendingBackgroundTasksCount: cachedShell?.pendingBackgroundTasksCount ?? 0,
            errorMessage:
              (typeof failure?.message === "string" ? failure.message : null) ??
              cachedShell?.lastError ??
              null,
          }),
        );
      }
      return;
    }

    if (eventType === "runtime-request.updated" && typeof payload.id === "string") {
      const reqStatus = payload.status;
      if (reqStatus === "pending" && typeof payload.kind === "string") {
        const supportsFeedback = extractSupportsFeedback(payload.responseCapability);
        this.runtimeRequestSupportsFeedback.set(payload.id, supportsFeedback);
        this.runSafe(
          "resolveAndHandleRuntimeRequest",
          this.resolveAndHandleRuntimeRequest(t3ThreadId, {
            t3ThreadId,
            requestId: payload.id,
            kind: payload.kind,
            hasStructuredItem: false,
            supportsFeedback,
          }),
        );
      } else if (reqStatus === "resolved" || reqStatus === "expired" || reqStatus === "cancelled") {
        this.runtimeRequestSupportsFeedback.delete(payload.id);
        this.relay.handleExternalRuntimeRequestResolution(t3ThreadId, payload.id, reqStatus);
      }
      return;
    }

    if (eventType === "turn-item.updated") {
      this.handleTurnItemForRuntimeRequest(t3ThreadId, payload);
    }
  }

  private handleTurnItemForRuntimeRequest(
    t3ThreadId: string,
    turnItem: Record<string, unknown>,
  ): void {
    const requestId = typeof turnItem.requestId === "string" ? turnItem.requestId : null;
    const supportsFeedback =
      requestId !== null ? this.runtimeRequestSupportsFeedback.get(requestId) : undefined;
    const incoming = buildIncomingRequestFromTurnItem(
      t3ThreadId,
      turnItem,
      false,
      supportsFeedback,
    );
    if (!incoming) return;
    this.runSafe("handlePendingRuntimeRequest", this.relay.handlePendingRuntimeRequest(incoming));
  }

  private async resolveAndHandleRuntimeRequest(
    t3ThreadId: string,
    summary: IncomingRuntimeRequest,
  ): Promise<void> {
    let enriched = summary;
    if (summary.hasStructuredItem !== true && this.t3.isConnected()) {
      try {
        const projection = await this.t3.getThreadProjection(t3ThreadId);
        const matchingReq = (projection.runtimeRequests ?? []).find(
          (req) => req.id === summary.requestId,
        );
        const supportsFeedback = matchingReq
          ? extractSupportsFeedback(matchingReq.responseCapability)
          : summary.supportsFeedback;
        if (supportsFeedback !== undefined) {
          this.runtimeRequestSupportsFeedback.set(summary.requestId, supportsFeedback);
        }
        const matchingItem = (projection.turnItems ?? []).find(
          (item) => item.requestId === summary.requestId && item.status === "waiting",
        );
        if (matchingItem) {
          const structured = buildIncomingRequestFromTurnItem(
            t3ThreadId,
            matchingItem,
            summary.userOnly === true,
            supportsFeedback,
          );
          if (structured) enriched = structured;
        }
      } catch {
        // Leave hasStructuredItem=false so coordinator/user_input safely wait for turn item arrival.
      }
    }
    await this.relay.handlePendingRuntimeRequest(enriched);
  }

  async reconcileAllManagedThreads(): Promise<void> {
    if (!this.t3.isConnected()) return;
    await this.wakeEngine.replayUndispatchedActiveWakes();

    for (const thread of this.db.listAllManagedThreads()) {
      try {
        const projection = await this.t3.getThreadProjection(thread.t3ThreadId);
        await this.reconcileProjection(thread.t3ThreadId, projection);
      } catch {
        // Ignore single-thread reconciliation failures (e.g., thread deleted externally).
      }
    }
  }

  async reconcileProjection(
    t3ThreadId: string,
    projection: T3ThreadProjectionResult,
  ): Promise<void> {
    const managed = this.db.getThreadByT3ThreadId(t3ThreadId);
    if (!managed) return;

    const runtimeRequests = projection.runtimeRequests ?? [];
    const requestById = new Map(runtimeRequests.map((req) => [req.id, req]));
    const pendingIds = new Set(
      runtimeRequests.filter((req) => req.status === "pending").map((req) => req.id),
    );

    // Close any open runtime_request decisions that were resolved/expired/cancelled externally.
    for (const openDecision of this.db.listOpenRuntimeRequestDecisionsForThread(managed.id)) {
      if (!openDecision.runtimeRequestId) continue;
      if (pendingIds.has(openDecision.runtimeRequestId)) continue;
      const remote = requestById.get(openDecision.runtimeRequestId);
      const externalStatus =
        remote?.status === "resolved" ||
        remote?.status === "expired" ||
        remote?.status === "cancelled"
          ? remote.status
          : "expired";
      this.relay.handleExternalRuntimeRequestResolution(
        t3ThreadId,
        openDecision.runtimeRequestId,
        externalStatus,
      );
    }

    const waitingItemsByRequestId = new Map<string, Record<string, unknown>>();
    for (const item of projection.turnItems ?? []) {
      if (typeof item.requestId === "string" && item.status === "waiting") {
        waitingItemsByRequestId.set(item.requestId, item);
      }
    }

    for (const req of runtimeRequests) {
      if (req.status !== "pending") continue;
      const supportsFeedback = extractSupportsFeedback(req.responseCapability);
      this.runtimeRequestSupportsFeedback.set(req.id, supportsFeedback);
      const waitingItem = waitingItemsByRequestId.get(req.id);
      const incoming = waitingItem
        ? buildIncomingRequestFromTurnItem(t3ThreadId, waitingItem, false, supportsFeedback)
        : null;
      await this.relay.handlePendingRuntimeRequest(
        incoming ?? {
          t3ThreadId,
          requestId: req.id,
          kind: req.kind,
          hasStructuredItem: false,
          supportsFeedback,
        },
      );
    }

    // Derive activeRun and latestRun directly from projection.runs (AppThread has no latestRunId/activeRunId).
    const runs = projection.runs ?? [];
    const activeRun = runs.find((run) => ACTIVE_RUN_STATUSES.has(run.status));
    let latestRun: T3ThreadRunSummary | null = null;
    for (const run of runs) {
      if (!latestRun || run.ordinal > latestRun.ordinal) {
        latestRun = run;
      }
    }

    if (!activeRun && latestRun && TERMINAL_RUN_STATUSES.has(latestRun.status)) {
      const dedupeKey = `${t3ThreadId}:${latestRun.id}:${latestRun.status}`;
      if (!this.handledTerminalRuns.has(dedupeKey)) {
        this.handledTerminalRuns.add(dedupeKey);
        const cachedShell = this.shellThreadState.get(t3ThreadId);
        await this.wakeEngine.handleRunTerminal({
          t3ThreadId,
          runId: latestRun.id,
          userMessageId: latestRun.userMessageId ?? null,
          status: latestRun.status as RunTerminalStatus,
          pendingBackgroundTasksCount: cachedShell?.pendingBackgroundTasksCount ?? 0,
          errorMessage: latestRun.failure?.message ?? cachedShell?.lastError ?? null,
        });
      }
    }
  }

  private async stopAndArchiveT3ThreadBestEffort(
    t3ThreadId: string,
    reason: string,
  ): Promise<void> {
    try {
      await this.t3.dispatchCommand({
        type: "thread.stop",
        commandId: generateId("cmd"),
        threadId: t3ThreadId,
        reason,
      });
    } catch {
      // Best-effort cleanup only.
    }
    await this.archiveOrphanT3ThreadBestEffort(t3ThreadId);
  }

  private async archiveOrphanT3ThreadBestEffort(t3ThreadId: string): Promise<void> {
    try {
      await this.t3.dispatchCommand({
        type: "thread.archive",
        commandId: generateId("cmd"),
        threadId: t3ThreadId,
      });
    } catch {
      // Best-effort cleanup only.
    }
  }

  private buildMcpOverride(role: "coordinator" | "worker"): T3McpServerOverrideInput {
    // Register with enabled=false, eager=false so CommandRelay injects T3CODE_THREAD_ID for all providers
    // while keeping ordinary non-Projects threads untouched.
    return {
      enabled: false,
      eager: false,
      transport: {
        type: "stdio",
        command: process.execPath,
        args: [
          this.config.stdioBridgeEntryPath,
          `--role=${role}`,
          `--runtime-file=${this.config.runtimeFile}`,
        ],
        env: [],
      },
    };
  }

  private async ensureCoordinatorParentProject(): Promise<string> {
    NodeFS.mkdirSync(this.config.coordinatorsRootDir, { recursive: true });
    if (this.coordinatorParentProjectId) {
      return this.coordinatorParentProjectId;
    }

    const resolvedRoot = NodePath.resolve(this.config.coordinatorsRootDir);
    for (const proj of this.projectsById.values()) {
      if (NodePath.resolve(proj.workspaceRoot) === resolvedRoot) {
        this.coordinatorParentProjectId = proj.id;
        return proj.id;
      }
    }

    const projectId = generateId("proj_coord");
    const created = await this.t3.createProject({
      commandId: generateId("cmd"),
      projectId,
      title: "T3 Projects Coordinators",
      workspaceRoot: resolvedRoot,
      createWorkspaceRootIfMissing: true,
    });
    const resolvedId = created?.id ?? projectId;
    this.coordinatorParentProjectId = resolvedId;
    this.projectsById.set(resolvedId, {
      id: resolvedId,
      title: created?.title ?? "T3 Projects Coordinators",
      workspaceRoot: created?.workspaceRoot ?? resolvedRoot,
    });
    return resolvedId;
  }

  // ── Public Operations (HTTP API & MCP) ──────────────────────────────

  getHealthStatus(port: number): HealthStatus {
    const webIndex = NodePath.join(this.config.webDistDir, "index.html");
    return {
      ok: true,
      sidecarVersion: SIDECAR_VERSION,
      port,
      t3Connected: this.t3.isConnected(),
      t3Origin: this.t3.getOrigin(),
      t3Error: this.t3.getLastError(),
      webDistAvailable: NodeFS.existsSync(webIndex),
      uptimeMs: Math.max(0, this.nowMs() - this.startedAtMs),
    };
  }

  getT3Meta(): T3MetaSnapshot {
    const coordRoot = NodePath.resolve(this.config.coordinatorsRootDir);
    const projects = [...this.projectsById.values()].filter(
      (proj) => NodePath.resolve(proj.workspaceRoot) !== coordRoot,
    );
    return {
      connected: this.t3.isConnected(),
      origin: this.t3.getOrigin(),
      projects,
      providers: this.providersCache,
      runtimeModes: ALL_RUNTIME_MODES,
    };
  }

  listChannels(options?: { readonly includeArchived?: boolean }): readonly Channel[] {
    return this.db.listChannels(options);
  }

  getChannelState(channelId: string): ChannelStateSnapshot | null {
    const channel = this.db.getChannel(channelId);
    if (!channel) return null;
    const coordinator = this.db.getThread(channel.coordinatorThreadId);
    if (!coordinator) return null;

    const allThreads = this.db.listThreadsForChannel(channelId, "worker");
    const channelMessages = this.db.listChannelMessages(channelId);
    const threadMessagesByThreadId: Record<string, readonly ProjectMessage[]> = {};
    for (const worker of allThreads) {
      threadMessagesByThreadId[worker.id] = this.db.listThreadMessages(worker.id);
    }
    const decisions = this.db.listDecisionsForChannel(channelId);
    const presence = this.wakeEngine.computePresence(channelId);
    const coordActiveWake = this.db.getActiveWakeByThread(coordinator.id);

    return {
      channel,
      coordinator,
      threads: allThreads,
      channelMessages,
      threadMessagesByThreadId,
      decisions,
      presence,
      heldUpdatesCount: channel.heldUpdatesCount,
      coordinatorRunning: coordActiveWake !== null,
      activeWakeStartedAt: coordActiveWake ? coordActiveWake.startedAt : null,
      coordinatorLastError: coordinator.lastError,
      circuitBreakerTripped: this.wakeEngine.isCircuitBreakerTripped(channelId),
    };
  }

  async createChannel(req: CreateChannelRequest): Promise<{
    readonly channel: Channel;
    readonly state: ChannelStateSnapshot;
  }> {
    // P0-4: Resolve target workspace root strictly from server-known projectsById.
    const targetProject = this.projectsById.get(req.targetT3ProjectId);
    if (!targetProject || targetProject.workspaceRoot.trim().length === 0) {
      throw new HttpError(404, `Target T3 project ${req.targetT3ProjectId} not found.`);
    }
    const targetWorkspaceRoot = targetProject.workspaceRoot;
    if (
      NodePath.resolve(targetWorkspaceRoot) === NodePath.resolve(this.config.coordinatorsRootDir)
    ) {
      throw new HttpError(
        400,
        "Target project workspace root cannot be the internal Projects coordinators directory.",
      );
    }

    const nowIso = this.nowIso();
    const channelId = generateId("ch");
    const coordThreadLocalId = generateId("th_coord");
    const coordT3ThreadId = generateId("t3th_coord");
    const instructions = req.instructions ?? "";
    const defaultModelSelection = normalizeWireModelSelection(req.defaultModelSelection);
    const coordinatorModelSelection = normalizeWireModelSelection(
      req.coordinatorModelSelection ?? defaultModelSelection,
    );

    const workspace = ensureCoordinatorWorkspace({
      coordinatorsRootDir: this.config.coordinatorsRootDir,
      channelId,
      channelTitle: req.title,
      targetWorkspaceRoot,
      instructions,
    });

    const coordParentProjectId = await this.ensureCoordinatorParentProject();

    await this.t3.setProjectMcpServer(
      coordParentProjectId,
      "hearthbot-coord",
      this.buildMcpOverride("coordinator"),
    );
    await this.t3.setProjectMcpServer(
      req.targetT3ProjectId,
      "hearthbot-worker",
      this.buildMcpOverride("worker"),
    );

    await this.t3.dispatchCommand({
      type: "thread.create",
      createdBy: "user",
      creationSource: "mcp",
      commandId: generateId("cmd"),
      threadId: coordT3ThreadId,
      projectId: coordParentProjectId,
      title: `[Project] ${req.title}`,
      modelSelection: coordinatorModelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: workspace.workspacePath,
      toolOverrides: {
        mcpServers: {
          "hearthbot-coord": true,
          "hearthbot-worker": false,
        },
      },
    });

    try {
      // 2b locked: tag managed threads with t3-projects; never modify hideTaggedThreads.
      await this.t3.dispatchCommand({
        type: "thread.tag.set",
        commandId: generateId("cmd"),
        threadId: coordT3ThreadId,
        tag: MANAGED_THREAD_TAG,
        tagged: true,
      });

      const channel = this.db.runInTransaction(() => {
        const ch = this.db.createChannel({
          id: channelId,
          title: req.title,
          targetT3ProjectId: req.targetT3ProjectId,
          targetWorkspaceRoot,
          coordinatorThreadId: coordThreadLocalId,
          instructions,
          coordinatorModelSelection,
          defaultModelSelection,
          defaultRuntimeMode: req.defaultRuntimeMode,
          nowIso,
        });
        this.db.createThread({
          id: coordThreadLocalId,
          channelId,
          role: "coordinator",
          t3ThreadId: coordT3ThreadId,
          title: `${req.title} Coordinator`,
          status: "working",
          summaryLine: "Coordinator ready",
          workspaceMode: "root",
          worktreePath: workspace.workspacePath,
          modelSelection: coordinatorModelSelection,
          deliveredInstructionsVersion: ch.instructionsVersion,
          nowIso,
        });
        return ch;
      });

      this.ensureThreadSubscribed(coordT3ThreadId);
      const state = this.getChannelState(channelId)!;
      this.broadcastChannelUpdate(channelId, "channel_created");
      return { channel, state };
    } catch (error) {
      await this.archiveOrphanT3ThreadBestEffort(coordT3ThreadId);
      throw error;
    }
  }

  async updateChannel(
    channelId: string,
    req: UpdateChannelRequest,
  ): Promise<{ readonly channel: Channel; readonly state: ChannelStateSnapshot }> {
    const existing = this.db.getChannel(channelId);
    if (!existing) {
      throw new HttpError(404, `Channel ${channelId} not found.`);
    }
    const coordinator = this.db.getThread(existing.coordinatorThreadId);
    if (!coordinator) {
      throw new HttpError(404, `Coordinator thread for channel ${channelId} not found.`);
    }

    const nowIso = this.nowIso();

    const normalizedCoordModel = req.coordinatorModelSelection
      ? normalizeWireModelSelection(req.coordinatorModelSelection)
      : undefined;
    const normalizedDefaultModel = req.defaultModelSelection
      ? normalizeWireModelSelection(req.defaultModelSelection)
      : undefined;

    // P0-2: Switching coordinator model or options calls thread.model-selection.set without restarting.
    const coordinatorModelChanged =
      normalizedCoordModel !== undefined &&
      JSON.stringify(normalizedCoordModel) !==
        JSON.stringify(normalizeWireModelSelection(existing.coordinatorModelSelection));

    if (coordinatorModelChanged && normalizedCoordModel) {
      await this.t3.dispatchCommand({
        type: "thread.model-selection.set",
        commandId: generateId("cmd"),
        threadId: coordinator.t3ThreadId,
        modelSelection: normalizedCoordModel,
      });
    }

    const updated = this.db.runInTransaction(() => {
      const nextChannel = this.db.updateChannel(channelId, {
        ...(req.title !== undefined ? { title: req.title } : {}),
        ...(req.instructions !== undefined ? { instructions: req.instructions } : {}),
        ...(normalizedCoordModel !== undefined
          ? { coordinatorModelSelection: normalizedCoordModel }
          : {}),
        ...(normalizedDefaultModel !== undefined
          ? { defaultModelSelection: normalizedDefaultModel }
          : {}),
        ...(req.defaultRuntimeMode !== undefined
          ? { defaultRuntimeMode: req.defaultRuntimeMode }
          : {}),
        nowIso,
      })!;
      if (coordinatorModelChanged && normalizedCoordModel) {
        this.db.updateThread(coordinator.id, {
          modelSelection: normalizedCoordModel,
          nowIso,
        });
      }
      return nextChannel;
    });

    if (req.instructions !== undefined || req.title !== undefined) {
      // Rewrite only the isolated coordinator workspace files; never touch the target repository.
      ensureCoordinatorWorkspace({
        coordinatorsRootDir: this.config.coordinatorsRootDir,
        channelId: updated.id,
        channelTitle: updated.title,
        targetWorkspaceRoot: updated.targetWorkspaceRoot,
        instructions: updated.instructions,
      });
    }

    const state = this.getChannelState(channelId)!;
    this.broadcastChannelUpdate(channelId, "channel_updated");
    return { channel: updated, state };
  }

  async pauseChannel(channelId: string): Promise<ChannelControlResponse> {
    const existing = this.db.getChannel(channelId);
    if (!existing) {
      throw new HttpError(404, `Channel ${channelId} not found.`);
    }
    if (existing.archivedAt !== null) {
      throw new HttpError(409, `Channel ${channelId} is archived.`);
    }
    const nowIso = this.nowIso();
    // P0-3: Pause only prevents new wakes; active turns finish naturally (never call thread.stop).
    const channel =
      existing.pausedAt !== null
        ? existing
        : this.db.updateChannel(channelId, { pausedAt: nowIso, nowIso })!;
    const state = this.getChannelState(channelId)!;
    this.broadcastChannelUpdate(channelId, "channel_paused");
    return { ok: true, channel, state };
  }

  async resumeChannel(channelId: string): Promise<ChannelControlResponse> {
    const existing = this.db.getChannel(channelId);
    if (!existing) {
      throw new HttpError(404, `Channel ${channelId} not found.`);
    }
    if (existing.archivedAt !== null) {
      throw new HttpError(409, `Channel ${channelId} is archived.`);
    }
    const nowIso = this.nowIso();
    const channel =
      existing.pausedAt === null
        ? existing
        : this.db.updateChannel(channelId, { pausedAt: null, nowIso })!;

    await this.wakeEngine.replayUndispatchedActiveWakes(channelId);
    const coordinator = this.db.getThread(channel.coordinatorThreadId);
    if (coordinator) {
      await this.wakeEngine.tryDispatchNextWake(coordinator.id);
    }
    for (const worker of this.db.listThreadsForChannel(channelId, "worker")) {
      if (worker.archivedAt !== null) continue;
      await this.wakeEngine.tryDispatchNextWake(worker.id);
    }
    await this.wakeEngine.tickScheduledWakes();

    const state = this.getChannelState(channelId)!;
    this.broadcastChannelUpdate(channelId, "channel_resumed");
    return { ok: true, channel, state };
  }

  async restartCoordinator(channelId: string): Promise<ChannelControlResponse> {
    const channel = this.db.getChannel(channelId);
    if (!channel) {
      throw new HttpError(404, `Channel ${channelId} not found.`);
    }
    if (channel.archivedAt !== null) {
      throw new HttpError(409, `Channel ${channelId} is archived.`);
    }
    const coordinator = this.db.getThread(channel.coordinatorThreadId);
    if (!coordinator) {
      throw new HttpError(404, `Coordinator thread for channel ${channelId} not found.`);
    }

    const nowMs = this.nowMs();
    const nowIso = this.nowIso();
    const oldT3ThreadId = coordinator.t3ThreadId;
    const newT3ThreadId = generateId("t3th_coord");
    const modelSelection = normalizeWireModelSelection(channel.coordinatorModelSelection);

    // P0-2 Step 1: Rewrite coordinator isolated workspace (with latest instructions) and create new T3 thread.
    const workspace = ensureCoordinatorWorkspace({
      coordinatorsRootDir: this.config.coordinatorsRootDir,
      channelId: channel.id,
      channelTitle: channel.title,
      targetWorkspaceRoot: channel.targetWorkspaceRoot,
      instructions: channel.instructions,
    });
    const coordParentProjectId = await this.ensureCoordinatorParentProject();
    await this.t3.setProjectMcpServer(
      coordParentProjectId,
      "hearthbot-coord",
      this.buildMcpOverride("coordinator"),
    );

    await this.t3.dispatchCommand({
      type: "thread.create",
      createdBy: "user",
      creationSource: "mcp",
      commandId: generateId("cmd"),
      threadId: newT3ThreadId,
      projectId: coordParentProjectId,
      title: `[Project] ${channel.title}`,
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: workspace.workspacePath,
      toolOverrides: {
        mcpServers: {
          "hearthbot-coord": true,
          "hearthbot-worker": false,
        },
      },
    });

    try {
      await this.t3.dispatchCommand({
        type: "thread.tag.set",
        commandId: generateId("cmd"),
        threadId: newT3ThreadId,
        tag: MANAGED_THREAD_TAG,
        tagged: true,
      });

      // P0-2 Step 2: Single transaction restores inbox, clears wakes, swaps t3_thread_id in place,
      // records old thread in retired_coordinator_threads, clears errors/circuit breaker, posts system message,
      // and durably enqueues coordinator_restarted in wake_inbox for P0-1 bootstrap delivery.
      this.db.replaceCoordinatorT3ThreadAtomic({
        channelId: channel.id,
        coordinatorThreadId: coordinator.id,
        oldT3ThreadId,
        newT3ThreadId,
        modelSelection,
        instructionsVersion: channel.instructionsVersion,
        systemMessageContent: "Coordinator 已重启",
        nowIso,
        nowMs,
      });
      this.wakeEngine.clearDeferredCompletion(oldT3ThreadId);
    } catch (error) {
      await this.archiveOrphanT3ThreadBestEffort(newT3ThreadId);
      throw error;
    }

    // P0-2 Step 3: Unsubscribe old thread and stop/archive old T3 thread best-effort.
    this.unsubscribeThread(oldT3ThreadId);
    await this.stopAndArchiveT3ThreadBestEffort(
      oldT3ThreadId,
      "Coordinator restarted from T3 Projects",
    );

    // P0-2 Step 4: Subscribe new thread and dispatch persisted coordinator_restarted bootstrap wake if unpaused.
    this.ensureThreadSubscribed(newT3ThreadId);
    const refreshedChannel = this.db.getChannel(channelId)!;
    if (refreshedChannel.pausedAt === null) {
      await this.wakeEngine.tryDispatchNextWake(coordinator.id, {
        bypassCircuitBreaker: true,
      });
    }

    const state = this.getChannelState(channelId)!;
    this.broadcastChannelUpdate(channelId, "coordinator_restarted");
    return { ok: true, channel: state.channel, state };
  }

  async archiveChannel(channelId: string): Promise<ArchiveChannelResponse> {
    const existing = this.db.getChannel(channelId);
    if (!existing) {
      throw new HttpError(404, `Channel ${channelId} not found.`);
    }
    const nowIso = this.nowIso();

    // P0-3 & P1-2: Atomically archive channel, clear scheduled wakes, and restore/clear active wakes
    // so unarchiving never leaves coordinatorRunning or worker wakes stuck.
    const { channel, threads } = this.db.runInTransaction(() => {
      const nextChannel =
        existing.archivedAt !== null
          ? existing
          : this.db.updateChannel(channelId, { archivedAt: nowIso, nowIso })!;
      this.db.deleteScheduledWake(channelId);
      const channelThreads = this.db.listThreadsForChannel(channelId);
      for (const thread of channelThreads) {
        const activeWake = this.db.getActiveWakeByThread(thread.id);
        if (activeWake) {
          this.db.restoreInboxItemsUndelivered(activeWake.id);
          this.db.deleteActiveWakeByThread(thread.id);
        }
      }
      return { channel: nextChannel, threads: channelThreads };
    });

    for (const thread of threads) {
      this.unsubscribeThread(thread.t3ThreadId);
      this.wakeEngine.clearDeferredCompletion(thread.t3ThreadId);
    }

    this.emitEvent({
      type: "state_invalidated",
      channelId,
      reason: "channel_archived",
      timestamp: nowIso,
    });
    return { ok: true, channel };
  }

  async unarchiveChannel(channelId: string): Promise<ChannelControlResponse> {
    const existing = this.db.getChannel(channelId);
    if (!existing) {
      throw new HttpError(404, `Channel ${channelId} not found.`);
    }
    const nowIso = this.nowIso();
    const channel =
      existing.archivedAt === null
        ? existing
        : this.db.updateChannel(channelId, { archivedAt: null, nowIso })!;

    for (const thread of this.db.listThreadsForChannel(channelId)) {
      if (thread.role === "worker" && thread.archivedAt !== null) continue;
      this.ensureThreadSubscribed(thread.t3ThreadId);
    }

    const state = this.getChannelState(channelId)!;
    this.broadcastChannelUpdate(channelId, "channel_unarchived");
    return { ok: true, channel, state };
  }

  getOutputFileContent(messageId: string, outputIndex: number): OutputFileContentResponse {
    return readOutputFileContent(this.db, messageId, outputIndex);
  }

  getChannelUsage(channelId: string): Promise<ChannelUsageResponse> {
    return computeChannelUsage(this.db, this.t3, channelId);
  }

  async startWorkerThread(input: StartWorkerThreadRequest): Promise<ManagedThread> {
    const channel = this.db.getChannel(input.channelId);
    if (!channel) {
      throw new HttpError(404, `Channel ${input.channelId} not found.`);
    }
    if (channel.pausedAt !== null) {
      throw new HttpError(409, "Channel is paused; cannot start new worker threads while paused.");
    }
    if (channel.archivedAt !== null) {
      throw new HttpError(409, `Channel ${input.channelId} is archived.`);
    }

    const nowIso = this.nowIso();
    const workerLocalId = generateId("th");
    const workerT3ThreadId = generateId("t3th");
    const modelSelection = normalizeWireModelSelection(
      input.modelOverride ?? channel.defaultModelSelection,
    );

    await this.t3.setProjectMcpServer(
      channel.targetT3ProjectId,
      "hearthbot-worker",
      this.buildMcpOverride("worker"),
    );

    await this.t3.dispatchCommand({
      type: "thread.create",
      createdBy: "user",
      creationSource: "mcp",
      commandId: generateId("cmd"),
      threadId: workerT3ThreadId,
      projectId: channel.targetT3ProjectId,
      title: input.title,
      modelSelection,
      runtimeMode: channel.defaultRuntimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      toolOverrides: {
        mcpServers: {
          "hearthbot-worker": true,
          "hearthbot-coord": false,
        },
      },
    });

    try {
      // 2b locked: tag managed threads with t3-projects; never modify hideTaggedThreads.
      await this.t3.dispatchCommand({
        type: "thread.tag.set",
        commandId: generateId("cmd"),
        threadId: workerT3ThreadId,
        tag: MANAGED_THREAD_TAG,
        tagged: true,
      });

      const thread = this.db.createThread({
        id: workerLocalId,
        channelId: channel.id,
        role: "worker",
        t3ThreadId: workerT3ThreadId,
        title: input.title,
        goal: input.goal,
        status: "working",
        summaryLine: input.goal.slice(0, 120),
        checklist: input.initialChecklist ?? [],
        workspaceMode: input.workspaceMode,
        modelSelection,
        sourceUserMessageIds: input.sourceUserMessageIds,
        nowIso,
      });

      this.ensureThreadSubscribed(workerT3ThreadId);

      await this.wakeEngine.dispatchExplicitWake({
        threadId: thread.id,
        kind: "bootstrap",
        events: [
          {
            type: "task_assigned",
            title: input.title,
            goal: input.goal,
            initialChecklist: input.initialChecklist ?? [],
          },
        ],
      });

      this.broadcastChannelUpdate(channel.id, "worker_started");
      return this.db.getThread(thread.id)!;
    } catch (error) {
      await this.archiveOrphanT3ThreadBestEffort(workerT3ThreadId);
      throw error;
    }
  }

  async postChannelMessage(
    channelId: string,
    content: string,
  ): Promise<{ readonly message: ProjectMessage; readonly wakeId: string | null }> {
    const channel = this.db.getChannel(channelId);
    if (!channel) throw new HttpError(404, `Channel ${channelId} not found.`);
    if (channel.archivedAt !== null) {
      throw new HttpError(409, `Channel ${channelId} is archived.`);
    }
    const nowIso = this.nowIso();

    const message = this.db.addMessage({
      channelId,
      scope: "channel",
      author: "user",
      content,
      nowIso,
    });

    const result = await this.wakeEngine.enqueueEvent({
      channelId,
      targetThreadId: channel.coordinatorThreadId,
      eventType: "user_message",
      isUserInitiated: true,
      payload: {
        messageId: message.id,
        content: message.content,
      },
    });

    return { message, wakeId: result.wakeId };
  }

  async postThreadMessage(
    channelId: string,
    threadId: string,
    content: string,
  ): Promise<{ readonly message: ProjectMessage; readonly wakeId: string | null }> {
    const channel = this.db.getChannel(channelId);
    if (!channel) throw new HttpError(404, `Channel ${channelId} not found.`);
    if (channel.archivedAt !== null) {
      throw new HttpError(409, `Channel ${channelId} is archived.`);
    }
    const thread = this.db.getThread(threadId);
    if (!thread || thread.channelId !== channelId) {
      throw new HttpError(404, `Thread ${threadId} not found in channel ${channelId}.`);
    }
    const nowIso = this.nowIso();

    // Auto-unarchive archived threads and reopen done/ready threads to working on user message.
    if (thread.archivedAt !== null) {
      try {
        await this.t3.dispatchCommand({
          type: "thread.unarchive",
          commandId: generateId("cmd"),
          threadId: thread.t3ThreadId,
        });
      } catch {
        // Best-effort T3 unarchive; local state still reopens cleanly.
      }
      this.db.updateThread(thread.id, {
        archivedAt: null,
        status: "working",
        lastError: null,
        nowIso,
      });
      this.ensureThreadSubscribed(thread.t3ThreadId);
    } else if (thread.status === "done" || thread.status === "ready") {
      this.db.updateThread(thread.id, {
        status: "working",
        lastError: null,
        nowIso,
      });
    }

    const message = this.db.addMessage({
      channelId,
      scope: "thread",
      threadId: thread.id,
      author: "user",
      content,
      nowIso,
    });

    // Update thread-scoped user activity so presence stays "present" without resetting channel <90s Quiet Wake.
    this.db.updateChannelThreadUserActivity(channelId, this.nowMs(), nowIso);

    const result = await this.wakeEngine.enqueueEvent({
      channelId,
      targetThreadId: thread.id,
      eventType: "user_thread_message",
      isUserInitiated: true,
      payload: {
        messageId: message.id,
        content: message.content,
      },
    });

    return { message, wakeId: result.wakeId };
  }

  async performThreadAction(
    channelId: string,
    threadId: string,
    action: ThreadActionKind,
  ): Promise<ManagedThread> {
    const channel = this.db.getChannel(channelId);
    if (!channel) {
      throw new HttpError(404, `Channel ${channelId} not found.`);
    }
    const thread = this.db.getThread(threadId);
    if (!thread || thread.channelId !== channelId) {
      throw new HttpError(404, `Thread ${threadId} not found in channel ${channelId}.`);
    }
    const nowIso = this.nowIso();

    switch (action) {
      case "stop": {
        await this.t3.dispatchCommand({
          type: "thread.stop",
          commandId: generateId("cmd"),
          threadId: thread.t3ThreadId,
          reason: "Stopped from T3 Projects UI",
        });
        this.db.deleteActiveWakeByThread(thread.id);
        break;
      }
      case "retry": {
        if (channel.pausedAt !== null) {
          throw new HttpError(409, "Channel is paused. Resume the channel before retrying.");
        }
        if (channel.archivedAt !== null) {
          throw new HttpError(409, `Channel ${channelId} is archived.`);
        }
        this.db.deleteActiveWakeByThread(thread.id);
        this.db.updateThread(thread.id, {
          status: "working",
          lastError: null,
          nowIso,
        });
        await this.wakeEngine.dispatchExplicitWake({
          threadId: thread.id,
          kind: "batch",
          bypassCircuitBreaker: true,
          events: [{ type: "user_retry_thread" }],
        });
        break;
      }
      case "archive": {
        await this.t3.dispatchCommand({
          type: "thread.archive",
          commandId: generateId("cmd"),
          threadId: thread.t3ThreadId,
        });
        this.db.deleteActiveWakeByThread(thread.id);
        this.db.expireOpenDecisionsForThread(thread.id, nowIso);
        this.db.updateThread(thread.id, {
          status: "done",
          archivedAt: nowIso,
          nowIso,
        });
        this.unsubscribeThread(thread.t3ThreadId);
        this.wakeEngine.clearDeferredCompletion(thread.t3ThreadId);
        break;
      }
      case "unarchive": {
        await this.t3.dispatchCommand({
          type: "thread.unarchive",
          commandId: generateId("cmd"),
          threadId: thread.t3ThreadId,
        });
        this.db.updateThread(thread.id, {
          archivedAt: null,
          status: "ready",
          nowIso,
        });
        this.ensureThreadSubscribed(thread.t3ThreadId);
        break;
      }
    }

    this.broadcastChannelUpdate(channelId, `thread_${action}`);
    return this.db.getThread(thread.id)!;
  }

  respondDecision(decisionId: string, input: RespondDecisionRequest): Promise<DecisionCard> {
    return this.relay.respondToDecision(decisionId, input);
  }
}
