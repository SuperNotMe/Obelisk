/* oxlint-disable effecttsgo/global-date -- standalone non-Effect wake scheduling engine with injectable clock */
import type {
  ManagedThread,
  NoReplyReason,
  PresenceSnapshot,
  PresenceState,
} from "@t3-projects/contracts";

import { buildWorkerCollaborationProtocol } from "./coordinatorWorkspace.ts";
import { generateId, type ActiveWakeRow, type ProjectsDb, type WakeKind } from "./db.ts";
import { HttpError } from "./httpError.ts";
import { T3RpcError } from "./t3Client.ts";

export const ACTIVE_CONVERSATION_WINDOW_MS = 60_000;
export const PRESENT_WINDOW_MS = 30 * 60_000;
export const QUIET_WAKE_DELAY_MS = 90_000;
export const TIME_LIMIT_WAKE_DELAY_MS = 10 * 60_000;
export const DEFAULT_MAX_CONSECUTIVE_AUTO_WAKES = 12;

export type RunTerminalStatus =
  | "completed"
  | "failed"
  | "interrupted"
  | "cancelled"
  | "rolled_back";

export interface WakeDispatchRequest {
  readonly thread: ManagedThread;
  readonly wake: ActiveWakeRow;
  readonly messageId: string;
  readonly envelopeText: string;
}

export interface WakeEngineOptions {
  readonly db: ProjectsDb;
  readonly nowMs?: () => number;
  readonly maxConsecutiveAutoWakes?: number;
  readonly dispatchWake: (
    request: WakeDispatchRequest,
  ) => Promise<{ readonly runId?: string | null }>;
  readonly onChannelChanged?: (channelId: string, reason: string) => void;
}

export interface EnqueueEventInput {
  readonly channelId: string;
  readonly targetThreadId: string;
  readonly eventType: string;
  readonly payload: Record<string, unknown>;
  readonly isUserInitiated?: boolean;
}

export interface EnqueueEventResult {
  readonly queued: boolean;
  readonly awayHeld: boolean;
  readonly circuitBreakerTripped: boolean;
  readonly wakeId: string | null;
}

export interface NoReplyResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly quietScheduledAt?: number | null;
  readonly timeLimitScheduledAt?: number | null;
}

export interface RunTerminalInput {
  readonly t3ThreadId: string;
  readonly runId?: string | null;
  readonly userMessageId?: string | null;
  readonly status: RunTerminalStatus;
  readonly pendingBackgroundTasksCount?: number;
  readonly errorMessage?: string | null;
}

export type RunTerminalAction =
  | "ignored"
  | "waiting_background_tasks"
  | "completed_clean"
  | "retried_unclosed"
  | "escalated_unclosed"
  | "failed_surfaced"
  | "stopped_no_retry";

export class WakeEngine {
  private readonly db: ProjectsDb;
  private readonly nowMs: () => number;
  private readonly maxConsecutiveAutoWakes: number;
  private readonly dispatchWake: WakeEngineOptions["dispatchWake"];
  private readonly onChannelChanged?: WakeEngineOptions["onChannelChanged"];
  private readonly lastPresenceReturnByChannel = new Map<string, number>();
  private readonly deferredCompletionByT3ThreadId = new Map<
    string,
    { readonly runId?: string | null; readonly userMessageId?: string | null }
  >();

  constructor(options: WakeEngineOptions) {
    this.db = options.db;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.maxConsecutiveAutoWakes =
      options.maxConsecutiveAutoWakes ?? DEFAULT_MAX_CONSECUTIVE_AUTO_WAKES;
    this.dispatchWake = options.dispatchWake;
    this.onChannelChanged = options.onChannelChanged;
  }

  clearDeferredCompletion(t3ThreadId: string): void {
    this.deferredCompletionByT3ThreadId.delete(t3ThreadId);
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  computePresence(channelId: string): PresenceSnapshot {
    const now = this.nowMs();
    const internal = this.db.getChannelInternal(channelId);
    // Only channel-level user messages open active_conversation and <90s Quiet Wake.
    const lastChannelUserMsgAt = internal?.lastUserMsgAt ?? null;
    // Thread replies still keep the user "present" via lastAnyUserMsgAt.
    const lastAnyUserMsgAt = this.db.getLastAnyUserMsgAt();
    const lastReturnAt = this.lastPresenceReturnByChannel.get(channelId) ?? null;

    const effectiveAnyActivityAt =
      lastAnyUserMsgAt !== null && lastReturnAt !== null
        ? Math.max(lastAnyUserMsgAt, lastReturnAt)
        : (lastAnyUserMsgAt ?? lastReturnAt);

    const secondsSinceLastChannelUserMsg =
      lastChannelUserMsgAt === null
        ? null
        : Math.max(0, Math.floor((now - lastChannelUserMsgAt) / 1000));
    const secondsSinceLastAnyUserMsg =
      effectiveAnyActivityAt === null
        ? null
        : Math.max(0, Math.floor((now - effectiveAnyActivityAt) / 1000));

    let state: PresenceState;
    if (
      lastChannelUserMsgAt !== null &&
      now - lastChannelUserMsgAt <= ACTIVE_CONVERSATION_WINDOW_MS
    ) {
      state = "active_conversation";
    } else if (
      effectiveAnyActivityAt === null ||
      now - effectiveAnyActivityAt <= PRESENT_WINDOW_MS
    ) {
      state = "present";
    } else {
      state = "away";
    }

    return {
      state,
      secondsSinceLastChannelUserMsg,
      secondsSinceLastAnyUserMsg,
    };
  }

  isCircuitBreakerTripped(channelId: string): boolean {
    const channel = this.db.getChannel(channelId);
    return (channel?.consecutiveAutoWakes ?? 0) >= this.maxConsecutiveAutoWakes;
  }

  private tripCircuitBreakerIfNeeded(thread: ManagedThread, nowIso: string): void {
    const marker = `Auto-wake circuit breaker reached (${this.maxConsecutiveAutoWakes}`;
    if (thread.lastError?.startsWith(marker)) return;
    this.db.updateThread(thread.id, {
      status: "needs_you",
      lastError: `${marker} consecutive background wakes without user input).`,
      nowIso,
    });
    this.db.addMessage({
      channelId: thread.channelId,
      scope: "channel",
      author: "system",
      content: `Background updates paused after ${this.maxConsecutiveAutoWakes} consecutive automatic wakes without user input. Send a message or retry to continue.`,
      retryable: true,
      nowIso,
    });
    this.onChannelChanged?.(thread.channelId, "circuit_breaker_tripped");
  }

  async enqueueEvent(input: EnqueueEventInput): Promise<EnqueueEventResult> {
    const now = this.nowMs();
    const nowIso = this.nowIso();
    const thread = this.db.getThread(input.targetThreadId);
    if (!thread) {
      return { queued: false, awayHeld: false, circuitBreakerTripped: false, wakeId: null };
    }

    const isCoordinator = thread.role === "coordinator";
    const isUserInitiated = input.isUserInitiated === true;
    const channelBefore = this.db.getChannelInternal(input.channelId);
    if (!channelBefore || channelBefore.channel.archivedAt !== null) {
      return { queued: false, awayHeld: false, circuitBreakerTripped: false, wakeId: null };
    }
    const isPaused = channelBefore.channel.pausedAt !== null;

    if (isCoordinator && isUserInitiated) {
      const before = channelBefore;
      const releasedAwayCount = this.db.releaseAwayHeldInbox(input.channelId, thread.id);
      const hadHeldUpdates =
        releasedAwayCount > 0 ||
        (before?.firstHeldAt ?? null) !== null ||
        (before?.channel.heldUpdatesCount ?? 0) > 0 ||
        before?.pendingFlushHeld === true;

      this.db.updateChannelUserActivity(input.channelId, now, nowIso);
      // Clear prior circuit breaker or error state so future trips alert cleanly.
      if (thread.lastError !== null || thread.status === "needs_you") {
        this.db.updateThread(thread.id, {
          status: "working",
          lastError: null,
          nowIso,
        });
      }
      this.db.deleteScheduledWake(input.channelId);
      this.db.setChannelHoldingState(input.channelId, {
        firstHeldAt: null,
        heldUpdatesCount: 0,
        pendingFlushHeld: hadHeldUpdates,
        nowIso,
      });

      this.db.enqueueWakeInbox({
        channelId: input.channelId,
        targetThreadId: thread.id,
        eventType: input.eventType,
        payload: input.payload,
        awayHeld: false,
        nowMs: now,
      });
      const wakeId = isPaused
        ? null
        : await this.tryDispatchNextWake(thread.id, {
            preferredKind: "user_message",
            mustFlushHeld: hadHeldUpdates,
            bypassCircuitBreaker: true,
          });
      this.onChannelChanged?.(input.channelId, "user_message");
      return { queued: true, awayHeld: false, circuitBreakerTripped: false, wakeId };
    }

    // P0-3: Pause check runs BEFORE away-hold and circuit breaker checks.
    if (isPaused) {
      this.db.enqueueWakeInbox({
        channelId: input.channelId,
        targetThreadId: thread.id,
        eventType: input.eventType,
        payload: input.payload,
        awayHeld: false,
        nowMs: now,
      });
      this.onChannelChanged?.(input.channelId, input.eventType);
      return { queued: true, awayHeld: false, circuitBreakerTripped: false, wakeId: null };
    }

    if (isCoordinator) {
      const presence = this.computePresence(input.channelId);
      // 3b locked: hold ALL updates (including Needs you) in Catch-up queue during away.
      if (presence.state === "away") {
        this.db.enqueueWakeInbox({
          channelId: input.channelId,
          targetThreadId: thread.id,
          eventType: input.eventType,
          payload: input.payload,
          awayHeld: true,
          nowMs: now,
        });
        this.db.setChannelHoldingState(input.channelId, {
          incrementHeldUpdates: 1,
          nowIso,
        });
        this.onChannelChanged?.(input.channelId, "away_held");
        return { queued: true, awayHeld: true, circuitBreakerTripped: false, wakeId: null };
      }

      if (this.isCircuitBreakerTripped(input.channelId)) {
        this.db.enqueueWakeInbox({
          channelId: input.channelId,
          targetThreadId: thread.id,
          eventType: input.eventType,
          payload: input.payload,
          awayHeld: false,
          nowMs: now,
        });
        this.tripCircuitBreakerIfNeeded(thread, nowIso);
        this.onChannelChanged?.(input.channelId, "circuit_breaker_blocked");
        return { queued: true, awayHeld: false, circuitBreakerTripped: true, wakeId: null };
      }
    }

    this.db.enqueueWakeInbox({
      channelId: input.channelId,
      targetThreadId: thread.id,
      eventType: input.eventType,
      payload: input.payload,
      awayHeld: false,
      nowMs: now,
    });

    const wakeId = await this.tryDispatchNextWake(thread.id);
    this.onChannelChanged?.(input.channelId, input.eventType);
    return {
      queued: true,
      awayHeld: false,
      circuitBreakerTripped: isCoordinator && this.isCircuitBreakerTripped(input.channelId),
      wakeId,
    };
  }

  async dispatchExplicitWake(input: {
    readonly threadId: string;
    readonly kind: WakeKind;
    readonly events?: readonly Record<string, unknown>[];
    readonly mustFlushHeld?: boolean;
    readonly previousUnclosed?: boolean;
    readonly bypassCircuitBreaker?: boolean;
  }): Promise<string | null> {
    return this.tryDispatchNextWake(input.threadId, {
      forceKind: input.kind,
      extraEvents: input.events,
      mustFlushHeld: input.mustFlushHeld,
      previousUnclosed: input.previousUnclosed,
      bypassCircuitBreaker: input.bypassCircuitBreaker,
    });
  }

  async tryDispatchNextWake(
    threadId: string,
    options?: {
      readonly preferredKind?: WakeKind;
      readonly forceKind?: WakeKind;
      readonly extraEvents?: readonly Record<string, unknown>[];
      readonly mustFlushHeld?: boolean;
      readonly previousUnclosed?: boolean;
      readonly bypassCircuitBreaker?: boolean;
    },
  ): Promise<string | null> {
    const thread = this.db.getThread(threadId);
    if (!thread) return null;
    if (this.db.getActiveWakeByThread(threadId) !== null) {
      return null;
    }

    const now = this.nowMs();
    const nowIso = this.nowIso();
    const internal = this.db.getChannelInternal(thread.channelId);
    if (!internal) return null;
    const channel = internal.channel;

    // P0-3: Pause and archive checks MUST run before circuit breaker and inbox consumption.
    if (channel.pausedAt !== null || channel.archivedAt !== null) {
      return null;
    }

    const pendingInbox = this.db.listPendingInbox(threadId, false);
    const extraEvents = options?.extraEvents ?? [];
    const hasPendingFlush = thread.role === "coordinator" && internal.pendingFlushHeld;
    if (
      pendingInbox.length === 0 &&
      !options?.forceKind &&
      extraEvents.length === 0 &&
      !hasPendingFlush
    ) {
      return null;
    }

    const unclosedReminderEvent = pendingInbox.find(
      (ev) => ev.eventType === "unclosed_run_reminder",
    );
    const hasRestartedBootstrapEvent = pendingInbox.some(
      (ev) => ev.eventType === "coordinator_restarted",
    );

    const presence = this.computePresence(thread.channelId);
    const hasUserOrReturnEvent =
      options?.bypassCircuitBreaker === true ||
      options?.forceKind === "catch_up" ||
      options?.forceKind === "retry_unclosed" ||
      options?.forceKind === "bootstrap" ||
      options?.mustFlushHeld === true ||
      hasPendingFlush ||
      unclosedReminderEvent !== undefined ||
      hasRestartedBootstrapEvent ||
      pendingInbox.some(
        (ev) =>
          ev.eventType === "user_message" ||
          ev.eventType === "presence_return" ||
          ev.eventType === "flush_held",
      );

    // 3b locked: guard at dispatch boundary too, in case presence crossed into away while a run was busy.
    if (thread.role === "coordinator" && presence.state === "away" && !hasUserOrReturnEvent) {
      const converted = this.db.convertPendingNonUserInboxToAwayHeld(thread.channelId, thread.id);
      if (converted > 0) {
        this.db.setChannelHoldingState(thread.channelId, {
          incrementHeldUpdates: converted,
          nowIso,
        });
      }
      this.onChannelChanged?.(thread.channelId, "away_held");
      return null;
    }

    const wakeKind: WakeKind = hasRestartedBootstrapEvent
      ? "bootstrap"
      : (options?.forceKind ??
        options?.preferredKind ??
        (pendingInbox.some((ev) => ev.eventType === "user_message")
          ? "user_message"
          : unclosedReminderEvent
            ? "retry_unclosed"
            : hasPendingFlush
              ? "time_limit"
              : "batch"));

    const isAutoCoordinatorWake =
      thread.role === "coordinator" &&
      !options?.bypassCircuitBreaker &&
      wakeKind !== "user_message" &&
      wakeKind !== "catch_up" &&
      wakeKind !== "retry_unclosed" &&
      wakeKind !== "bootstrap";

    if (isAutoCoordinatorWake) {
      if (channel.consecutiveAutoWakes >= this.maxConsecutiveAutoWakes) {
        this.tripCircuitBreakerIfNeeded(thread, nowIso);
        return null;
      }
      this.db.incrementConsecutiveAutoWakes(thread.channelId, nowIso);
    }

    const wakeId = generateId("wk");
    const messageId = generateId("t3msg");
    const mustFlushHeld =
      options?.mustFlushHeld === true ||
      hasPendingFlush ||
      unclosedReminderEvent?.payload.mustFlushHeld === true;
    const previousUnclosed =
      options?.previousUnclosed === true || unclosedReminderEvent !== undefined;

    const events = [
      ...pendingInbox.map((row) => ({
        id: row.id,
        type: row.eventType,
        ...row.payload,
      })),
      ...extraEvents,
    ];

    const envelopeObj: Record<string, unknown> = {
      wakeId,
      kind: wakeKind,
      nowIso,
      presence,
      heldUpdatesCount: channel.heldUpdatesCount,
      mustFlushHeld,
      previousUnclosed,
      events,
    };

    const deliveredInstructionsVersion = this.db.getThreadDeliveredInstructionsVersion(thread.id);
    const shouldDeliverInstructions = deliveredInstructionsVersion < channel.instructionsVersion;

    if (thread.role === "coordinator") {
      const workers = this.db
        .listThreadsForChannel(thread.channelId, "worker")
        .filter((worker) => worker.archivedAt === null);
      envelopeObj.threadsSummary = workers.map((worker) => ({
        id: worker.id,
        title: worker.title,
        status: worker.status,
        summary: worker.summaryLine,
        activePrRef: worker.activePrRef,
      }));
      // P0-1: Coordinator restart bootstrap wake injects recent 30 channel messages, all open decisions, and latest instructions.
      if (wakeKind === "bootstrap" || hasRestartedBootstrapEvent) {
        envelopeObj.recentChannelMessages = this.db.listChannelMessages(thread.channelId, 30);
        envelopeObj.openDecisions = this.db
          .listDecisionsForChannel(thread.channelId)
          .filter((decision) => decision.status === "open");
        envelopeObj.instructions = channel.instructions;
        envelopeObj.instructionsVersion = channel.instructionsVersion;
      } else if (shouldDeliverInstructions) {
        envelopeObj.instructions = channel.instructions;
        envelopeObj.instructionsVersion = channel.instructionsVersion;
      }
    } else {
      envelopeObj.threadId = thread.id;
      envelopeObj.originalUserIntents = thread.originalUserIntents;
      if (wakeKind === "bootstrap") {
        envelopeObj.protocol = buildWorkerCollaborationProtocol({
          channelTitle: channel.title,
          threadTitle: thread.title,
          goal: thread.goal,
        });
      }
      if (shouldDeliverInstructions) {
        envelopeObj.instructions = channel.instructions;
        envelopeObj.instructionsVersion = channel.instructionsVersion;
      }
    }

    const payloadJson = JSON.stringify(envelopeObj);
    const envelopeText = `[WAKE]\n${payloadJson}\n[/WAKE]`;

    const wake = this.db.runInTransaction(() => {
      const created = this.db.createActiveWake({
        id: wakeId,
        channelId: thread.channelId,
        threadId: thread.id,
        messageId,
        kind: wakeKind,
        payloadJson,
        mustFlushHeld,
        previousUnclosed,
        nowMs: now,
      });
      if (pendingInbox.length > 0) {
        this.db.markInboxDelivered(
          pendingInbox.map((row) => row.id),
          wakeId,
        );
      }
      if (thread.role === "coordinator" && hasPendingFlush) {
        this.db.setChannelPendingFlushHeld(thread.channelId, false, nowIso);
      }
      if (
        shouldDeliverInstructions ||
        (thread.role === "coordinator" && wakeKind === "bootstrap")
      ) {
        this.db.setThreadDeliveredInstructionsVersion(
          thread.id,
          channel.instructionsVersion,
          nowIso,
        );
      }
      return created;
    });

    try {
      const dispatchResult = await this.dispatchWake({
        thread,
        wake,
        messageId,
        envelopeText,
      });
      this.db.markActiveWakeDispatched(wake.id, dispatchResult.runId ?? null);
    } catch (error) {
      if (error instanceof T3RpcError) {
        // Business rejection: release active_wake, restore inbox items, and surface retryable error.
        this.db.runInTransaction(() => {
          this.db.restoreInboxItemsUndelivered(wake.id);
          this.db.deleteActiveWakeByThread(thread.id);
          if (shouldDeliverInstructions) {
            this.db.setThreadDeliveredInstructionsVersion(
              thread.id,
              deliveredInstructionsVersion,
              nowIso,
            );
          }
          if (thread.role === "coordinator" && mustFlushHeld) {
            this.db.setChannelPendingFlushHeld(thread.channelId, true, nowIso);
          }
          this.db.updateThread(thread.id, {
            status: "needs_you",
            lastError: error.message,
            nowIso,
          });
          this.db.addMessage({
            channelId: thread.channelId,
            scope: thread.role === "coordinator" ? "channel" : "thread",
            threadId: thread.role === "coordinator" ? null : thread.id,
            author: "system",
            content: `Wake dispatch rejected by T3 server: ${error.message}`,
            retryable: true,
            nowIso,
          });
        });
        this.onChannelChanged?.(thread.channelId, "wake_dispatch_rejected");
        return null;
      }
      // Transport failure: keep active_wakes row with dispatched=0 for idempotent reconnect replay.
    }

    this.onChannelChanged?.(thread.channelId, "wake_dispatched");
    return wake.id;
  }

  handlePostMessageClose(thread: ManagedThread): void {
    if (thread.role === "coordinator") {
      this.db.flushActiveWakePendingDispatchedToLastMessage(thread.id);
    }
    this.db.markActiveWakeClosedByTool(thread.id);
    if (thread.role === "coordinator") {
      const nowIso = this.nowIso();
      this.db.setChannelHoldingState(thread.channelId, {
        firstHeldAt: null,
        heldUpdatesCount: 0,
        pendingFlushHeld: false,
        nowIso,
      });
      this.db.deleteScheduledWake(thread.channelId);
    }
  }

  handleNoReplyNeeded(thread: ManagedThread, reason: NoReplyReason): NoReplyResult {
    const now = this.nowMs();
    const nowIso = this.nowIso();
    const activeWake = this.db.getActiveWakeByThread(thread.id);

    if (reason === "holding_updates") {
      if (thread.role !== "coordinator") {
        return {
          ok: false,
          error: "Only the coordinator may call no_reply_needed with reason='holding_updates'.",
        };
      }
      if (activeWake?.mustFlushHeld) {
        return {
          ok: false,
          error:
            "Cannot hold updates when mustFlushHeld is true. Call post_message(last_message=true) or no_reply_needed({ reason: 'nothing_to_add' }).",
        };
      }

      if (thread.role === "coordinator") {
        this.db.flushActiveWakePendingDispatchedToLastMessage(thread.id);
      }
      this.db.markActiveWakeClosedByTool(thread.id);
      const internal = this.db.getChannelInternal(thread.channelId);
      const lastChannelUserMsgAt = internal?.lastUserMsgAt ?? null;
      let quietScheduledAt: number | null = null;
      let timeLimitScheduledAt: number | null = null;

      // Quiet Wake is strictly gated to < 90s since last channel user message to prevent infinite quiet loops.
      if (lastChannelUserMsgAt !== null && now - lastChannelUserMsgAt < QUIET_WAKE_DELAY_MS) {
        quietScheduledAt = lastChannelUserMsgAt + QUIET_WAKE_DELAY_MS;
        this.db.upsertScheduledWake({
          channelId: thread.channelId,
          threadId: thread.id,
          kind: "quiet",
          dueAt: quietScheduledAt,
          nowMs: now,
        });
      }

      // Time Limit Wake is registered once using immutable first_held_at until fired or cleared.
      if (internal && internal.firstHeldAt === null) {
        timeLimitScheduledAt = now + TIME_LIMIT_WAKE_DELAY_MS;
        this.db.setChannelHoldingState(thread.channelId, {
          firstHeldAt: now,
          heldUpdatesCount: Math.max(1, internal.channel.heldUpdatesCount + 1),
          nowIso,
        });
        this.db.upsertScheduledWake({
          channelId: thread.channelId,
          threadId: thread.id,
          kind: "time_limit",
          dueAt: timeLimitScheduledAt,
          nowMs: now,
        });
      } else if (internal) {
        this.db.setChannelHoldingState(thread.channelId, {
          heldUpdatesCount: Math.max(1, internal.channel.heldUpdatesCount + 1),
          nowIso,
        });
        const existingLimit = this.db.getScheduledWake(thread.channelId, "time_limit");
        timeLimitScheduledAt = existingLimit?.dueAt ?? null;
      }

      this.onChannelChanged?.(thread.channelId, "holding_updates");
      return { ok: true, quietScheduledAt, timeLimitScheduledAt };
    }

    if (thread.role === "coordinator") {
      this.db.flushActiveWakePendingDispatchedToLastMessage(thread.id);
    }
    this.db.markActiveWakeClosedByTool(thread.id);
    if (thread.role === "coordinator") {
      this.db.setChannelHoldingState(thread.channelId, {
        firstHeldAt: null,
        heldUpdatesCount: 0,
        pendingFlushHeld: false,
        nowIso,
      });
      this.db.deleteScheduledWake(thread.channelId);
      this.onChannelChanged?.(thread.channelId, "no_reply_needed");
    }
    return { ok: true };
  }

  async tickScheduledWakes(): Promise<readonly string[]> {
    const now = this.nowMs();
    const nowIso = this.nowIso();
    const dueWakes = this.db.listDueScheduledWakes(now);
    const dispatchedIds: string[] = [];

    for (const scheduled of dueWakes) {
      const channel = this.db.getChannel(scheduled.channelId);
      if (!channel || channel.archivedAt !== null) {
        this.db.deleteScheduledWake(scheduled.channelId, scheduled.kind);
        continue;
      }
      // P0-3: Skip paused channels without deleting scheduled wake rows.
      if (channel.pausedAt !== null) {
        continue;
      }

      const presence = this.computePresence(scheduled.channelId);
      if (presence.state === "away") {
        // 3b locked: do not fire scheduled wakes while user is away; catch-up handles them on return.
        this.db.deleteScheduledWake(scheduled.channelId, scheduled.kind);
        continue;
      }

      this.db.deleteScheduledWake(scheduled.channelId, scheduled.kind);

      if (scheduled.kind === "time_limit") {
        this.db.setChannelHoldingState(scheduled.channelId, {
          firstHeldAt: null,
          pendingFlushHeld: true,
          nowIso,
        });
        this.db.deleteScheduledWake(scheduled.channelId, "quiet");
        const wakeId = await this.tryDispatchNextWake(scheduled.threadId, {
          forceKind: "time_limit",
          mustFlushHeld: true,
          extraEvents: [{ type: "time_limit_wake", reason: "held_updates_time_limit_reached" }],
        });
        if (wakeId) dispatchedIds.push(wakeId);
      } else {
        const wakeId = await this.tryDispatchNextWake(scheduled.threadId, {
          forceKind: "quiet",
          mustFlushHeld: false,
          extraEvents: [{ type: "quiet_wake", reason: "conversation_quiet_window_elapsed" }],
        });
        if (wakeId) dispatchedIds.push(wakeId);
      }
    }

    return dispatchedIds;
  }

  async handlePresenceReturn(channelId: string): Promise<{
    readonly releasedCount: number;
    readonly wakeId: string | null;
  }> {
    const now = this.nowMs();
    const nowIso = this.nowIso();
    const channel = this.db.getChannel(channelId);
    if (!channel) return { releasedCount: 0, wakeId: null };

    this.lastPresenceReturnByChannel.set(channelId, now);
    const coordThread = this.db.getThread(channel.coordinatorThreadId);
    if (!coordThread) return { releasedCount: 0, wakeId: null };

    const releasedCount = this.db.releaseAwayHeldInbox(channelId, coordThread.id);
    const heldCount = channel.heldUpdatesCount;
    const totalToRelease = Math.max(releasedCount, heldCount);
    if (totalToRelease === 0) {
      return { releasedCount: 0, wakeId: null };
    }

    this.db.setChannelHoldingState(channelId, {
      firstHeldAt: null,
      heldUpdatesCount: 0,
      pendingFlushHeld: true,
      nowIso,
    });
    this.db.deleteScheduledWake(channelId);

    const wakeId = await this.tryDispatchNextWake(coordThread.id, {
      forceKind: "catch_up",
      mustFlushHeld: true,
      bypassCircuitBreaker: true,
      extraEvents: [{ type: "user_returned", releasedCount: totalToRelease }],
    });
    this.onChannelChanged?.(channelId, "presence_return");
    return { releasedCount: totalToRelease, wakeId };
  }

  async handleFlushHeld(channelId: string): Promise<string | null> {
    const now = this.nowMs();
    const nowIso = this.nowIso();
    const channel = this.db.getChannel(channelId);
    if (!channel) return null;
    const coordThread = this.db.getThread(channel.coordinatorThreadId);
    if (!coordThread) return null;

    this.lastPresenceReturnByChannel.set(channelId, now);
    this.db.releaseAwayHeldInbox(channelId, coordThread.id);
    this.db.setChannelHoldingState(channelId, {
      firstHeldAt: null,
      heldUpdatesCount: 0,
      pendingFlushHeld: true,
      nowIso,
    });
    this.db.deleteScheduledWake(channelId);

    const wakeId = await this.tryDispatchNextWake(coordThread.id, {
      forceKind: "time_limit",
      mustFlushHeld: true,
      bypassCircuitBreaker: true,
      extraEvents: [{ type: "manual_flush_held" }],
    });
    this.onChannelChanged?.(channelId, "manual_flush_held");
    return wakeId;
  }

  async handleRetryCoordinator(channelId: string): Promise<string | null> {
    const now = this.nowMs();
    const nowIso = this.nowIso();
    const channel = this.db.getChannel(channelId);
    if (!channel) return null;
    if (channel.pausedAt !== null) {
      throw new HttpError(409, "Channel is paused. Resume the channel before retrying.");
    }
    const coordThread = this.db.getThread(channel.coordinatorThreadId);
    if (!coordThread) return null;

    this.lastPresenceReturnByChannel.set(channelId, now);
    this.db.resetConsecutiveAutoWakes(channelId, nowIso);
    this.db.deleteActiveWakeByThread(coordThread.id);
    this.db.releaseAwayHeldInbox(channelId, coordThread.id);
    this.db.updateThread(coordThread.id, {
      status: "working",
      lastError: null,
      nowIso,
    });

    const wakeId = await this.tryDispatchNextWake(coordThread.id, {
      forceKind: "batch",
      mustFlushHeld: false,
      bypassCircuitBreaker: true,
      extraEvents: [{ type: "user_retry_coordinator" }],
    });
    this.onChannelChanged?.(channelId, "retry_coordinator");
    return wakeId;
  }

  async handlePendingBackgroundTasksDrained(t3ThreadId: string): Promise<RunTerminalAction> {
    const deferred = this.deferredCompletionByT3ThreadId.get(t3ThreadId);
    if (!deferred) return "ignored";
    this.deferredCompletionByT3ThreadId.delete(t3ThreadId);
    return this.handleRunTerminal({
      t3ThreadId,
      runId: deferred.runId,
      userMessageId: deferred.userMessageId,
      status: "completed",
      pendingBackgroundTasksCount: 0,
    });
  }

  async handleRunTerminal(input: RunTerminalInput): Promise<RunTerminalAction> {
    if (this.db.isRetiredCoordinatorT3Thread(input.t3ThreadId)) {
      return "ignored";
    }
    const thread = this.db.getThreadByT3ThreadId(input.t3ThreadId);
    if (!thread) return "ignored";
    const channel = this.db.getChannel(thread.channelId);
    const now = this.nowMs();
    const nowIso = this.nowIso();
    const activeWake = this.db.getActiveWakeByThread(thread.id);

    // Correlate terminal runs to our active Wake via messageId so unrelated native T3 turns cannot hijack it.
    if (
      activeWake?.messageId &&
      input.userMessageId &&
      input.userMessageId !== activeWake.messageId
    ) {
      return "ignored";
    }

    if (input.status === "completed") {
      if ((input.pendingBackgroundTasksCount ?? 0) > 0) {
        this.deferredCompletionByT3ThreadId.set(input.t3ThreadId, {
          runId: input.runId,
          userMessageId: input.userMessageId,
        });
        return "waiting_background_tasks";
      }

      this.deferredCompletionByT3ThreadId.delete(input.t3ThreadId);

      if (!activeWake) {
        await this.tryDispatchNextWake(thread.id);
        return "completed_clean";
      }

      if (thread.role === "coordinator") {
        this.db.flushActiveWakePendingDispatchedToLastMessage(thread.id);
      }

      if (activeWake.closedByTool) {
        this.db.deleteActiveWakeByThread(thread.id);
        await this.tryDispatchNextWake(thread.id);
        this.onChannelChanged?.(thread.channelId, "run_completed");
        return "completed_clean";
      }

      // Unclosed completed run: retry at most 1 time with previousUnclosed=true.
      if (!activeWake.previousUnclosed) {
        this.db.deleteActiveWakeByThread(thread.id);
        if (channel?.archivedAt !== null) {
          this.onChannelChanged?.(thread.channelId, "run_completed");
          return "stopped_no_retry";
        }
        // P0-3: While paused, queue the unclosed reminder in inbox instead of dispatching or dropping.
        if (channel?.pausedAt !== null) {
          this.db.enqueueWakeInbox({
            channelId: thread.channelId,
            targetThreadId: thread.id,
            eventType: "unclosed_run_reminder",
            payload: {
              previousUnclosed: true,
              mustFlushHeld: activeWake.mustFlushHeld,
              message:
                "Previous run ended without calling post_message(last_message=true) or no_reply_needed. Close this wake explicitly.",
            },
            awayHeld: false,
            nowMs: now,
          });
          this.onChannelChanged?.(thread.channelId, "run_completed_paused_unclosed");
          return "retried_unclosed";
        }
        await this.tryDispatchNextWake(thread.id, {
          forceKind: "retry_unclosed",
          previousUnclosed: true,
          mustFlushHeld: activeWake.mustFlushHeld,
          bypassCircuitBreaker: true,
          extraEvents: [
            {
              type: "unclosed_run_reminder",
              message:
                "Previous run ended without calling post_message(last_message=true) or no_reply_needed. Close this wake explicitly.",
            },
          ],
        });
        return "retried_unclosed";
      }

      // Second consecutive unclosed run: stop retrying and escalate cleanly.
      this.db.deleteActiveWakeByThread(thread.id);
      const errorText =
        thread.role === "worker"
          ? "Worker completed twice without closing its wake via Hearthbot."
          : "Coordinator completed twice without calling post_message or no_reply_needed.";
      this.db.updateThread(thread.id, {
        status: "needs_you",
        lastError: errorText,
        nowIso,
      });

      if (thread.role === "worker") {
        const channel = this.db.getChannel(thread.channelId);
        if (channel) {
          await this.enqueueEvent({
            channelId: thread.channelId,
            targetThreadId: channel.coordinatorThreadId,
            eventType: "worker_unclosed",
            payload: {
              threadId: thread.id,
              title: thread.title,
              error: errorText,
            },
          });
        }
      } else {
        this.db.addMessage({
          channelId: thread.channelId,
          scope: "channel",
          author: "system",
          content: errorText,
          retryable: true,
          nowIso,
        });
      }
      this.onChannelChanged?.(thread.channelId, "run_escalated_unclosed");
      return "escalated_unclosed";
    }

    this.deferredCompletionByT3ThreadId.delete(input.t3ThreadId);

    if (input.status === "failed") {
      if (thread.role === "coordinator") {
        this.db.flushActiveWakePendingDispatchedToLastMessage(thread.id);
      }
      this.db.deleteActiveWakeByThread(thread.id);
      const errorText = input.errorMessage?.trim() || "Provider run failed.";
      this.db.updateThread(thread.id, {
        status: "needs_you",
        lastError: errorText,
        nowIso,
      });

      if (thread.role === "worker") {
        const channel = this.db.getChannel(thread.channelId);
        if (channel) {
          await this.enqueueEvent({
            channelId: thread.channelId,
            targetThreadId: channel.coordinatorThreadId,
            eventType: "worker_failed",
            payload: {
              threadId: thread.id,
              title: thread.title,
              error: errorText,
            },
          });
        }
      } else {
        this.db.addMessage({
          channelId: thread.channelId,
          scope: "channel",
          author: "system",
          content: `Coordinator run failed: ${errorText}`,
          retryable: true,
          nowIso,
        });
      }
      this.onChannelChanged?.(thread.channelId, "run_failed");
      return "failed_surfaced";
    }

    // interrupted | cancelled | rolled_back: never auto-retry; update worker status & drain queued user messages.
    if (thread.role === "coordinator") {
      this.db.flushActiveWakePendingDispatchedToLastMessage(thread.id);
    }
    this.db.deleteActiveWakeByThread(thread.id);
    if (thread.role === "worker" && thread.status === "working") {
      this.db.updateThread(thread.id, {
        status: "needs_you",
        lastError: "Thread stopped.",
        nowIso,
      });
    }
    const pendingUserMessages = this.db
      .listPendingInbox(thread.id, false)
      .some((ev) => ev.eventType === "user_message" || ev.eventType === "user_thread_message");
    if (pendingUserMessages) {
      await this.tryDispatchNextWake(thread.id, { bypassCircuitBreaker: true });
    }
    this.onChannelChanged?.(thread.channelId, `run_${input.status}`);
    return "stopped_no_retry";
  }

  async replayUndispatchedActiveWakes(onlyChannelId?: string): Promise<number> {
    let replayed = 0;
    for (const wake of this.db.listAllActiveWakes()) {
      if (wake.dispatched) continue;
      if (onlyChannelId !== undefined && wake.channelId !== onlyChannelId) continue;
      const channel = this.db.getChannel(wake.channelId);
      // P0-3: Never replay undispatched wakes while channel is paused or archived.
      if (!channel || channel.pausedAt !== null || channel.archivedAt !== null) continue;
      const thread = this.db.getThread(wake.threadId);
      if (!thread) continue;
      const messageId = wake.messageId ?? generateId("t3msg");
      try {
        const result = await this.dispatchWake({
          thread,
          wake,
          messageId,
          envelopeText: `[WAKE]\n${wake.payloadJson}\n[/WAKE]`,
        });
        this.db.markActiveWakeDispatched(wake.id, result.runId ?? null);
        replayed += 1;
      } catch (error) {
        if (error instanceof T3RpcError) {
          const nowIso = this.nowIso();
          this.db.runInTransaction(() => {
            this.db.restoreInboxItemsUndelivered(wake.id);
            this.db.deleteActiveWakeByThread(thread.id);
            this.db.updateThread(thread.id, {
              status: "needs_you",
              lastError: error.message,
              nowIso,
            });
          });
        }
      }
    }
    return replayed;
  }
}
