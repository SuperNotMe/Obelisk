/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- standalone node:test suite for ProjectsDb */
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTest from "node:test";

import { ProjectsDb } from "../src/db.ts";

const T0 = "2026-12-28T10:00:00.000Z";
const T0_MS = 1_798_452_000_000;

NodeTest.describe("ProjectsDb", () => {
  NodeTest.it("persists core tables without any Phase 2 memory tables", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-projects-db-"));
    const dbPath = NodePath.join(tmpDir, "projects.sqlite");

    try {
      const db = new ProjectsDb(dbPath);
      const channel = db.createChannel({
        id: "ch_1",
        title: "Payments",
        targetT3ProjectId: "proj_repo",
        targetWorkspaceRoot: "/repo/payments",
        coordinatorThreadId: "th_coord_1",
        defaultModelSelection: { instanceId: "claude", model: "claude-sonnet" },
        defaultRuntimeMode: "full-access",
        nowIso: T0,
      });

      const coord = db.createThread({
        id: "th_coord_1",
        channelId: channel.id,
        role: "coordinator",
        t3ThreadId: "t3_coord_1",
        title: "Payments Coordinator",
        modelSelection: channel.defaultModelSelection,
        nowIso: T0,
      });

      const userMsg = db.addMessage({
        id: "msg_u1",
        channelId: channel.id,
        scope: "channel",
        author: "user",
        content: "Refactor Stripe webhook retries with exponential backoff.",
        nowIso: T0,
      });

      const worker = db.createThread({
        id: "th_w1",
        channelId: channel.id,
        role: "worker",
        t3ThreadId: "t3_w1",
        title: "Webhook retries",
        goal: "Implement webhook retry backoff",
        modelSelection: channel.defaultModelSelection,
        sourceUserMessageIds: [userMsg.id],
        nowIso: T0,
      });

      db.enqueueWakeInbox({
        channelId: channel.id,
        targetThreadId: coord.id,
        eventType: "thread_message",
        payload: { threadId: worker.id },
        nowMs: T0_MS,
      });
      db.createActiveWake({
        id: "wk_1",
        channelId: channel.id,
        threadId: coord.id,
        kind: "batch",
        payloadJson: "{}",
        nowMs: T0_MS,
      });
      db.upsertScheduledWake({
        channelId: channel.id,
        threadId: coord.id,
        kind: "time_limit",
        dueAt: T0_MS + 600_000,
        nowMs: T0_MS,
      });
      db.close();

      // Reopen and verify persistence + schema constraints.
      const reopened = new ProjectsDb(dbPath);
      const loadedChannel = reopened.getChannel("ch_1");
      NodeAssert.ok(loadedChannel);
      NodeAssert.equal(loadedChannel.title, "Payments");

      const loadedWorker = reopened.getThreadByT3ThreadId("t3_w1");
      NodeAssert.ok(loadedWorker);
      NodeAssert.equal(loadedWorker.originalUserIntents.length, 1);
      NodeAssert.equal(
        loadedWorker.originalUserIntents[0]?.content,
        "Refactor Stripe webhook retries with exponential backoff.",
      );
      NodeAssert.equal(reopened.getActiveWakeByThread("th_coord_1")?.commandId, "wake:wk_1");
      NodeAssert.equal(reopened.listDueScheduledWakes(T0_MS + 600_000).length, 1);
      reopened.close();

      const inspect = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      const tables = (
        inspect
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
          .all() as { readonly name: string }[]
      ).map((row) => row.name);
      inspect.close();

      NodeAssert.deepEqual(tables, [
        "active_wakes",
        "channel_threads",
        "channels",
        "decisions",
        "messages",
        "retired_coordinator_threads",
        "scheduled_wakes",
        "wake_inbox",
      ]);
      NodeAssert.equal(
        tables.some((name) => name.includes("memory")),
        false,
      );
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  NodeTest.it("smoothly migrates a pre-v3 Phase 1 SQLite database in place", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-projects-migrate-"));
    const dbPath = NodePath.join(tmpDir, "projects.sqlite");

    try {
      const legacy = new NodeSqlite.DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE channels (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          target_t3_project_id TEXT NOT NULL,
          target_workspace_root TEXT NOT NULL,
          coordinator_thread_id TEXT NOT NULL,
          default_model_json TEXT NOT NULL,
          default_runtime_mode TEXT NOT NULL,
          last_user_msg_at INTEGER,
          first_held_at INTEGER,
          held_updates_count INTEGER NOT NULL DEFAULT 0,
          consecutive_auto_wakes INTEGER NOT NULL DEFAULT 0,
          has_unread_deliverable INTEGER NOT NULL DEFAULT 0,
          archived_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE channel_threads (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          role TEXT NOT NULL,
          t3_thread_id TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          goal TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL,
          summary_line TEXT NOT NULL DEFAULT '',
          checklist_json TEXT NOT NULL DEFAULT '[]',
          active_pr_ref TEXT,
          workspace_mode TEXT NOT NULL DEFAULT 'worktree',
          worktree_path TEXT,
          branch TEXT,
          model_json TEXT NOT NULL,
          source_user_message_ids_json TEXT NOT NULL DEFAULT '[]',
          last_error TEXT,
          archived_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          scope TEXT NOT NULL,
          thread_id TEXT,
          author TEXT NOT NULL,
          content TEXT NOT NULL,
          outputs_json TEXT NOT NULL DEFAULT '[]',
          retryable INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE TABLE decisions (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          thread_id TEXT,
          kind TEXT NOT NULL,
          status TEXT NOT NULL,
          title TEXT NOT NULL,
          question TEXT NOT NULL,
          options_json TEXT NOT NULL DEFAULT '[]',
          allow_freeform INTEGER NOT NULL DEFAULT 1,
          blocking INTEGER NOT NULL DEFAULT 1,
          runtime_request_id TEXT,
          runtime_request_kind TEXT,
          user_only INTEGER NOT NULL DEFAULT 0,
          selected_option_id TEXT,
          answer_text TEXT,
          answered_at TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE wake_inbox (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          target_thread_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          away_held INTEGER NOT NULL DEFAULT 0,
          delivered_wake_id TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE active_wakes (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          thread_id TEXT NOT NULL UNIQUE,
          command_id TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          must_flush_held INTEGER NOT NULL DEFAULT 0,
          previous_unclosed INTEGER NOT NULL DEFAULT 0,
          closed_by_tool INTEGER NOT NULL DEFAULT 0,
          dispatched INTEGER NOT NULL DEFAULT 0,
          run_id TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE scheduled_wakes (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          due_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          UNIQUE(channel_id, kind)
        );
        INSERT INTO channels VALUES (
          'ch_legacy', 'Legacy', 'proj_1', '/repo/legacy', 'th_coord_legacy',
          '{"instanceId":"claude","model":"claude-sonnet"}', 'full-access',
          NULL, NULL, 0, 0, 0, NULL, '${T0}', '${T0}'
        );
        INSERT INTO channel_threads VALUES (
          'th_coord_legacy', 'ch_legacy', 'coordinator', 't3_coord_legacy', 'Legacy Coordinator',
          '', 'working', '', '[]', NULL, 'root', NULL, NULL,
          '{"instanceId":"claude","model":"claude-sonnet"}', '[]', NULL, NULL, '${T0}', '${T0}'
        );
        INSERT INTO active_wakes VALUES (
          'wk_legacy', 'ch_legacy', 'th_coord_legacy', 'wake:wk_legacy', 'batch', '{}',
          0, 0, 0, 1, NULL, ${T0_MS}
        );
      `);
      legacy.close();

      const upgraded = new ProjectsDb(dbPath);
      const ch = upgraded.getChannel("ch_legacy");
      NodeAssert.ok(ch);
      NodeAssert.equal(ch.instructions, "");
      NodeAssert.equal(ch.instructionsVersion, 0);
      NodeAssert.deepEqual(ch.coordinatorModelSelection, ch.defaultModelSelection);
      NodeAssert.equal(ch.pausedAt, null);

      const activeWake = upgraded.getActiveWakeByThread("th_coord_legacy");
      NodeAssert.ok(activeWake);
      NodeAssert.equal(activeWake.startedAt, new Date(T0_MS).toISOString());
      NodeAssert.deepEqual(activeWake.pendingDispatchedThreadIds, []);
      NodeAssert.equal(upgraded.getThreadDeliveredInstructionsVersion("th_coord_legacy"), 0);
      NodeAssert.deepEqual(upgraded.listRetiredCoordinatorT3ThreadIds("ch_legacy"), []);
      upgraded.close();
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
