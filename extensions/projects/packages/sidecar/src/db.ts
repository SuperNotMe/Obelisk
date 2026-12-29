/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- standalone non-Effect sqlite storage layer */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type {
  Channel,
  ChecklistItem,
  DecisionCard,
  DecisionKind,
  DecisionOption,
  DecisionQuestion,
  DecisionStatus,
  ManagedThread,
  MessageAuthor,
  MessageScope,
  MessageThreadLink,
  ModelSelectionRef,
  OriginalUserIntent,
  OutputRef,
  ProjectMessage,
  RuntimeMode,
  ThreadRole,
  ThreadStatus,
  WorkspaceMode,
} from "@t3-projects/contracts";

export type WakeKind =
  | "user_message"
  | "batch"
  | "quiet"
  | "time_limit"
  | "catch_up"
  | "retry_unclosed"
  | "bootstrap"
  | "relay";

export type ScheduledWakeKind = "quiet" | "time_limit";

export interface WakeInboxRow {
  readonly id: string;
  readonly channelId: string;
  readonly targetThreadId: string;
  readonly eventType: string;
  readonly payload: Record<string, unknown>;
  readonly awayHeld: boolean;
  readonly deliveredWakeId: string | null;
  readonly createdAt: number;
}

export interface ActiveWakeRow {
  readonly id: string;
  readonly channelId: string;
  readonly threadId: string;
  readonly commandId: string;
  readonly messageId: string | null;
  readonly kind: WakeKind;
  readonly payloadJson: string;
  readonly mustFlushHeld: boolean;
  readonly previousUnclosed: boolean;
  readonly closedByTool: boolean;
  readonly dispatched: boolean;
  readonly runId: string | null;
  readonly startedAt: string;
  readonly pendingDispatchedThreadIds: readonly string[];
  readonly postedMessageCount: number;
  readonly lastPostedMessageId: string | null;
  readonly inferredReportedMessageId: string | null;
  readonly createdAt: number;
}

export interface ScheduledWakeRow {
  readonly id: string;
  readonly channelId: string;
  readonly threadId: string;
  readonly kind: ScheduledWakeKind;
  readonly dueAt: number;
  readonly createdAt: number;
}

export interface ChannelInternalRow {
  readonly channel: Channel;
  readonly lastUserMsgAt: number | null;
  readonly lastThreadUserMsgAt: number | null;
  readonly firstHeldAt: number | null;
  readonly pendingFlushHeld: boolean;
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function generateId(prefix: string): string {
  return `${prefix}_${NodeCrypto.randomBytes(8).toString("hex")}`;
}

export class ProjectsDb {
  private readonly db: NodeSqlite.DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
    }
    this.db = new NodeSqlite.DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as {
      readonly name: string;
    }[];
    if (!columns.some((col) => col.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        target_t3_project_id TEXT NOT NULL,
        target_workspace_root TEXT NOT NULL,
        coordinator_thread_id TEXT NOT NULL,
        instructions TEXT NOT NULL DEFAULT '',
        instructions_version INTEGER NOT NULL DEFAULT 0,
        coordinator_model_selection_json TEXT,
        default_model_json TEXT NOT NULL,
        default_runtime_mode TEXT NOT NULL,
        last_user_msg_at INTEGER,
        last_thread_user_msg_at INTEGER,
        first_held_at INTEGER,
        pending_flush_held INTEGER NOT NULL DEFAULT 0,
        held_updates_count INTEGER NOT NULL DEFAULT 0,
        consecutive_auto_wakes INTEGER NOT NULL DEFAULT 0,
        has_unread_deliverable INTEGER NOT NULL DEFAULT 0,
        paused_at TEXT,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS channel_threads (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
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
        delivered_instructions_version INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_channel_threads_channel ON channel_threads(channel_id);

      CREATE TABLE IF NOT EXISTS retired_coordinator_threads (
        t3_thread_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        retired_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_retired_coord_channel ON retired_coordinator_threads(channel_id);

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        scope TEXT NOT NULL,
        thread_id TEXT REFERENCES channel_threads(id) ON DELETE CASCADE,
        author TEXT NOT NULL,
        content TEXT NOT NULL,
        outputs_json TEXT NOT NULL DEFAULT '[]',
        thread_links_json TEXT,
        retryable INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_channel_scope ON messages(channel_id, scope, created_at);
      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);

      CREATE TABLE IF NOT EXISTS decisions (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        thread_id TEXT REFERENCES channel_threads(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        question TEXT NOT NULL,
        options_json TEXT NOT NULL DEFAULT '[]',
        questions_json TEXT NOT NULL DEFAULT '[]',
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

      CREATE INDEX IF NOT EXISTS idx_decisions_channel ON decisions(channel_id, status);
      CREATE INDEX IF NOT EXISTS idx_decisions_runtime_req ON decisions(runtime_request_id);

      CREATE TABLE IF NOT EXISTS wake_inbox (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        target_thread_id TEXT NOT NULL REFERENCES channel_threads(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        away_held INTEGER NOT NULL DEFAULT 0,
        delivered_wake_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_wake_inbox_pending ON wake_inbox(target_thread_id, delivered_wake_id, away_held, created_at);

      CREATE TABLE IF NOT EXISTS active_wakes (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL UNIQUE REFERENCES channel_threads(id) ON DELETE CASCADE,
        command_id TEXT NOT NULL UNIQUE,
        message_id TEXT,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        must_flush_held INTEGER NOT NULL DEFAULT 0,
        previous_unclosed INTEGER NOT NULL DEFAULT 0,
        closed_by_tool INTEGER NOT NULL DEFAULT 0,
        dispatched INTEGER NOT NULL DEFAULT 0,
        run_id TEXT,
        started_at TEXT,
        pending_dispatched_thread_ids_json TEXT NOT NULL DEFAULT '[]',
        posted_message_count INTEGER NOT NULL DEFAULT 0,
        last_posted_message_id TEXT,
        inferred_reported_message_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS scheduled_wakes (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL REFERENCES channel_threads(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(channel_id, kind)
      );

      CREATE INDEX IF NOT EXISTS idx_scheduled_wakes_due ON scheduled_wakes(due_at);
    `);

    // Forward-migrate pre-existing phase-1 databases cleanly.
    this.ensureColumn("channels", "last_thread_user_msg_at", "INTEGER");
    this.ensureColumn("channels", "pending_flush_held", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("channels", "instructions", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("channels", "instructions_version", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("channels", "coordinator_model_selection_json", "TEXT");
    this.ensureColumn("channels", "paused_at", "TEXT");
    this.ensureColumn(
      "channel_threads",
      "delivered_instructions_version",
      "INTEGER NOT NULL DEFAULT 0",
    );
    this.ensureColumn("messages", "thread_links_json", "TEXT");
    this.ensureColumn("decisions", "questions_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("active_wakes", "message_id", "TEXT");
    this.ensureColumn("active_wakes", "started_at", "TEXT");
    this.ensureColumn(
      "active_wakes",
      "pending_dispatched_thread_ids_json",
      "TEXT NOT NULL DEFAULT '[]'",
    );
    this.ensureColumn("active_wakes", "posted_message_count", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("active_wakes", "last_posted_message_id", "TEXT");
    this.ensureColumn("active_wakes", "inferred_reported_message_id", "TEXT");
  }

  runInTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // ── Channels ────────────────────────────────────────────────────────

  createChannel(input: {
    readonly id?: string;
    readonly title: string;
    readonly targetT3ProjectId: string;
    readonly targetWorkspaceRoot: string;
    readonly coordinatorThreadId: string;
    readonly instructions?: string;
    readonly coordinatorModelSelection?: ModelSelectionRef;
    readonly defaultModelSelection: ModelSelectionRef;
    readonly defaultRuntimeMode: RuntimeMode;
    readonly nowIso: string;
  }): Channel {
    const id = input.id ?? generateId("ch");
    const instructions = input.instructions ?? "";
    const instructionsVersion = instructions.length > 0 ? 1 : 0;
    const coordModelJson = input.coordinatorModelSelection
      ? JSON.stringify(input.coordinatorModelSelection)
      : null;
    this.db
      .prepare(
        `INSERT INTO channels (
          id, title, target_t3_project_id, target_workspace_root, coordinator_thread_id,
          instructions, instructions_version, coordinator_model_selection_json,
          default_model_json, default_runtime_mode, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title,
        input.targetT3ProjectId,
        input.targetWorkspaceRoot,
        input.coordinatorThreadId,
        instructions,
        instructionsVersion,
        coordModelJson,
        JSON.stringify(input.defaultModelSelection),
        input.defaultRuntimeMode,
        input.nowIso,
        input.nowIso,
      );
    return this.getChannel(id)!;
  }

  private mapChannelRow(row: Record<string, unknown>): ChannelInternalRow {
    const id = String(row.id);
    const needsAttention = this.computeChannelNeedsAttention(id);
    const defaultModelSelection = parseJson<ModelSelectionRef>(String(row.default_model_json), {
      instanceId: "",
      model: "",
    });
    const coordinatorModelSelection =
      row.coordinator_model_selection_json !== null &&
      row.coordinator_model_selection_json !== undefined
        ? parseJson<ModelSelectionRef>(
            String(row.coordinator_model_selection_json),
            defaultModelSelection,
          )
        : defaultModelSelection;
    const channel: Channel = {
      id,
      title: String(row.title),
      targetT3ProjectId: String(row.target_t3_project_id),
      targetWorkspaceRoot: String(row.target_workspace_root),
      coordinatorThreadId: String(row.coordinator_thread_id),
      instructions: String(row.instructions ?? ""),
      instructionsVersion: Number(row.instructions_version ?? 0),
      coordinatorModelSelection,
      defaultModelSelection,
      defaultRuntimeMode: String(row.default_runtime_mode) as RuntimeMode,
      heldUpdatesCount: Number(row.held_updates_count ?? 0),
      consecutiveAutoWakes: Number(row.consecutive_auto_wakes ?? 0),
      needsAttention,
      hasUnreadDeliverable: Number(row.has_unread_deliverable ?? 0) === 1,
      pausedAt:
        row.paused_at === null || row.paused_at === undefined ? null : String(row.paused_at),
      archivedAt: row.archived_at === null ? null : String(row.archived_at),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
    return {
      channel,
      lastUserMsgAt: row.last_user_msg_at === null ? null : Number(row.last_user_msg_at),
      lastThreadUserMsgAt:
        row.last_thread_user_msg_at === null || row.last_thread_user_msg_at === undefined
          ? null
          : Number(row.last_thread_user_msg_at),
      firstHeldAt: row.first_held_at === null ? null : Number(row.first_held_at),
      pendingFlushHeld: Number(row.pending_flush_held ?? 0) === 1,
    };
  }

  private computeChannelNeedsAttention(channelId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM channel_threads WHERE channel_id = ? AND role = 'worker' AND archived_at IS NULL AND status = 'needs_you') AS needy_threads,
          (SELECT COUNT(*) FROM decisions WHERE channel_id = ? AND status = 'open' AND blocking = 1) AS open_decisions`,
      )
      .get(channelId, channelId) as Record<string, unknown> | undefined;
    return Number(row?.needy_threads ?? 0) > 0 || Number(row?.open_decisions ?? 0) > 0;
  }

  listChannels(options?: { readonly includeArchived?: boolean }): readonly Channel[] {
    const rows = (
      options?.includeArchived
        ? this.db
            .prepare(
              `SELECT * FROM channels ORDER BY archived_at IS NOT NULL ASC, updated_at DESC, created_at DESC`,
            )
            .all()
        : this.db
            .prepare(
              `SELECT * FROM channels WHERE archived_at IS NULL ORDER BY updated_at DESC, created_at DESC`,
            )
            .all()
    ) as Record<string, unknown>[];
    return rows.map((row) => this.mapChannelRow(row).channel);
  }

  updateChannel(
    channelId: string,
    patch: {
      readonly title?: string;
      readonly instructions?: string;
      readonly coordinatorModelSelection?: ModelSelectionRef;
      readonly defaultModelSelection?: ModelSelectionRef;
      readonly defaultRuntimeMode?: RuntimeMode;
      readonly pausedAt?: string | null;
      readonly archivedAt?: string | null;
      readonly nowIso: string;
    },
  ): Channel | null {
    const existing = this.getChannel(channelId);
    if (!existing) return null;

    const nextTitle = patch.title ?? existing.title;
    const nextInstructions =
      patch.instructions !== undefined ? patch.instructions : existing.instructions;
    const instructionsChanged =
      patch.instructions !== undefined && patch.instructions !== existing.instructions;
    const nextInstructionsVersion = instructionsChanged
      ? existing.instructionsVersion + 1
      : existing.instructionsVersion;
    const nextDefaultModel = patch.defaultModelSelection ?? existing.defaultModelSelection;
    const nextCoordModel = patch.coordinatorModelSelection ?? existing.coordinatorModelSelection;
    const nextRuntimeMode = patch.defaultRuntimeMode ?? existing.defaultRuntimeMode;
    const nextPausedAt = patch.pausedAt !== undefined ? patch.pausedAt : existing.pausedAt;
    const nextArchivedAt = patch.archivedAt !== undefined ? patch.archivedAt : existing.archivedAt;

    this.db
      .prepare(
        `UPDATE channels
         SET title = ?,
             instructions = ?,
             instructions_version = ?,
             coordinator_model_selection_json = ?,
             default_model_json = ?,
             default_runtime_mode = ?,
             paused_at = ?,
             archived_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextTitle,
        nextInstructions,
        nextInstructionsVersion,
        JSON.stringify(nextCoordModel),
        JSON.stringify(nextDefaultModel),
        nextRuntimeMode,
        nextPausedAt,
        nextArchivedAt,
        patch.nowIso,
        channelId,
      );
    return this.getChannel(channelId);
  }

  getChannel(channelId: string): Channel | null {
    const row = this.db.prepare(`SELECT * FROM channels WHERE id = ?`).get(channelId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapChannelRow(row).channel : null;
  }

  getChannelInternal(channelId: string): ChannelInternalRow | null {
    const row = this.db.prepare(`SELECT * FROM channels WHERE id = ?`).get(channelId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapChannelRow(row) : null;
  }

  getLastAnyUserMsgAt(): number | null {
    const row = this.db
      .prepare(
        `SELECT
          MAX(last_user_msg_at) AS max_channel,
          MAX(last_thread_user_msg_at) AS max_thread
         FROM channels`,
      )
      .get() as Record<string, unknown> | undefined;
    const maxChannel =
      row?.max_channel === null || row?.max_channel === undefined ? null : Number(row.max_channel);
    const maxThread =
      row?.max_thread === null || row?.max_thread === undefined ? null : Number(row.max_thread);
    if (maxChannel !== null && maxThread !== null) return Math.max(maxChannel, maxThread);
    return maxChannel ?? maxThread;
  }

  updateChannelUserActivity(channelId: string, nowMs: number, nowIso: string): void {
    this.db
      .prepare(
        `UPDATE channels
         SET last_user_msg_at = ?, consecutive_auto_wakes = 0, has_unread_deliverable = 0, updated_at = ?
         WHERE id = ?`,
      )
      .run(nowMs, nowIso, channelId);
  }

  updateChannelThreadUserActivity(channelId: string, nowMs: number, nowIso: string): void {
    this.db
      .prepare(
        `UPDATE channels
         SET last_thread_user_msg_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nowMs, nowIso, channelId);
  }

  setChannelPendingFlushHeld(channelId: string, pending: boolean, nowIso: string): void {
    this.db
      .prepare(`UPDATE channels SET pending_flush_held = ?, updated_at = ? WHERE id = ?`)
      .run(pending ? 1 : 0, nowIso, channelId);
  }

  setChannelHoldingState(
    channelId: string,
    patch: {
      readonly firstHeldAt?: number | null;
      readonly heldUpdatesCount?: number;
      readonly incrementHeldUpdates?: number;
      readonly pendingFlushHeld?: boolean;
      readonly nowIso: string;
    },
  ): void {
    const current = this.getChannelInternal(channelId);
    if (!current) return;
    const nextFirstHeld = patch.firstHeldAt !== undefined ? patch.firstHeldAt : current.firstHeldAt;
    const nextHeldCount =
      patch.heldUpdatesCount !== undefined
        ? patch.heldUpdatesCount
        : current.channel.heldUpdatesCount + (patch.incrementHeldUpdates ?? 0);
    const nextPendingFlush =
      patch.pendingFlushHeld !== undefined ? patch.pendingFlushHeld : current.pendingFlushHeld;
    this.db
      .prepare(
        `UPDATE channels
         SET first_held_at = ?, held_updates_count = ?, pending_flush_held = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextFirstHeld,
        Math.max(0, nextHeldCount),
        nextPendingFlush ? 1 : 0,
        patch.nowIso,
        channelId,
      );
  }

  incrementConsecutiveAutoWakes(channelId: string, nowIso: string): number {
    this.db
      .prepare(
        `UPDATE channels SET consecutive_auto_wakes = consecutive_auto_wakes + 1, updated_at = ? WHERE id = ?`,
      )
      .run(nowIso, channelId);
    const updated = this.getChannel(channelId);
    return updated?.consecutiveAutoWakes ?? 0;
  }

  resetConsecutiveAutoWakes(channelId: string, nowIso: string): void {
    this.db
      .prepare(`UPDATE channels SET consecutive_auto_wakes = 0, updated_at = ? WHERE id = ?`)
      .run(nowIso, channelId);
  }

  setChannelUnreadDeliverable(channelId: string, unread: boolean, nowIso: string): void {
    this.db
      .prepare(`UPDATE channels SET has_unread_deliverable = ?, updated_at = ? WHERE id = ?`)
      .run(unread ? 1 : 0, nowIso, channelId);
  }

  // ── Threads ─────────────────────────────────────────────────────────

  createThread(input: {
    readonly id?: string;
    readonly channelId: string;
    readonly role: ThreadRole;
    readonly t3ThreadId: string;
    readonly title: string;
    readonly goal?: string;
    readonly status?: ThreadStatus;
    readonly summaryLine?: string;
    readonly checklist?: readonly ChecklistItem[];
    readonly workspaceMode?: WorkspaceMode;
    readonly worktreePath?: string | null;
    readonly branch?: string | null;
    readonly modelSelection: ModelSelectionRef;
    readonly sourceUserMessageIds?: readonly string[];
    readonly deliveredInstructionsVersion?: number;
    readonly nowIso: string;
  }): ManagedThread {
    const id = input.id ?? generateId("th");
    this.db
      .prepare(
        `INSERT INTO channel_threads (
          id, channel_id, role, t3_thread_id, title, goal, status, summary_line,
          checklist_json, workspace_mode, worktree_path, branch, model_json,
          source_user_message_ids_json, delivered_instructions_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.channelId,
        input.role,
        input.t3ThreadId,
        input.title,
        input.goal ?? "",
        input.status ?? "working",
        input.summaryLine ?? "",
        JSON.stringify(input.checklist ?? []),
        input.workspaceMode ?? "worktree",
        input.worktreePath ?? null,
        input.branch ?? null,
        JSON.stringify(input.modelSelection),
        JSON.stringify(input.sourceUserMessageIds ?? []),
        input.deliveredInstructionsVersion ?? 0,
        input.nowIso,
        input.nowIso,
      );
    return this.getThread(id)!;
  }

  private mapThreadRow(row: Record<string, unknown>): ManagedThread {
    const id = String(row.id);
    const sourceIds = parseJson<string[]>(String(row.source_user_message_ids_json ?? "[]"), []);
    const activeWake = this.getActiveWakeByThread(id);
    return {
      id,
      channelId: String(row.channel_id),
      role: String(row.role) as ThreadRole,
      t3ThreadId: String(row.t3_thread_id),
      title: String(row.title),
      goal: String(row.goal ?? ""),
      status: String(row.status) as ThreadStatus,
      summaryLine: String(row.summary_line ?? ""),
      checklist: parseJson<ChecklistItem[]>(String(row.checklist_json ?? "[]"), []),
      activePrRef: row.active_pr_ref === null ? null : String(row.active_pr_ref),
      workspaceMode: String(row.workspace_mode ?? "worktree") as WorkspaceMode,
      worktreePath: row.worktree_path === null ? null : String(row.worktree_path),
      branch: row.branch === null ? null : String(row.branch),
      modelSelection: parseJson<ModelSelectionRef>(String(row.model_json), {
        instanceId: "",
        model: "",
      }),
      sourceUserMessageIds: sourceIds,
      originalUserIntents: this.getOriginalUserIntents(String(row.channel_id), sourceIds),
      activeWakeId: activeWake?.id ?? null,
      lastError: row.last_error === null ? null : String(row.last_error),
      archivedAt: row.archived_at === null ? null : String(row.archived_at),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getThread(threadId: string): ManagedThread | null {
    const row = this.db.prepare(`SELECT * FROM channel_threads WHERE id = ?`).get(threadId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapThreadRow(row) : null;
  }

  getThreadByT3ThreadId(t3ThreadId: string): ManagedThread | null {
    const row = this.db
      .prepare(`SELECT * FROM channel_threads WHERE t3_thread_id = ?`)
      .get(t3ThreadId) as Record<string, unknown> | undefined;
    return row ? this.mapThreadRow(row) : null;
  }

  listThreadsForChannel(channelId: string, role?: ThreadRole): readonly ManagedThread[] {
    const rows = (
      role
        ? this.db
            .prepare(
              `SELECT * FROM channel_threads WHERE channel_id = ? AND role = ? ORDER BY created_at ASC`,
            )
            .all(channelId, role)
        : this.db
            .prepare(`SELECT * FROM channel_threads WHERE channel_id = ? ORDER BY created_at ASC`)
            .all(channelId)
    ) as Record<string, unknown>[];
    return rows.map((row) => this.mapThreadRow(row));
  }

  listAllManagedThreads(): readonly ManagedThread[] {
    const rows = this.db
      .prepare(`SELECT * FROM channel_threads ORDER BY created_at ASC`)
      .all() as Record<string, unknown>[];
    return rows.map((row) => this.mapThreadRow(row));
  }

  updateThread(
    threadId: string,
    patch: {
      readonly status?: ThreadStatus;
      readonly summaryLine?: string;
      readonly checklist?: readonly ChecklistItem[];
      readonly activePrRef?: string | null;
      readonly worktreePath?: string | null;
      readonly branch?: string | null;
      readonly modelSelection?: ModelSelectionRef;
      readonly lastError?: string | null;
      readonly archivedAt?: string | null;
      readonly appendSourceUserMessageIds?: readonly string[];
      readonly deliveredInstructionsVersion?: number;
      readonly nowIso: string;
    },
  ): ManagedThread | null {
    const existing = this.getThread(threadId);
    if (!existing) return null;

    const mergedSourceIds = patch.appendSourceUserMessageIds?.length
      ? [...new Set([...existing.sourceUserMessageIds, ...patch.appendSourceUserMessageIds])]
      : existing.sourceUserMessageIds;
    const currentDeliveredVersion = this.getThreadDeliveredInstructionsVersion(threadId);

    this.db
      .prepare(
        `UPDATE channel_threads
         SET status = ?,
             summary_line = ?,
             checklist_json = ?,
             active_pr_ref = ?,
             worktree_path = ?,
             branch = ?,
             model_json = ?,
             last_error = ?,
             archived_at = ?,
             source_user_message_ids_json = ?,
             delivered_instructions_version = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.summaryLine ?? existing.summaryLine,
        JSON.stringify(patch.checklist ?? existing.checklist),
        patch.activePrRef !== undefined ? patch.activePrRef : existing.activePrRef,
        patch.worktreePath !== undefined ? patch.worktreePath : existing.worktreePath,
        patch.branch !== undefined ? patch.branch : existing.branch,
        JSON.stringify(patch.modelSelection ?? existing.modelSelection),
        patch.lastError !== undefined ? patch.lastError : existing.lastError,
        patch.archivedAt !== undefined ? patch.archivedAt : existing.archivedAt,
        JSON.stringify(mergedSourceIds),
        patch.deliveredInstructionsVersion ?? currentDeliveredVersion,
        patch.nowIso,
        threadId,
      );
    return this.getThread(threadId);
  }

  getThreadDeliveredInstructionsVersion(threadId: string): number {
    const row = this.db
      .prepare(`SELECT delivered_instructions_version FROM channel_threads WHERE id = ?`)
      .get(threadId) as Record<string, unknown> | undefined;
    return Number(row?.delivered_instructions_version ?? 0);
  }

  setThreadDeliveredInstructionsVersion(threadId: string, version: number, nowIso: string): void {
    this.db
      .prepare(
        `UPDATE channel_threads SET delivered_instructions_version = ?, updated_at = ? WHERE id = ?`,
      )
      .run(version, nowIso, threadId);
  }

  replaceCoordinatorT3ThreadAtomic(input: {
    readonly channelId: string;
    readonly coordinatorThreadId: string;
    readonly oldT3ThreadId: string;
    readonly newT3ThreadId: string;
    readonly modelSelection: ModelSelectionRef;
    readonly instructionsVersion: number;
    readonly systemMessageContent: string;
    readonly nowIso: string;
    readonly nowMs?: number;
  }): { readonly restoredInboxCount: number; readonly coordinator: ManagedThread } {
    return this.runInTransaction(() => {
      let restoredInboxCount = 0;
      const activeWake = this.getActiveWakeByThread(input.coordinatorThreadId);
      if (activeWake) {
        restoredInboxCount = this.restoreInboxItemsUndelivered(activeWake.id);
        this.deleteActiveWakeByThread(input.coordinatorThreadId);
      }
      this.deleteScheduledWake(input.channelId);

      this.db
        .prepare(
          `INSERT OR IGNORE INTO retired_coordinator_threads (t3_thread_id, channel_id, retired_at)
           VALUES (?, ?, ?)`,
        )
        .run(input.oldT3ThreadId, input.channelId, input.nowIso);

      this.db
        .prepare(
          `UPDATE channel_threads
           SET t3_thread_id = ?,
               model_json = ?,
               status = 'working',
               last_error = NULL,
               delivered_instructions_version = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.newT3ThreadId,
          JSON.stringify(input.modelSelection),
          input.instructionsVersion,
          input.nowIso,
          input.coordinatorThreadId,
        );

      this.db
        .prepare(
          `UPDATE channels
           SET consecutive_auto_wakes = 0, updated_at = ?
           WHERE id = ?`,
        )
        .run(input.nowIso, input.channelId);

      this.addMessage({
        channelId: input.channelId,
        scope: "channel",
        author: "system",
        content: input.systemMessageContent,
        nowIso: input.nowIso,
      });

      const parsedMs = Date.parse(input.nowIso);
      const effectiveNowMs = input.nowMs ?? (Number.isFinite(parsedMs) ? parsedMs : Date.now());
      this.enqueueWakeInbox({
        channelId: input.channelId,
        targetThreadId: input.coordinatorThreadId,
        eventType: "coordinator_restarted",
        payload: { reason: "coordinator_restarted" },
        awayHeld: false,
        nowMs: effectiveNowMs,
      });

      return {
        restoredInboxCount,
        coordinator: this.getThread(input.coordinatorThreadId)!,
      };
    });
  }

  listRetiredCoordinatorT3ThreadIds(channelId: string): readonly string[] {
    const rows = this.db
      .prepare(
        `SELECT t3_thread_id FROM retired_coordinator_threads WHERE channel_id = ? ORDER BY retired_at ASC`,
      )
      .all(channelId) as { readonly t3_thread_id: string }[];
    return rows.map((row) => row.t3_thread_id);
  }

  isRetiredCoordinatorT3Thread(t3ThreadId: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS found FROM retired_coordinator_threads WHERE t3_thread_id = ?`)
      .get(t3ThreadId) as Record<string, unknown> | undefined;
    return row !== undefined;
  }

  // ── Messages ────────────────────────────────────────────────────────

  addMessage(input: {
    readonly id?: string;
    readonly channelId: string;
    readonly scope: MessageScope;
    readonly threadId?: string | null;
    readonly author: MessageAuthor;
    readonly content: string;
    readonly outputs?: readonly OutputRef[];
    readonly threadLinks?: readonly MessageThreadLink[];
    readonly retryable?: boolean;
    readonly nowIso: string;
  }): ProjectMessage {
    const id = input.id ?? generateId("msg");
    const linksJson =
      input.threadLinks && input.threadLinks.length > 0 ? JSON.stringify(input.threadLinks) : null;
    this.db
      .prepare(
        `INSERT INTO messages (
          id, channel_id, scope, thread_id, author, content, outputs_json, thread_links_json, retryable, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.channelId,
        input.scope,
        input.threadId ?? null,
        input.author,
        input.content,
        JSON.stringify(input.outputs ?? []),
        linksJson,
        input.retryable ? 1 : 0,
        input.nowIso,
      );
    this.db
      .prepare(`UPDATE channels SET updated_at = ? WHERE id = ?`)
      .run(input.nowIso, input.channelId);
    return this.getMessage(id)!;
  }

  updateMessageThreadLinks(
    messageId: string,
    threadLinks: readonly MessageThreadLink[],
  ): ProjectMessage | null {
    const linksJson = threadLinks.length > 0 ? JSON.stringify(threadLinks) : null;
    this.db
      .prepare(`UPDATE messages SET thread_links_json = ? WHERE id = ?`)
      .run(linksJson, messageId);
    return this.getMessage(messageId);
  }

  private mapMessageRow(row: Record<string, unknown>): ProjectMessage {
    const threadLinks =
      row.thread_links_json !== null && row.thread_links_json !== undefined
        ? parseJson<MessageThreadLink[]>(String(row.thread_links_json), [])
        : [];
    return {
      id: String(row.id),
      channelId: String(row.channel_id),
      scope: String(row.scope) as MessageScope,
      threadId: row.thread_id === null ? null : String(row.thread_id),
      author: String(row.author) as MessageAuthor,
      content: String(row.content),
      outputs: parseJson<OutputRef[]>(String(row.outputs_json ?? "[]"), []),
      ...(threadLinks.length > 0 ? { threadLinks } : {}),
      ...(Number(row.retryable ?? 0) === 1 ? { retryable: true } : {}),
      createdAt: String(row.created_at),
    };
  }

  getMessage(messageId: string): ProjectMessage | null {
    const row = this.db.prepare(`SELECT * FROM messages WHERE id = ?`).get(messageId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapMessageRow(row) : null;
  }

  listChannelMessages(channelId: string, limit = 200): readonly ProjectMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
          SELECT *, rowid AS _rid FROM messages WHERE channel_id = ? AND scope = 'channel'
          ORDER BY rowid DESC LIMIT ?
        ) ORDER BY _rid ASC`,
      )
      .all(channelId, limit) as Record<string, unknown>[];
    return rows.map((row) => this.mapMessageRow(row));
  }

  listChannelMessagesAround(
    channelId: string,
    aroundMessageId: string,
    limit = 30,
  ): readonly ProjectMessage[] {
    const anchor = this.db
      .prepare(`SELECT rowid FROM messages WHERE id = ? AND channel_id = ? AND scope = 'channel'`)
      .get(aroundMessageId, channelId) as Record<string, unknown> | undefined;
    if (!anchor) return this.listChannelMessages(channelId, limit);
    const half = Math.max(1, Math.floor(limit / 2));
    const anchorRowId = Number(anchor.rowid);
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE channel_id = ? AND scope = 'channel' AND rowid BETWEEN ? AND ?
         ORDER BY rowid ASC LIMIT ?`,
      )
      .all(channelId, Math.max(1, anchorRowId - half), anchorRowId + half, limit) as Record<
      string,
      unknown
    >[];
    return rows.map((row) => this.mapMessageRow(row));
  }

  listThreadMessages(threadId: string, limit = 200): readonly ProjectMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
          SELECT *, rowid AS _rid FROM messages WHERE thread_id = ? AND scope = 'thread'
          ORDER BY rowid DESC LIMIT ?
        ) ORDER BY _rid ASC`,
      )
      .all(threadId, limit) as Record<string, unknown>[];
    return rows.map((row) => this.mapMessageRow(row));
  }

  getOriginalUserIntents(
    channelId: string,
    messageIds: readonly string[],
  ): readonly OriginalUserIntent[] {
    if (messageIds.length === 0) return [];
    const results: OriginalUserIntent[] = [];
    const stmt = this.db.prepare(
      `SELECT id, content, created_at FROM messages
       WHERE id = ? AND channel_id = ? AND author = 'user'`,
    );
    for (const id of messageIds) {
      const row = stmt.get(id, channelId) as Record<string, unknown> | undefined;
      if (!row) continue;
      results.push({
        messageId: String(row.id),
        content: String(row.content),
        createdAt: String(row.created_at),
      });
    }
    return results;
  }

  // ── Decisions ───────────────────────────────────────────────────────

  createDecision(input: {
    readonly id?: string;
    readonly channelId: string;
    readonly threadId?: string | null;
    readonly kind: DecisionKind;
    readonly title: string;
    readonly question: string;
    readonly options: readonly DecisionOption[];
    readonly questions?: readonly DecisionQuestion[];
    readonly allowFreeform?: boolean;
    readonly blocking: boolean;
    readonly runtimeRequestId?: string | null;
    readonly runtimeRequestKind?: string | null;
    readonly userOnly?: boolean;
    readonly nowIso: string;
  }): DecisionCard {
    const id = input.id ?? generateId("dec");
    this.db
      .prepare(
        `INSERT INTO decisions (
          id, channel_id, thread_id, kind, status, title, question, options_json, questions_json,
          allow_freeform, blocking, runtime_request_id, runtime_request_kind, user_only, created_at
        ) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.channelId,
        input.threadId ?? null,
        input.kind,
        input.title,
        input.question,
        JSON.stringify(input.options),
        JSON.stringify(input.questions ?? []),
        input.allowFreeform === false ? 0 : 1,
        input.blocking ? 1 : 0,
        input.runtimeRequestId ?? null,
        input.runtimeRequestKind ?? null,
        input.userOnly ? 1 : 0,
        input.nowIso,
      );
    return this.getDecision(id)!;
  }

  private mapDecisionRow(row: Record<string, unknown>): DecisionCard {
    const questions = parseJson<DecisionQuestion[]>(String(row.questions_json ?? "[]"), []);
    return {
      id: String(row.id),
      channelId: String(row.channel_id),
      threadId: row.thread_id === null ? null : String(row.thread_id),
      kind: String(row.kind) as DecisionKind,
      status: String(row.status) as DecisionStatus,
      title: String(row.title),
      question: String(row.question),
      options: parseJson<DecisionOption[]>(String(row.options_json ?? "[]"), []),
      ...(questions.length > 0 ? { questions } : {}),
      allowFreeform: Number(row.allow_freeform ?? 1) === 1,
      blocking: Number(row.blocking ?? 1) === 1,
      runtimeRequestId: row.runtime_request_id === null ? null : String(row.runtime_request_id),
      runtimeRequestKind:
        row.runtime_request_kind === null ? null : String(row.runtime_request_kind),
      userOnly: Number(row.user_only ?? 0) === 1,
      selectedOptionId: row.selected_option_id === null ? null : String(row.selected_option_id),
      answerText: row.answer_text === null ? null : String(row.answer_text),
      answeredAt: row.answered_at === null ? null : String(row.answered_at),
      createdAt: String(row.created_at),
    };
  }

  getDecision(decisionId: string): DecisionCard | null {
    const row = this.db.prepare(`SELECT * FROM decisions WHERE id = ?`).get(decisionId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapDecisionRow(row) : null;
  }

  getOpenDecisionByRuntimeRequestId(runtimeRequestId: string): DecisionCard | null {
    const row = this.db
      .prepare(`SELECT * FROM decisions WHERE runtime_request_id = ? AND status = 'open'`)
      .get(runtimeRequestId) as Record<string, unknown> | undefined;
    return row ? this.mapDecisionRow(row) : null;
  }

  listOpenRuntimeRequestDecisionsForThread(threadId: string): readonly DecisionCard[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM decisions
         WHERE thread_id = ? AND kind = 'runtime_request' AND status = 'open'
         ORDER BY created_at ASC`,
      )
      .all(threadId) as Record<string, unknown>[];
    return rows.map((row) => this.mapDecisionRow(row));
  }

  listDecisionsForChannel(channelId: string): readonly DecisionCard[] {
    const rows = this.db
      .prepare(`SELECT * FROM decisions WHERE channel_id = ? ORDER BY created_at ASC`)
      .all(channelId) as Record<string, unknown>[];
    return rows.map((row) => this.mapDecisionRow(row));
  }

  listOpenBlockingDecisionsForThread(threadId: string): readonly DecisionCard[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM decisions WHERE thread_id = ? AND status = 'open' AND blocking = 1 ORDER BY created_at ASC`,
      )
      .all(threadId) as Record<string, unknown>[];
    return rows.map((row) => this.mapDecisionRow(row));
  }

  resolveDecision(
    decisionId: string,
    patch: {
      readonly status: Exclude<DecisionStatus, "open">;
      readonly selectedOptionId?: string | null;
      readonly answerText?: string | null;
      readonly nowIso: string;
    },
  ): DecisionCard | null {
    this.db
      .prepare(
        `UPDATE decisions
         SET status = ?, selected_option_id = ?, answer_text = ?, answered_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status,
        patch.selectedOptionId ?? null,
        patch.answerText ?? null,
        patch.nowIso,
        decisionId,
      );
    return this.getDecision(decisionId);
  }

  resolveDecisionIfOpen(
    decisionId: string,
    patch: {
      readonly status: Exclude<DecisionStatus, "open">;
      readonly selectedOptionId?: string | null;
      readonly answerText?: string | null;
      readonly nowIso: string;
    },
  ): { readonly updated: boolean; readonly decision: DecisionCard | null } {
    const result = this.db
      .prepare(
        `UPDATE decisions
         SET status = ?, selected_option_id = ?, answer_text = ?, answered_at = ?
         WHERE id = ? AND status = 'open'`,
      )
      .run(
        patch.status,
        patch.selectedOptionId ?? null,
        patch.answerText ?? null,
        patch.nowIso,
        decisionId,
      );
    return {
      updated: Number(result.changes) === 1,
      decision: this.getDecision(decisionId),
    };
  }

  expireOpenDecisionsForThread(threadId: string, nowIso: string): number {
    const result = this.db
      .prepare(
        `UPDATE decisions SET status = 'expired', answered_at = ? WHERE thread_id = ? AND status = 'open'`,
      )
      .run(nowIso, threadId);
    return Number(result.changes);
  }

  // ── Wake Inbox, Active Wakes & Scheduled Wakes ──────────────────────

  enqueueWakeInbox(input: {
    readonly id?: string;
    readonly channelId: string;
    readonly targetThreadId: string;
    readonly eventType: string;
    readonly payload: Record<string, unknown>;
    readonly awayHeld?: boolean;
    readonly nowMs: number;
  }): WakeInboxRow {
    const id = input.id ?? generateId("ev");
    this.db
      .prepare(
        `INSERT INTO wake_inbox (
          id, channel_id, target_thread_id, event_type, payload_json, away_held, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.channelId,
        input.targetThreadId,
        input.eventType,
        JSON.stringify(input.payload),
        input.awayHeld ? 1 : 0,
        input.nowMs,
      );
    return {
      id,
      channelId: input.channelId,
      targetThreadId: input.targetThreadId,
      eventType: input.eventType,
      payload: input.payload,
      awayHeld: Boolean(input.awayHeld),
      deliveredWakeId: null,
      createdAt: input.nowMs,
    };
  }

  listPendingInbox(targetThreadId: string, includeAwayHeld = false): readonly WakeInboxRow[] {
    const rows = (
      includeAwayHeld
        ? this.db
            .prepare(
              `SELECT * FROM wake_inbox
               WHERE target_thread_id = ? AND delivered_wake_id IS NULL
               ORDER BY created_at ASC, rowid ASC`,
            )
            .all(targetThreadId)
        : this.db
            .prepare(
              `SELECT * FROM wake_inbox
               WHERE target_thread_id = ? AND delivered_wake_id IS NULL AND away_held = 0
               ORDER BY created_at ASC, rowid ASC`,
            )
            .all(targetThreadId)
    ) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      channelId: String(row.channel_id),
      targetThreadId: String(row.target_thread_id),
      eventType: String(row.event_type),
      payload: parseJson<Record<string, unknown>>(String(row.payload_json), {}),
      awayHeld: Number(row.away_held ?? 0) === 1,
      deliveredWakeId: row.delivered_wake_id === null ? null : String(row.delivered_wake_id),
      createdAt: Number(row.created_at),
    }));
  }

  countAwayHeldInbox(channelId: string, targetThreadId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM wake_inbox
         WHERE channel_id = ? AND target_thread_id = ? AND delivered_wake_id IS NULL AND away_held = 1`,
      )
      .get(channelId, targetThreadId) as Record<string, unknown> | undefined;
    return Number(row?.cnt ?? 0);
  }

  releaseAwayHeldInbox(channelId: string, targetThreadId: string): number {
    const result = this.db
      .prepare(
        `UPDATE wake_inbox SET away_held = 0
         WHERE channel_id = ? AND target_thread_id = ? AND delivered_wake_id IS NULL AND away_held = 1`,
      )
      .run(channelId, targetThreadId);
    return Number(result.changes);
  }

  convertPendingNonUserInboxToAwayHeld(channelId: string, targetThreadId: string): number {
    const result = this.db
      .prepare(
        `UPDATE wake_inbox SET away_held = 1
         WHERE channel_id = ? AND target_thread_id = ? AND delivered_wake_id IS NULL AND away_held = 0
           AND event_type NOT IN ('user_message', 'presence_return', 'flush_held')`,
      )
      .run(channelId, targetThreadId);
    return Number(result.changes);
  }

  markInboxDelivered(inboxIds: readonly string[], wakeId: string): void {
    const stmt = this.db.prepare(`UPDATE wake_inbox SET delivered_wake_id = ? WHERE id = ?`);
    for (const id of inboxIds) {
      stmt.run(wakeId, id);
    }
  }

  restoreInboxItemsUndelivered(wakeId: string): number {
    const result = this.db
      .prepare(`UPDATE wake_inbox SET delivered_wake_id = NULL WHERE delivered_wake_id = ?`)
      .run(wakeId);
    return Number(result.changes);
  }

  private mapActiveWakeRow(row: Record<string, unknown>): ActiveWakeRow {
    const createdAt = Number(row.created_at);
    const startedAt =
      typeof row.started_at === "string" && row.started_at.length > 0
        ? row.started_at
        : new Date(createdAt).toISOString();
    return {
      id: String(row.id),
      channelId: String(row.channel_id),
      threadId: String(row.thread_id),
      commandId: String(row.command_id),
      messageId:
        row.message_id === null || row.message_id === undefined ? null : String(row.message_id),
      kind: String(row.kind) as WakeKind,
      payloadJson: String(row.payload_json),
      mustFlushHeld: Number(row.must_flush_held ?? 0) === 1,
      previousUnclosed: Number(row.previous_unclosed ?? 0) === 1,
      closedByTool: Number(row.closed_by_tool ?? 0) === 1,
      dispatched: Number(row.dispatched ?? 0) === 1,
      runId: row.run_id === null ? null : String(row.run_id),
      startedAt,
      pendingDispatchedThreadIds: parseJson<string[]>(
        String(row.pending_dispatched_thread_ids_json ?? "[]"),
        [],
      ),
      postedMessageCount: Number(row.posted_message_count ?? 0),
      lastPostedMessageId:
        row.last_posted_message_id === null || row.last_posted_message_id === undefined
          ? null
          : String(row.last_posted_message_id),
      inferredReportedMessageId:
        row.inferred_reported_message_id === null || row.inferred_reported_message_id === undefined
          ? null
          : String(row.inferred_reported_message_id),
      createdAt,
    };
  }

  createActiveWake(input: {
    readonly id?: string;
    readonly channelId: string;
    readonly threadId: string;
    readonly messageId?: string | null;
    readonly kind: WakeKind;
    readonly payloadJson: string;
    readonly mustFlushHeld?: boolean;
    readonly previousUnclosed?: boolean;
    readonly nowMs: number;
  }): ActiveWakeRow {
    const id = input.id ?? generateId("wk");
    const commandId = `wake:${id}`;
    const startedAt = new Date(input.nowMs).toISOString();
    this.db
      .prepare(
        `INSERT INTO active_wakes (
          id, channel_id, thread_id, command_id, message_id, kind, payload_json,
          must_flush_held, previous_unclosed, closed_by_tool, dispatched, started_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
      )
      .run(
        id,
        input.channelId,
        input.threadId,
        commandId,
        input.messageId ?? null,
        input.kind,
        input.payloadJson,
        input.mustFlushHeld ? 1 : 0,
        input.previousUnclosed ? 1 : 0,
        startedAt,
        input.nowMs,
      );
    return this.getActiveWakeByThread(input.threadId)!;
  }

  appendActiveWakeDispatchedThread(threadId: string, workerThreadId: string): void {
    const active = this.getActiveWakeByThread(threadId);
    if (!active) return;
    if (active.pendingDispatchedThreadIds.includes(workerThreadId)) return;
    const next = [...active.pendingDispatchedThreadIds, workerThreadId];
    this.db
      .prepare(`UPDATE active_wakes SET pending_dispatched_thread_ids_json = ? WHERE thread_id = ?`)
      .run(JSON.stringify(next), threadId);
  }

  recordActiveWakePostedMessage(
    threadId: string,
    messageId: string,
    options?: {
      readonly clearPendingDispatched?: boolean;
      readonly setInferredReportedMessageId?: string | null;
    },
  ): void {
    const active = this.getActiveWakeByThread(threadId);
    if (!active) return;
    const nextPending = options?.clearPendingDispatched ? [] : active.pendingDispatchedThreadIds;
    const nextInferred =
      options?.setInferredReportedMessageId !== undefined
        ? options.setInferredReportedMessageId
        : active.inferredReportedMessageId;
    this.db
      .prepare(
        `UPDATE active_wakes
         SET pending_dispatched_thread_ids_json = ?,
             posted_message_count = posted_message_count + 1,
             last_posted_message_id = ?,
             inferred_reported_message_id = ?
         WHERE thread_id = ?`,
      )
      .run(JSON.stringify(nextPending), messageId, nextInferred, threadId);
  }

  flushActiveWakePendingDispatchedToLastMessage(threadId: string): ProjectMessage | null {
    const active = this.getActiveWakeByThread(threadId);
    if (
      !active ||
      active.pendingDispatchedThreadIds.length === 0 ||
      active.lastPostedMessageId === null
    ) {
      return null;
    }
    const lastMessage = this.getMessage(active.lastPostedMessageId);
    if (!lastMessage) {
      this.db
        .prepare(
          `UPDATE active_wakes SET pending_dispatched_thread_ids_json = '[]' WHERE thread_id = ?`,
        )
        .run(threadId);
      return null;
    }
    const existing = lastMessage.threadLinks ?? [];
    const seen = new Set(existing.map((link) => `${link.kind}:${link.threadId}`));
    const merged: MessageThreadLink[] = [...existing];
    for (const workerId of active.pendingDispatchedThreadIds) {
      const key = `dispatched:${workerId}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push({ threadId: workerId, kind: "dispatched" });
      }
    }
    this.db
      .prepare(
        `UPDATE active_wakes SET pending_dispatched_thread_ids_json = '[]' WHERE thread_id = ?`,
      )
      .run(threadId);
    return this.updateMessageThreadLinks(lastMessage.id, merged);
  }

  getActiveWakeByThread(threadId: string): ActiveWakeRow | null {
    const row = this.db.prepare(`SELECT * FROM active_wakes WHERE thread_id = ?`).get(threadId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapActiveWakeRow(row) : null;
  }

  listAllActiveWakes(): readonly ActiveWakeRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM active_wakes ORDER BY created_at ASC`)
      .all() as Record<string, unknown>[];
    return rows.map((row) => this.mapActiveWakeRow(row));
  }

  markActiveWakeDispatched(wakeId: string, runId?: string | null): void {
    this.db
      .prepare(`UPDATE active_wakes SET dispatched = 1, run_id = COALESCE(?, run_id) WHERE id = ?`)
      .run(runId ?? null, wakeId);
  }

  markActiveWakeClosedByTool(threadId: string): ActiveWakeRow | null {
    this.db.prepare(`UPDATE active_wakes SET closed_by_tool = 1 WHERE thread_id = ?`).run(threadId);
    return this.getActiveWakeByThread(threadId);
  }

  deleteActiveWakeByThread(threadId: string): void {
    this.db.prepare(`DELETE FROM active_wakes WHERE thread_id = ?`).run(threadId);
  }

  upsertScheduledWake(input: {
    readonly channelId: string;
    readonly threadId: string;
    readonly kind: ScheduledWakeKind;
    readonly dueAt: number;
    readonly nowMs: number;
  }): ScheduledWakeRow {
    const id = generateId("sw");
    this.db
      .prepare(
        `INSERT INTO scheduled_wakes (id, channel_id, thread_id, kind, due_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel_id, kind) DO UPDATE SET due_at = excluded.due_at, thread_id = excluded.thread_id`,
      )
      .run(id, input.channelId, input.threadId, input.kind, input.dueAt, input.nowMs);
    return this.getScheduledWake(input.channelId, input.kind)!;
  }

  getScheduledWake(channelId: string, kind: ScheduledWakeKind): ScheduledWakeRow | null {
    const row = this.db
      .prepare(`SELECT * FROM scheduled_wakes WHERE channel_id = ? AND kind = ?`)
      .get(channelId, kind) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      channelId: String(row.channel_id),
      threadId: String(row.thread_id),
      kind: String(row.kind) as ScheduledWakeKind,
      dueAt: Number(row.due_at),
      createdAt: Number(row.created_at),
    };
  }

  listDueScheduledWakes(nowMs: number): readonly ScheduledWakeRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM scheduled_wakes WHERE due_at <= ? ORDER BY due_at ASC`)
      .all(nowMs) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      channelId: String(row.channel_id),
      threadId: String(row.thread_id),
      kind: String(row.kind) as ScheduledWakeKind,
      dueAt: Number(row.due_at),
      createdAt: Number(row.created_at),
    }));
  }

  deleteScheduledWake(channelId: string, kind?: ScheduledWakeKind): void {
    if (kind) {
      this.db
        .prepare(`DELETE FROM scheduled_wakes WHERE channel_id = ? AND kind = ?`)
        .run(channelId, kind);
    } else {
      this.db.prepare(`DELETE FROM scheduled_wakes WHERE channel_id = ?`).run(channelId);
    }
  }
}
