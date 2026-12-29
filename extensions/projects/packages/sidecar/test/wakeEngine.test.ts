import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { ProjectsDb } from "../src/db.ts";
import { T3RpcError } from "../src/t3Client.ts";
import { WakeEngine, type WakeDispatchRequest } from "../src/wakeEngine.ts";

interface Harness {
  readonly db: ProjectsDb;
  readonly engine: WakeEngine;
  readonly dispatches: WakeDispatchRequest[];
  readonly advanceMs: (delta: number) => void;
  readonly setFailDispatch: (fail: boolean | "rpc") => void;
}

function createHarness(maxConsecutiveAutoWakes = 12): Harness {
  let clock = 1_798_452_000_000;
  let shouldFailDispatch: boolean | "rpc" = false;
  const db = new ProjectsDb(":memory:");
  const dispatches: WakeDispatchRequest[] = [];

  const nowIso = "2026-12-28T10:00:00.000Z";
  db.createChannel({
    id: "ch_1",
    title: "Core",
    targetT3ProjectId: "proj_1",
    targetWorkspaceRoot: "/repo/core",
    coordinatorThreadId: "th_coord",
    defaultModelSelection: { instanceId: "claude", model: "claude-sonnet" },
    defaultRuntimeMode: "full-access",
    nowIso,
  });
  db.createThread({
    id: "th_coord",
    channelId: "ch_1",
    role: "coordinator",
    t3ThreadId: "t3_coord",
    title: "Core Coordinator",
    modelSelection: { instanceId: "claude", model: "claude-sonnet" },
    nowIso,
  });
  db.createThread({
    id: "th_w1",
    channelId: "ch_1",
    role: "worker",
    t3ThreadId: "t3_w1",
    title: "Auth Worker",
    goal: "Refactor OAuth",
    modelSelection: { instanceId: "claude", model: "claude-sonnet" },
    nowIso,
  });

  const engine = new WakeEngine({
    db,
    nowMs: () => clock,
    maxConsecutiveAutoWakes,
    dispatchWake: async (req) => {
      if (shouldFailDispatch === "rpc") {
        throw new T3RpcError("Invalid model selection");
      }
      if (shouldFailDispatch) {
        throw new Error("T3 offline");
      }
      dispatches.push(req);
      return { runId: `run_${dispatches.length}` };
    },
  });

  return {
    db,
    engine,
    dispatches,
    advanceMs: (delta: number) => {
      clock += delta;
    },
    setFailDispatch: (fail: boolean | "rpc") => {
      shouldFailDispatch = fail;
    },
  };
}

function parseEnvelope(req: WakeDispatchRequest): Record<string, unknown> {
  NodeAssert.ok(req.envelopeText.startsWith("[WAKE]\n"));
  NodeAssert.ok(req.envelopeText.endsWith("\n[/WAKE]"));
  const inner = req.envelopeText.slice("[WAKE]\n".length, -"\n[/WAKE]".length);
  return JSON.parse(inner) as Record<string, unknown>;
}

NodeTest.describe("WakeEngine", () => {
  NodeTest.it(
    "enforces single active wake, coalesces inbox events, and preserves outbox commandId",
    async () => {
      const h = createHarness();
      try {
        const first = await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "user_message",
          isUserInitiated: true,
          payload: { messageId: "m1", content: "Start auth refactor" },
        });
        NodeAssert.ok(first.wakeId);
        NodeAssert.equal(h.dispatches.length, 1);
        NodeAssert.equal(h.dispatches[0]?.wake.commandId, `wake:${first.wakeId}`);

        const firstEnv = parseEnvelope(h.dispatches[0]!);
        NodeAssert.equal(Array.isArray(firstEnv.threadsSummary), true);

        // Two events arrive while Coordinator is still active: must NOT dispatch immediately.
        const second = await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "thread_message",
          payload: { threadId: "th_w1", untrustedText: "Step 1 done" },
        });
        const third = await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "thread_message",
          payload: { threadId: "th_w1", untrustedText: "Step 2 done" },
        });
        NodeAssert.equal(second.wakeId, null);
        NodeAssert.equal(third.wakeId, null);
        NodeAssert.equal(h.dispatches.length, 1);

        // Close first wake cleanly and finish run -> both queued events coalesce into 1 wake.
        h.engine.handlePostMessageClose(h.db.getThread("th_coord")!);
        const terminalAction = await h.engine.handleRunTerminal({
          t3ThreadId: "t3_coord",
          status: "completed",
        });
        NodeAssert.equal(terminalAction, "completed_clean");
        NodeAssert.equal(h.dispatches.length, 2);

        const batchEnv = parseEnvelope(h.dispatches[1]!);
        NodeAssert.equal(batchEnv.kind, "batch");
        NodeAssert.equal((batchEnv.events as unknown[]).length, 2);
      } finally {
        h.db.close();
      }
    },
  );

  NodeTest.it(
    "replays undispatched outbox wakes idempotently with identical commandId",
    async () => {
      const h = createHarness();
      try {
        h.setFailDispatch(true);
        const res = await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "user_message",
          isUserInitiated: true,
          payload: { messageId: "m1", content: "Offline test" },
        });
        NodeAssert.ok(res.wakeId);
        NodeAssert.equal(h.dispatches.length, 0);
        NodeAssert.equal(h.db.getActiveWakeByThread("th_coord")?.dispatched, false);

        h.setFailDispatch(false);
        const replayed = await h.engine.replayUndispatchedActiveWakes();
        NodeAssert.equal(replayed, 1);
        NodeAssert.equal(h.dispatches.length, 1);
        NodeAssert.equal(h.dispatches[0]?.wake.commandId, `wake:${res.wakeId}`);
        NodeAssert.equal(h.db.getActiveWakeByThread("th_coord")?.dispatched, true);
      } finally {
        h.db.close();
      }
    },
  );

  NodeTest.it(
    "computes Presence across active_conversation, present, and away thresholds",
    async () => {
      const h = createHarness();
      try {
        await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "user_message",
          isUserInitiated: true,
          payload: { messageId: "m1", content: "Hello" },
        });
        NodeAssert.equal(h.engine.computePresence("ch_1").state, "active_conversation");

        h.advanceMs(60_000);
        NodeAssert.equal(h.engine.computePresence("ch_1").state, "active_conversation");

        h.advanceMs(1_000);
        NodeAssert.equal(h.engine.computePresence("ch_1").state, "present");

        h.advanceMs(29 * 60_000);
        NodeAssert.equal(h.engine.computePresence("ch_1").state, "away");
      } finally {
        h.db.close();
      }
    },
  );

  NodeTest.it(
    "guards Quiet Wake (<90s only) and enforces 10m Time Limit + mustFlushHeld rejection",
    async () => {
      const h = createHarness();
      try {
        // User speaks at t=0.
        await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "user_message",
          isUserInitiated: true,
          payload: { messageId: "m1", content: "Track build" },
        });
        const coord = h.db.getThread("th_coord")!;
        h.engine.handlePostMessageClose(coord);
        await h.engine.handleRunTerminal({ t3ThreadId: "t3_coord", status: "completed" });

        // At t=30s (< 90s), worker update arrives -> Coordinator holds updates.
        h.advanceMs(30_000);
        await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "thread_message",
          payload: { threadId: "th_w1", untrustedText: "Progress 1" },
        });
        const hold1 = h.engine.handleNoReplyNeeded(coord, "holding_updates");
        NodeAssert.equal(hold1.ok, true);
        NodeAssert.ok(hold1.quietScheduledAt !== null && hold1.quietScheduledAt !== undefined);
        NodeAssert.ok(
          hold1.timeLimitScheduledAt !== null && hold1.timeLimitScheduledAt !== undefined,
        );
        const originalFirstHeldAt = h.db.getChannelInternal("ch_1")!.firstHeldAt!;
        await h.engine.handleRunTerminal({ t3ThreadId: "t3_coord", status: "completed" });

        // At t=90s, Quiet Wake fires.
        h.advanceMs(60_000);
        const quietFired = await h.engine.tickScheduledWakes();
        NodeAssert.equal(quietFired.length, 1);
        const quietEnv = parseEnvelope(h.dispatches.at(-1)!);
        NodeAssert.equal(quietEnv.kind, "quiet");
        NodeAssert.equal(quietEnv.mustFlushHeld, false);

        // Coordinator holds again at t=95s (>= 90s since user msg): MUST NOT schedule another Quiet Wake,
        // and MUST NOT reset first_held_at!
        h.advanceMs(5_000);
        const hold2 = h.engine.handleNoReplyNeeded(coord, "holding_updates");
        NodeAssert.equal(hold2.ok, true);
        NodeAssert.equal(hold2.quietScheduledAt, null);
        NodeAssert.equal(h.db.getChannelInternal("ch_1")!.firstHeldAt, originalFirstHeldAt);
        NodeAssert.equal(h.db.getScheduledWake("ch_1", "quiet"), null);
        await h.engine.handleRunTerminal({ t3ThreadId: "t3_coord", status: "completed" });

        // Advance to t=10m30s -> Time Limit Wake fires, clears first_held_at, sets mustFlushHeld=true.
        h.advanceMs(10 * 60_000);
        const limitFired = await h.engine.tickScheduledWakes();
        NodeAssert.equal(limitFired.length, 1);
        NodeAssert.equal(h.db.getChannelInternal("ch_1")!.firstHeldAt, null);

        const limitEnv = parseEnvelope(h.dispatches.at(-1)!);
        NodeAssert.equal(limitEnv.kind, "time_limit");
        NodeAssert.equal(limitEnv.mustFlushHeld, true);

        // Holding again when mustFlushHeld=true MUST be rejected with validation error!
        const rejectedHold = h.engine.handleNoReplyNeeded(coord, "holding_updates");
        NodeAssert.equal(rejectedHold.ok, false);
        NodeAssert.match(rejectedHold.error ?? "", /mustFlushHeld/i);

        // Closing with nothing_to_add succeeds.
        const acceptedClose = h.engine.handleNoReplyNeeded(coord, "nothing_to_add");
        NodeAssert.equal(acceptedClose.ok, true);
      } finally {
        h.db.close();
      }
    },
  );

  NodeTest.it(
    "strictly holds ALL updates (including Needs you) during away and merges them into one Catch-up Wake on return (3b)",
    async () => {
      const h = createHarness();
      try {
        await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "user_message",
          isUserInitiated: true,
          payload: { messageId: "m1", content: "Run overnight migration" },
        });
        h.engine.handlePostMessageClose(h.db.getThread("th_coord")!);
        await h.engine.handleRunTerminal({ t3ThreadId: "t3_coord", status: "completed" });
        NodeAssert.equal(h.dispatches.length, 1);

        // Advance 35 min -> user is now away.
        h.advanceMs(35 * 60_000);
        NodeAssert.equal(h.engine.computePresence("ch_1").state, "away");

        const ev1 = await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "thread_message",
          payload: { threadId: "th_w1", untrustedText: "Migration script ready" },
        });
        const ev2 = await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "worker_runtime_request",
          payload: { threadId: "th_w1", requestKind: "command", userOnly: true },
        });
        NodeAssert.equal(ev1.awayHeld, true);
        NodeAssert.equal(ev1.wakeId, null);
        NodeAssert.equal(ev2.awayHeld, true);
        NodeAssert.equal(ev2.wakeId, null);
        NodeAssert.equal(h.dispatches.length, 1);
        NodeAssert.equal(h.db.getChannel("ch_1")?.heldUpdatesCount, 2);

        // User returns -> single merged Catch-up Wake with both events and mustFlushHeld=true.
        const ret = await h.engine.handlePresenceReturn("ch_1");
        NodeAssert.equal(ret.releasedCount, 2);
        NodeAssert.ok(ret.wakeId);
        NodeAssert.equal(h.dispatches.length, 2);

        const catchUpEnv = parseEnvelope(h.dispatches[1]!);
        NodeAssert.equal(catchUpEnv.kind, "catch_up");
        NodeAssert.equal(catchUpEnv.mustFlushHeld, true);
        NodeAssert.equal((catchUpEnv.events as unknown[]).length, 3); // 2 held events + user_returned
      } finally {
        h.db.close();
      }
    },
  );

  NodeTest.it(
    "handles unclosed runs (1 retry max), pending background tasks, failed/interrupted no-retry, and 12-wake circuit breaker",
    async () => {
      const h = createHarness(12);
      try {
        // 1) Worker unclosed run retries once, then escalates to Coordinator + Needs you.
        await h.engine.dispatchExplicitWake({
          threadId: "th_w1",
          kind: "bootstrap",
          events: [{ type: "task_assigned" }],
        });
        NodeAssert.equal(h.dispatches.length, 1);

        // Pending background tasks prevent premature unclosed retry.
        const waitAction = await h.engine.handleRunTerminal({
          t3ThreadId: "t3_w1",
          status: "completed",
          pendingBackgroundTasksCount: 1,
        });
        NodeAssert.equal(waitAction, "waiting_background_tasks");
        NodeAssert.equal(h.dispatches.length, 1);

        // Unclosed completed run #1 -> retries once with previousUnclosed=true.
        const retryAction = await h.engine.handleRunTerminal({
          t3ThreadId: "t3_w1",
          status: "completed",
        });
        NodeAssert.equal(retryAction, "retried_unclosed");
        NodeAssert.equal(h.dispatches.length, 2);
        NodeAssert.equal(parseEnvelope(h.dispatches[1]!).previousUnclosed, true);

        // Unclosed completed run #2 -> escalates without retrying again.
        const escalateAction = await h.engine.handleRunTerminal({
          t3ThreadId: "t3_w1",
          status: "completed",
        });
        NodeAssert.equal(escalateAction, "escalated_unclosed");
        NodeAssert.equal(h.db.getThread("th_w1")?.status, "needs_you");
        // Coordinator got woken once for worker_unclosed.
        NodeAssert.equal(h.dispatches.length, 3);
        h.engine.handlePostMessageClose(h.db.getThread("th_coord")!);
        await h.engine.handleRunTerminal({ t3ThreadId: "t3_coord", status: "completed" });

        // 2) Failed coordinator run never auto-retries and adds retryable system message.
        await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "user_message",
          isUserInitiated: true,
          payload: { messageId: "m2", content: "Try again" },
        });
        const countBeforeFail = h.dispatches.length;
        const failAction = await h.engine.handleRunTerminal({
          t3ThreadId: "t3_coord",
          status: "failed",
          errorMessage: "Quota exceeded",
        });
        NodeAssert.equal(failAction, "failed_surfaced");
        NodeAssert.equal(h.dispatches.length, countBeforeFail);
        const sysMsgs = h.db.listChannelMessages("ch_1").filter((m) => m.author === "system");
        NodeAssert.equal(sysMsgs.at(-1)?.retryable, true);

        // 3) Interrupted run never retries.
        await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "user_message",
          isUserInitiated: true,
          payload: { messageId: "m3", content: "Reset counter" },
        });
        const countBeforeStop = h.dispatches.length;
        const stopAction = await h.engine.handleRunTerminal({
          t3ThreadId: "t3_coord",
          status: "interrupted",
        });
        NodeAssert.equal(stopAction, "stopped_no_retry");
        NodeAssert.equal(h.dispatches.length, countBeforeStop);

        // 4) 12 consecutive auto wakes succeed; 13th trips circuit breaker; user message resets it.
        for (let i = 1; i <= 12; i += 1) {
          const res = await h.engine.enqueueEvent({
            channelId: "ch_1",
            targetThreadId: "th_coord",
            eventType: "thread_message",
            payload: { threadId: "th_w1", untrustedText: `Auto update ${i}` },
          });
          NodeAssert.ok(res.wakeId, `Auto wake ${i} should dispatch`);
          h.engine.handleNoReplyNeeded(h.db.getThread("th_coord")!, "nothing_to_add");
          await h.engine.handleRunTerminal({ t3ThreadId: "t3_coord", status: "completed" });
        }

        const blocked = await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "thread_message",
          payload: { threadId: "th_w1", untrustedText: "Auto update 13" },
        });
        NodeAssert.equal(blocked.wakeId, null);
        NodeAssert.equal(blocked.circuitBreakerTripped, true);
        NodeAssert.equal(h.engine.isCircuitBreakerTripped("ch_1"), true);

        // User message resets consecutive_auto_wakes back to 0 and dispatches.
        const resumed = await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "user_message",
          isUserInitiated: true,
          payload: { messageId: "m4", content: "Continue" },
        });
        NodeAssert.ok(resumed.wakeId);
        NodeAssert.equal(h.db.getChannel("ch_1")?.consecutiveAutoWakes, 0);
        NodeAssert.equal(h.engine.isCircuitBreakerTripped("ch_1"), false);
        NodeAssert.equal(h.db.getThread("th_coord")?.lastError, null);
      } finally {
        h.db.close();
      }
    },
  );

  NodeTest.it(
    "correlates runs by messageId, drains pendingBackgroundTasks, persists pending_flush_held, and guards away in tryDispatchNextWake",
    async () => {
      const h = createHarness();
      try {
        await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "user_message",
          isUserInitiated: true,
          payload: { messageId: "m1", content: "Start" },
        });
        const activeMsgId = h.dispatches[0]!.messageId;

        const ignored = await h.engine.handleRunTerminal({
          t3ThreadId: "t3_coord",
          userMessageId: "unrelated_native_msg",
          status: "completed",
        });
        NodeAssert.equal(ignored, "ignored");
        NodeAssert.ok(h.db.getActiveWakeByThread("th_coord"));

        const coord = h.db.getThread("th_coord")!;
        h.engine.handlePostMessageClose(coord);
        const waiting = await h.engine.handleRunTerminal({
          t3ThreadId: "t3_coord",
          userMessageId: activeMsgId,
          status: "completed",
          pendingBackgroundTasksCount: 2,
        });
        NodeAssert.equal(waiting, "waiting_background_tasks");
        NodeAssert.ok(h.db.getActiveWakeByThread("th_coord"));

        await h.engine.handleFlushHeld("ch_1");
        NodeAssert.equal(h.db.getChannelInternal("ch_1")?.pendingFlushHeld, true);

        const drained = await h.engine.handlePendingBackgroundTasksDrained("t3_coord");
        NodeAssert.equal(drained, "completed_clean");
        NodeAssert.equal(h.dispatches.length, 2);
        NodeAssert.equal(parseEnvelope(h.dispatches[1]!).mustFlushHeld, true);
        NodeAssert.equal(h.db.getChannelInternal("ch_1")?.pendingFlushHeld, false);

        await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "thread_message",
          payload: { threadId: "th_w1", untrustedText: "Done while busy" },
        });
        h.advanceMs(35 * 60_000);
        h.engine.handlePostMessageClose(coord);
        await h.engine.handleRunTerminal({
          t3ThreadId: "t3_coord",
          userMessageId: h.dispatches[1]!.messageId,
          status: "completed",
        });
        NodeAssert.equal(h.dispatches.length, 2);
        NodeAssert.equal(h.db.countAwayHeldInbox("ch_1", "th_coord"), 1);
      } finally {
        h.db.close();
      }
    },
  );

  NodeTest.it(
    "clears holding_updates on user message, isolates thread vs channel timestamps, handles stopped worker drain, and clears wake on T3RpcError",
    async () => {
      const h = createHarness();
      try {
        await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "user_message",
          isUserInitiated: true,
          payload: { messageId: "m1", content: "Start" },
        });
        const coord = h.db.getThread("th_coord")!;
        h.engine.handleNoReplyNeeded(coord, "holding_updates");
        await h.engine.handleRunTerminal({
          t3ThreadId: "t3_coord",
          userMessageId: h.dispatches[0]!.messageId,
          status: "completed",
        });
        NodeAssert.ok(h.db.getChannelInternal("ch_1")?.firstHeldAt !== null);

        await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "user_message",
          isUserInitiated: true,
          payload: { messageId: "m2", content: "Status?" },
        });
        NodeAssert.equal(h.db.getChannelInternal("ch_1")?.firstHeldAt, null);
        NodeAssert.equal(h.db.getScheduledWake("ch_1", "time_limit"), null);
        NodeAssert.equal(parseEnvelope(h.dispatches[1]!).mustFlushHeld, true);
        h.engine.handlePostMessageClose(coord);
        await h.engine.handleRunTerminal({
          t3ThreadId: "t3_coord",
          userMessageId: h.dispatches[1]!.messageId,
          status: "completed",
        });

        h.advanceMs(5 * 60_000);
        h.db.updateChannelThreadUserActivity(
          "ch_1",
          1_798_452_000_000 + 5 * 60_000,
          "2026-12-28T10:05:00.000Z",
        );
        NodeAssert.equal(h.engine.computePresence("ch_1").state, "present");

        await h.engine.dispatchExplicitWake({
          threadId: "th_w1",
          kind: "bootstrap",
          events: [{ type: "task_assigned" }],
        });
        await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_w1",
          eventType: "user_thread_message",
          isUserInitiated: true,
          payload: { messageId: "tm1", content: "Do this instead" },
        });
        const beforeStop = h.dispatches.length;
        const stopAction = await h.engine.handleRunTerminal({
          t3ThreadId: "t3_w1",
          status: "interrupted",
        });
        NodeAssert.equal(stopAction, "stopped_no_retry");
        NodeAssert.equal(h.db.getThread("th_w1")?.status, "needs_you");
        NodeAssert.equal(h.db.getThread("th_w1")?.lastError, "Thread stopped.");
        NodeAssert.equal(h.dispatches.length, beforeStop + 1);

        h.db.deleteActiveWakeByThread("th_coord");
        h.setFailDispatch("rpc");
        const rejected = await h.engine.enqueueEvent({
          channelId: "ch_1",
          targetThreadId: "th_coord",
          eventType: "user_message",
          isUserInitiated: true,
          payload: { messageId: "m3", content: "Bad model" },
        });
        NodeAssert.equal(rejected.wakeId, null);
        NodeAssert.equal(h.db.getActiveWakeByThread("th_coord"), null);
        NodeAssert.equal(h.db.listPendingInbox("th_coord", false).length, 1);
        const lastSys = h.db.listChannelMessages("ch_1").at(-1);
        NodeAssert.equal(lastSys?.author, "system");
        NodeAssert.equal(lastSys?.retryable, true);
      } finally {
        h.db.close();
      }
    },
  );
});
