/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-date -- standalone node:test suite for Projects v3 contracts, P0 invariants, governance, file preview, and usage */
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  HEARTHBOT_TOOLS,
  isProjectsBridgeMessage,
  MAX_CHANNEL_INSTRUCTIONS_LENGTH,
  validateCreateChannelRequest,
  validatePostMessageInput,
  validateRespondDecisionRequest,
  validateUpdateChannelRequest,
  type ChannelStateSnapshot,
  type ChannelUsageResponse,
  type OutputFileContentResponse,
} from "@t3-projects/contracts";

import { resolveSidecarConfig } from "../src/config.ts";
import { ProjectsDb } from "../src/db.ts";
import { MAX_PREVIEW_BYTES } from "../src/filePreview.ts";
import { HttpError } from "../src/httpError.ts";
import { startSidecar } from "../src/index.ts";
import {
  T3RpcError,
  type T3BackendClient,
  type T3ProviderTurnSummary,
  type T3ServerConfigResult,
  type T3ThreadProjectionResult,
} from "../src/t3Client.ts";
import { computeChannelUsage } from "../src/usage.ts";

interface RecordedT3Client {
  readonly client: T3BackendClient;
  readonly commands: Record<string, unknown>[];
  readonly projectionCalls: { readonly threadId: string; readonly fields?: readonly string[] }[];
  readonly subscribedThreadIds: Set<string>;
  readonly setProjects: (
    projects: readonly {
      readonly id: string;
      readonly title: string;
      readonly workspaceRoot: string;
    }[],
  ) => void;
  readonly setProjectionTurns: (
    t3ThreadId: string,
    turns: readonly T3ProviderTurnSummary[] | "error",
  ) => void;
  readonly setServerConfig: (config: T3ServerConfigResult) => void;
  readonly setDispatchInterceptor: (
    interceptor: ((command: Record<string, unknown>) => Promise<void> | void) | null,
  ) => void;
  readonly emitThreadEvent: (t3ThreadId: string, event: Record<string, unknown>) => void;
}

function createFakeT3Client(): RecordedT3Client {
  const commands: Record<string, unknown>[] = [];
  const projectionCalls: { readonly threadId: string; readonly fields?: readonly string[] }[] = [];
  const subscribedThreadIds = new Set<string>();
  const threadHandlers = new Map<string, (item: Record<string, unknown>) => void>();
  let shellHandler: ((item: Record<string, unknown>) => void) | null = null;
  let dispatchInterceptor: ((command: Record<string, unknown>) => Promise<void> | void) | null =
    null;
  let serverConfigOverride: T3ServerConfigResult | null = null;
  let projects: readonly {
    readonly id: string;
    readonly title: string;
    readonly workspaceRoot: string;
  }[] = [];
  const turnsByThread = new Map<string, readonly T3ProviderTurnSummary[] | "error">();

  const client: T3BackendClient = {
    isConnected: () => true,
    getOrigin: () => "http://127.0.0.1:3773",
    getLastError: () => null,
    onConnectionChange: () => () => {},
    connect: async () => {},
    close: () => {},
    getConfig: async () =>
      serverConfigOverride ?? {
        providers: [
          {
            instanceId: "claude",
            driver: "claude",
            displayName: "Claude",
            availability: "available",
            models: [
              { slug: "claude-sonnet", name: "Claude Sonnet" },
              { slug: "claude-opus", name: "Claude Opus" },
            ],
            supportedRuntimeModes: ["approval-required", "full-access"],
          },
        ],
        settings: {},
      },
    setProjectMcpServer: async () => ({}),
    createProject: async (input) => ({
      id: input.projectId,
      title: input.title,
      workspaceRoot: input.workspaceRoot,
    }),
    dispatchCommand: async (command) => {
      if (dispatchInterceptor) {
        await dispatchInterceptor(command);
      }
      commands.push(command);
      return { ok: true };
    },
    launchThread: async (input) => {
      commands.push({ type: "launchThread", ...input });
      return { ok: true };
    },
    getThreadProjection: async (threadId, options): Promise<T3ThreadProjectionResult> => {
      projectionCalls.push({ threadId, ...(options?.fields ? { fields: options.fields } : {}) });
      const configured = turnsByThread.get(threadId);
      if (configured === "error") {
        throw new Error(`Thread ${threadId} unavailable`);
      }
      return {
        thread: { id: threadId, projectId: "proj_repo", title: "Thread" },
        runs: [],
        providerTurns: configured ?? [],
        runtimeRequests: [],
        turnItems: [],
      };
    },
    subscribeShell: (onItem) => {
      shellHandler = onItem;
      onItem({
        kind: "snapshot",
        snapshot: { projects, threads: [] },
      });
      return {
        close: () => {
          shellHandler = null;
        },
      };
    },
    subscribeThread: (threadId, onItem) => {
      subscribedThreadIds.add(threadId);
      threadHandlers.set(threadId, onItem);
      return {
        close: () => {
          subscribedThreadIds.delete(threadId);
          threadHandlers.delete(threadId);
        },
      };
    },
  };

  return {
    client,
    commands,
    projectionCalls,
    subscribedThreadIds,
    setProjects: (next) => {
      projects = next;
      shellHandler?.({
        kind: "snapshot",
        snapshot: { projects: next, threads: [] },
      });
    },
    setProjectionTurns: (t3ThreadId, turns) => {
      turnsByThread.set(t3ThreadId, turns);
    },
    setServerConfig: (next) => {
      serverConfigOverride = next;
    },
    setDispatchInterceptor: (interceptor) => {
      dispatchInterceptor = interceptor;
    },
    emitThreadEvent: (t3ThreadId, event) => {
      const handler = threadHandlers.get(t3ThreadId);
      if (!handler) return;
      handler({ kind: "event", sequence: 1, event });
    },
  };
}

function parseEnvelopeFromCommand(cmd: Record<string, unknown>): Record<string, unknown> {
  const text =
    typeof cmd.text === "string"
      ? cmd.text
      : typeof (cmd.initialMessage as { readonly text?: unknown } | undefined)?.text === "string"
        ? String((cmd.initialMessage as { readonly text: string }).text)
        : "";
  NodeAssert.ok(text.startsWith("[WAKE]\n"), `Expected [WAKE] envelope, got: ${text}`);
  return JSON.parse(text.slice("[WAKE]\n".length, -"\n[/WAKE]".length)) as Record<string, unknown>;
}

NodeTest.describe(
  "Projects v3 contracts, P0 invariants, governance, file preview, and usage",
  () => {
    NodeTest.it(
      "validates v3 contracts, 8-tool limit, bridge themeVars, and dismiss exclusivity",
      () => {
        // Strictly 8 tools, never edit_message.
        NodeAssert.equal(HEARTHBOT_TOOLS.length, 8);
        NodeAssert.equal(
          HEARTHBOT_TOOLS.some((t) => (t.name as string) === "edit_message"),
          false,
        );

        // post_message validates about_thread_ids.
        const goodPost = validatePostMessageInput({
          content: "Summary",
          about_thread_ids: ["th_1", "th_2"],
        });
        NodeAssert.equal(goodPost.ok, true);
        if (goodPost.ok) {
          NodeAssert.deepEqual(goodPost.value.about_thread_ids, ["th_1", "th_2"]);
        }
        const badPost = validatePostMessageInput({ content: "Summary", about_thread_ids: [""] });
        NodeAssert.equal(badPost.ok, false);

        // CreateChannel ignores targetWorkspaceRoot and checks instructions max length.
        const createdReq = validateCreateChannelRequest({
          title: "Payments",
          targetT3ProjectId: "proj_1",
          targetWorkspaceRoot: "/etc/passwd",
          instructions: "Use pnpm.",
          coordinatorModelSelection: { instanceId: "claude", model: "claude-opus" },
          defaultModelSelection: { instanceId: "claude", model: "claude-sonnet" },
          defaultRuntimeMode: "full-access",
        });
        NodeAssert.equal(createdReq.ok, true);
        if (createdReq.ok) {
          NodeAssert.equal("targetWorkspaceRoot" in createdReq.value, false);
          NodeAssert.equal(createdReq.value.instructions, "Use pnpm.");
          NodeAssert.equal(createdReq.value.coordinatorModelSelection?.model, "claude-opus");
        }
        const tooLongInstructions = validateCreateChannelRequest({
          title: "Payments",
          targetT3ProjectId: "proj_1",
          instructions: "a".repeat(MAX_CHANNEL_INSTRUCTIONS_LENGTH + 1),
          defaultModelSelection: { instanceId: "claude", model: "claude-sonnet" },
          defaultRuntimeMode: "full-access",
        });
        NodeAssert.equal(tooLongInstructions.ok, false);

        // UpdateChannel rejects empty body and oversized instructions.
        NodeAssert.equal(validateUpdateChannelRequest({}).ok, false);
        NodeAssert.equal(validateUpdateChannelRequest({ title: "   " }).ok, false);
        NodeAssert.equal(
          validateUpdateChannelRequest({
            instructions: "x".repeat(MAX_CHANNEL_INSTRUCTIONS_LENGTH + 1),
          }).ok,
          false,
        );
        NodeAssert.equal(validateUpdateChannelRequest({ instructions: "New rules" }).ok, true);

        // RespondDecision enforces dismiss mutual exclusivity.
        NodeAssert.equal(validateRespondDecisionRequest({ dismiss: true }).ok, true);
        NodeAssert.equal(validateRespondDecisionRequest({ dismiss: false }).ok, false);
        NodeAssert.equal(
          validateRespondDecisionRequest({ dismiss: true, optionId: "opt_1" }).ok,
          false,
        );
        NodeAssert.equal(validateRespondDecisionRequest({ dismiss: true, text: "hi" }).ok, false);
        NodeAssert.equal(
          validateRespondDecisionRequest({ dismiss: true, decision: "accept" }).ok,
          false,
        );
        NodeAssert.equal(
          validateRespondDecisionRequest({ dismiss: true, answers: { q1: "a" } }).ok,
          false,
        );

        // Bridge theme message backward compatible & strictly validated.
        NodeAssert.equal(
          isProjectsBridgeMessage({ type: "t3-projects:theme", theme: "dark" }),
          true,
        );
        NodeAssert.equal(
          isProjectsBridgeMessage({
            type: "t3-projects:theme",
            theme: "dark",
            themeId: "ocean",
            themeVars: {
              "--app-theme-canvas": "oklch(0.24 0.02 250)",
              "--app-theme-accent": "#346bf1",
            },
          }),
          true,
        );
        NodeAssert.equal(
          isProjectsBridgeMessage({
            type: "t3-projects:theme",
            theme: "dark",
            themeVars: { "--evil-var": "#000" },
          }),
          false,
        );
        NodeAssert.equal(
          isProjectsBridgeMessage({
            type: "t3-projects:theme",
            theme: "dark",
            themeVars: { "--app-theme-canvas": "#000; background: url(evil)" },
          }),
          false,
        );
      },
    );

    NodeTest.it(
      "enforces P0-4 server workspace root, P0-1 & P0-2 restart + model switch, instructions delivery, and thread reopen",
      async () => {
        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-projects-v3-gov-"));
        const repoDir = NodePath.join(tmpDir, "target-repo");
        const dataDir = NodePath.join(tmpDir, "sidecar-data");
        NodeFS.mkdirSync(repoDir, { recursive: true });

        const fakeT3 = createFakeT3Client();
        fakeT3.setProjects([{ id: "proj_repo", title: "Repo", workspaceRoot: repoDir }]);

        let clock = 1_798_452_000_000;
        const config = resolveSidecarConfig(["--port=0", `--data-dir=${dataDir}`], {
          T3_PROJECTS_DATA_DIR: dataDir,
          T3_SERVER_ORIGIN: "http://127.0.0.1:3773",
          T3_SERVER_TOKEN: "tok",
        });
        const sidecar = await startSidecar({
          config,
          t3Client: fakeT3.client,
          nowMs: () => clock,
          schedulerIntervalMs: 0,
        });

        const baseUrl = `http://127.0.0.1:${sidecar.port}`;
        const uiHeaders = {
          "content-type": "application/json",
          "x-t3-projects-ui": "1",
        };

        try {
          await sidecar.runtime.onT3Connected();

          // P0-4: Unknown project rejected even when client sends targetWorkspaceRoot.
          const badProjRes = await fetch(`${baseUrl}/api/channels`, {
            method: "POST",
            headers: uiHeaders,
            body: JSON.stringify({
              title: "Evil",
              targetT3ProjectId: "proj_missing",
              targetWorkspaceRoot: "/etc",
              defaultModelSelection: { instanceId: "claude", model: "claude-sonnet" },
              defaultRuntimeMode: "full-access",
            }),
          });
          NodeAssert.equal(badProjRes.status, 404);

          // P0-4: Valid project ignores client-supplied targetWorkspaceRoot and uses projectsById.
          const createRes = await fetch(`${baseUrl}/api/channels`, {
            method: "POST",
            headers: uiHeaders,
            body: JSON.stringify({
              title: "Core",
              targetT3ProjectId: "proj_repo",
              targetWorkspaceRoot: "/tmp/spoofed",
              instructions: "Initial instruction v1",
              defaultModelSelection: { instanceId: "claude", model: "claude-sonnet" },
              defaultRuntimeMode: "full-access",
            }),
          });
          NodeAssert.equal(createRes.status, 201);
          const created = (await createRes.json()) as {
            readonly channel: ChannelStateSnapshot["channel"];
            readonly state: ChannelStateSnapshot;
          };
          NodeAssert.equal(created.channel.targetWorkspaceRoot, repoDir);
          NodeAssert.equal(created.channel.instructions, "Initial instruction v1");
          NodeAssert.equal(created.channel.instructionsVersion, 1);
          NodeAssert.equal(created.state.activeWakeStartedAt, null);

          // Coordinator workspace has instructions; target repo is NEVER touched.
          const coordAgentsPath = NodePath.join(
            config.coordinatorsRootDir,
            created.channel.id,
            "AGENTS.md",
          );
          NodeAssert.match(NodeFS.readFileSync(coordAgentsPath, "utf8"), /Initial instruction v1/);
          NodeAssert.equal(NodeFS.existsSync(NodePath.join(repoDir, "AGENTS.md")), false);
          NodeAssert.equal(NodeFS.existsSync(NodePath.join(repoDir, "CLAUDE.md")), false);

          // PATCH changing coordinatorModelSelection calls thread.model-selection.set WITHOUT restarting!
          const origCoordT3Id = created.state.coordinator.t3ThreadId;
          const patchModelRes = await fetch(`${baseUrl}/api/channels/${created.channel.id}`, {
            method: "PATCH",
            headers: uiHeaders,
            body: JSON.stringify({
              coordinatorModelSelection: { instanceId: "claude", model: "claude-opus" },
              instructions: "Updated instruction v2",
            }),
          });
          NodeAssert.equal(patchModelRes.status, 200);
          const patched = (await patchModelRes.json()) as {
            readonly channel: ChannelStateSnapshot["channel"];
            readonly state: ChannelStateSnapshot;
          };
          NodeAssert.equal(patched.channel.coordinatorModelSelection.model, "claude-opus");
          NodeAssert.equal(patched.channel.instructionsVersion, 2);
          NodeAssert.equal(patched.state.coordinator.t3ThreadId, origCoordT3Id);
          NodeAssert.equal(
            fakeT3.commands.some(
              (c) =>
                c.type === "thread.model-selection.set" &&
                c.threadId === origCoordT3Id &&
                (c.modelSelection as { readonly model?: string })?.model === "claude-opus",
            ),
            true,
          );
          NodeAssert.match(NodeFS.readFileSync(coordAgentsPath, "utf8"), /Updated instruction v2/);
          NodeAssert.equal(NodeFS.existsSync(NodePath.join(repoDir, "AGENTS.md")), false);

          // Create 35 channel messages + 1 open decision + 1 answered decision to test P0-1 (last 30 + open decisions).
          for (let i = 1; i <= 35; i += 1) {
            clock += 1_000;
            sidecar.db.addMessage({
              id: `msg_hist_${i}`,
              channelId: created.channel.id,
              scope: "channel",
              author: i % 2 === 0 ? "coordinator" : "user",
              content: `History message #${i}`,
              nowIso: new Date(clock).toISOString(),
            });
          }
          const openDec = sidecar.db.createDecision({
            id: "dec_open_1",
            channelId: created.channel.id,
            kind: "agent_decision",
            title: "Pick DB",
            question: "SQLite or Postgres?",
            options: [{ id: "sqlite", label: "SQLite" }],
            blocking: true,
            nowIso: new Date(clock).toISOString(),
          });
          const closedDec = sidecar.db.createDecision({
            id: "dec_closed_1",
            channelId: created.channel.id,
            kind: "agent_decision",
            title: "Already closed",
            question: "Done?",
            options: [{ id: "yes", label: "Yes" }],
            blocking: true,
            nowIso: new Date(clock).toISOString(),
          });
          sidecar.db.resolveDecision(closedDec.id, {
            status: "answered",
            selectedOptionId: "yes",
            nowIso: new Date(clock).toISOString(),
          });

          // Start an active wake + scheduled wake + error + circuit breaker count on old coordinator.
          await sidecar.runtime.postChannelMessage(created.channel.id, "Pending before restart");
          const stateWithActiveWake = sidecar.runtime.getChannelState(created.channel.id)!;
          NodeAssert.ok(stateWithActiveWake.activeWakeStartedAt);
          sidecar.db.upsertScheduledWake({
            channelId: created.channel.id,
            threadId: created.state.coordinator.id,
            kind: "time_limit",
            dueAt: clock + 60_000,
            nowMs: clock,
          });
          sidecar.db.updateThread(created.state.coordinator.id, {
            lastError: "Stuck run",
            nowIso: new Date(clock).toISOString(),
          });
          sidecar.db.incrementConsecutiveAutoWakes(
            created.channel.id,
            new Date(clock).toISOString(),
          );

          // P0-2: Restart Coordinator!
          const cmdCountBeforeRestart = fakeT3.commands.length;
          const restartRes = await fetch(
            `${baseUrl}/api/channels/${created.channel.id}/restart-coordinator`,
            { method: "POST", headers: uiHeaders, body: JSON.stringify({}) },
          );
          NodeAssert.equal(restartRes.status, 200);
          const restarted = (await restartRes.json()) as {
            readonly ok: true;
            readonly channel: ChannelStateSnapshot["channel"];
            readonly state: ChannelStateSnapshot;
          };
          const newCoordT3Id = restarted.state.coordinator.t3ThreadId;
          NodeAssert.notEqual(newCoordT3Id, origCoordT3Id);
          NodeAssert.equal(restarted.state.coordinator.id, created.state.coordinator.id);
          NodeAssert.equal(restarted.state.coordinator.lastError, null);
          NodeAssert.equal(restarted.channel.consecutiveAutoWakes, 0);
          NodeAssert.deepEqual(sidecar.db.listRetiredCoordinatorT3ThreadIds(created.channel.id), [
            origCoordT3Id,
          ]);
          NodeAssert.equal(fakeT3.subscribedThreadIds.has(origCoordT3Id), false);
          NodeAssert.equal(fakeT3.subscribedThreadIds.has(newCoordT3Id), true);
          NodeAssert.equal(sidecar.db.getScheduledWake(created.channel.id, "time_limit"), null);

          // Verify old T3 thread got thread.stop + thread.archive, and system message posted.
          const restartCmds = fakeT3.commands.slice(cmdCountBeforeRestart);
          NodeAssert.equal(
            restartCmds.some((c) => c.type === "thread.stop" && c.threadId === origCoordT3Id),
            true,
          );
          NodeAssert.equal(
            restartCmds.some((c) => c.type === "thread.archive" && c.threadId === origCoordT3Id),
            true,
          );
          NodeAssert.equal(
            restarted.state.channelMessages.some(
              (m) => m.author === "system" && m.content === "Coordinator 已重启",
            ),
            true,
          );

          // P0-1: Bootstrap wake on new coordinator contains last 30 channel msgs, open decisions, latest instructions, and restored inbox!
          const bootstrapDispatch = restartCmds.find(
            (c) => c.type === "message.dispatch" && c.threadId === newCoordT3Id,
          );
          NodeAssert.ok(bootstrapDispatch);
          const bootstrapEnv = parseEnvelopeFromCommand(bootstrapDispatch);
          NodeAssert.equal(bootstrapEnv.kind, "bootstrap");
          NodeAssert.equal(bootstrapEnv.instructions, "Updated instruction v2");
          const recentMsgs = bootstrapEnv.recentChannelMessages as readonly {
            readonly id: string;
          }[];
          NodeAssert.equal(recentMsgs.length, 30);
          const openDecisions = bootstrapEnv.openDecisions as readonly { readonly id: string }[];
          NodeAssert.deepEqual(
            openDecisions.map((d) => d.id),
            [openDec.id],
          );
          const bootEvents = bootstrapEnv.events as readonly {
            readonly type: string;
            readonly content?: string;
          }[];
          NodeAssert.equal(
            bootEvents.some(
              (e) => e.type === "user_message" && e.content === "Pending before restart",
            ),
            true,
          );

          // P0-2 race guard: Late run terminal event from retired old T3 thread MUST NOT affect new active wake!
          const newActiveWakeBefore = sidecar.db.getActiveWakeByThread(
            created.state.coordinator.id,
          );
          NodeAssert.ok(newActiveWakeBefore);
          const staleAction = await sidecar.runtime.wakeEngine.handleRunTerminal({
            t3ThreadId: origCoordT3Id,
            status: "failed",
            errorMessage: "Old thread killed",
          });
          NodeAssert.equal(staleAction, "ignored");
          NodeAssert.equal(
            sidecar.db.getActiveWakeByThread(created.state.coordinator.id)?.id,
            newActiveWakeBefore.id,
          );

          // Worker instructions delivery & thread reopen (done -> working, archived -> unarchived + working).
          const worker = await sidecar.runtime.startWorkerThread({
            channelId: created.channel.id,
            title: "Billing Worker",
            goal: "Ship billing",
            sourceUserMessageIds: [],
            workspaceMode: "root",
          });
          const workerBootCmd = fakeT3.commands
            .filter((c) => c.type === "message.dispatch" && c.threadId === worker.t3ThreadId)
            .at(-1)!;
          NodeAssert.equal(
            parseEnvelopeFromCommand(workerBootCmd).instructions,
            "Updated instruction v2",
          );
          NodeAssert.equal(sidecar.db.getThreadDeliveredInstructionsVersion(worker.id), 2);

          // Finish worker wake and mark worker done.
          sidecar.runtime.wakeEngine.handlePostMessageClose(sidecar.db.getThread(worker.id)!);
          await sidecar.runtime.wakeEngine.handleRunTerminal({
            t3ThreadId: worker.t3ThreadId,
            status: "completed",
          });
          sidecar.db.updateThread(worker.id, {
            status: "done",
            nowIso: new Date(clock).toISOString(),
          });

          // Update instructions to v3 -> must NOT immediately wake worker!
          const cmdsBeforeV3 = fakeT3.commands.length;
          await sidecar.runtime.updateChannel(created.channel.id, {
            instructions: "Updated instruction v3",
          });
          NodeAssert.equal(fakeT3.commands.length, cmdsBeforeV3);
          NodeAssert.equal(sidecar.db.getThreadDeliveredInstructionsVersion(worker.id), 2);

          // Posting a user message to a done worker reopens it to working and delivers instructions v3!
          await sidecar.runtime.postThreadMessage(created.channel.id, worker.id, "One more tweak");
          NodeAssert.equal(sidecar.db.getThread(worker.id)?.status, "working");
          NodeAssert.equal(sidecar.db.getThreadDeliveredInstructionsVersion(worker.id), 3);
          const workerNextCmd = fakeT3.commands
            .filter((c) => c.type === "message.dispatch" && c.threadId === worker.t3ThreadId)
            .at(-1)!;
          NodeAssert.equal(
            parseEnvelopeFromCommand(workerNextCmd).instructions,
            "Updated instruction v3",
          );

          // Archive worker, then postThreadMessage auto-unarchives it and sets status=working.
          await sidecar.runtime.performThreadAction(created.channel.id, worker.id, "archive");
          NodeAssert.ok(sidecar.db.getThread(worker.id)?.archivedAt);
          await sidecar.runtime.postThreadMessage(created.channel.id, worker.id, "Reopen archived");
          const reopenedWorker = sidecar.db.getThread(worker.id)!;
          NodeAssert.equal(reopenedWorker.archivedAt, null);
          NodeAssert.equal(reopenedWorker.status, "working");
          NodeAssert.equal(
            fakeT3.commands.some(
              (c) => c.type === "thread.unarchive" && c.threadId === worker.t3ThreadId,
            ),
            true,
          );
        } finally {
          await sidecar.stop();
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
    );

    NodeTest.it(
      "enforces P0-3 pause/resume/archive/unarchive across all wake paths without stopping active runs",
      async () => {
        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-projects-v3-pause-"));
        const repoDir = NodePath.join(tmpDir, "repo");
        const dataDir = NodePath.join(tmpDir, "data");
        NodeFS.mkdirSync(repoDir, { recursive: true });

        const fakeT3 = createFakeT3Client();
        fakeT3.setProjects([{ id: "proj_repo", title: "Repo", workspaceRoot: repoDir }]);
        let clock = 1_798_452_000_000;

        const config = resolveSidecarConfig(["--port=0", `--data-dir=${dataDir}`], {
          T3_PROJECTS_DATA_DIR: dataDir,
          T3_SERVER_ORIGIN: "http://127.0.0.1:3773",
          T3_SERVER_TOKEN: "tok",
        });
        const sidecar = await startSidecar({
          config,
          t3Client: fakeT3.client,
          nowMs: () => clock,
          schedulerIntervalMs: 0,
        });

        const baseUrl = `http://127.0.0.1:${sidecar.port}`;
        const uiHeaders = {
          "content-type": "application/json",
          "x-t3-projects-ui": "1",
        };

        try {
          await sidecar.runtime.onT3Connected();
          const { channel, state } = await sidecar.runtime.createChannel({
            title: "Ops",
            targetT3ProjectId: "proj_repo",
            defaultModelSelection: { instanceId: "claude", model: "claude-sonnet" },
            defaultRuntimeMode: "full-access",
          });

          // Start a running wake on Coordinator, and register a scheduled wake.
          await sidecar.runtime.postChannelMessage(channel.id, "Kickoff");
          sidecar.db.upsertScheduledWake({
            channelId: channel.id,
            threadId: state.coordinator.id,
            kind: "quiet",
            dueAt: clock + 10_000,
            nowMs: clock,
          });

          // Pause channel: MUST NOT send thread.stop!
          const stopCountBefore = fakeT3.commands.filter((c) => c.type === "thread.stop").length;
          const pauseRes = await fetch(`${baseUrl}/api/channels/${channel.id}/pause`, {
            method: "POST",
            headers: uiHeaders,
            body: JSON.stringify({}),
          });
          NodeAssert.equal(pauseRes.status, 200);
          const pausedBody = (await pauseRes.json()) as {
            readonly ok: true;
            readonly channel: ChannelStateSnapshot["channel"];
          };
          NodeAssert.ok(pausedBody.channel.pausedAt);
          NodeAssert.equal(
            fakeT3.commands.filter((c) => c.type === "thread.stop").length,
            stopCountBefore,
          );

          // 1) start_thread MCP tool fails while paused.
          const mcpStart = await sidecar.runtime.mcp.callTool(
            { t3ThreadId: state.coordinator.t3ThreadId, role: "coordinator" },
            "start_thread",
            { title: "Blocked", goal: "Should fail", source_user_message_ids: [] },
          );
          NodeAssert.equal(mcpStart.ok, false);
          NodeAssert.match(mcpStart.error ?? "", /paused/i);

          // 2) Active unclosed run finishes while paused -> queues unclosed_run_reminder in inbox instead of dispatching!
          const dispatchesBefore = fakeT3.commands.filter(
            (c) => c.type === "message.dispatch",
          ).length;
          await sidecar.runtime.wakeEngine.handleRunTerminal({
            t3ThreadId: state.coordinator.t3ThreadId,
            status: "completed",
          });
          NodeAssert.equal(
            fakeT3.commands.filter((c) => c.type === "message.dispatch").length,
            dispatchesBefore,
          );
          NodeAssert.equal(
            sidecar.db
              .listPendingInbox(state.coordinator.id)
              .some((ev) => ev.eventType === "unclosed_run_reminder"),
            true,
          );

          // 3) Scheduled wake tick skips paused channel WITHOUT deleting scheduled row!
          clock += 20_000;
          const firedWhilePaused = await sidecar.runtime.wakeEngine.tickScheduledWakes();
          NodeAssert.equal(firedWhilePaused.length, 0);
          NodeAssert.ok(sidecar.db.getScheduledWake(channel.id, "quiet"));

          // 4) User can still post while paused -> saved & queued, no wake dispatched, no circuit breaker trip!
          const pausedMsg = await sidecar.runtime.postChannelMessage(
            channel.id,
            "Queued while paused",
          );
          NodeAssert.equal(pausedMsg.wakeId, null);
          NodeAssert.equal(
            fakeT3.commands.filter((c) => c.type === "message.dispatch").length,
            dispatchesBefore,
          );

          // 5) replayUndispatchedActiveWakes skips paused channel!
          sidecar.db.createActiveWake({
            id: "wk_undispatched_paused",
            channelId: channel.id,
            threadId: state.coordinator.id,
            kind: "batch",
            payloadJson: "{}",
            nowMs: clock,
          });
          const replayedWhilePaused =
            await sidecar.runtime.wakeEngine.replayUndispatchedActiveWakes();
          NodeAssert.equal(replayedWhilePaused, 0);
          sidecar.db.deleteActiveWakeByThread(state.coordinator.id);

          // 6) Resume channel -> dispatches queued inbox (including unclosed_run_reminder -> previousUnclosed=true)!
          const resumeRes = await fetch(`${baseUrl}/api/channels/${channel.id}/resume`, {
            method: "POST",
            headers: uiHeaders,
            body: JSON.stringify({}),
          });
          NodeAssert.equal(resumeRes.status, 200);
          const resumedBody = (await resumeRes.json()) as {
            readonly ok: true;
            readonly channel: ChannelStateSnapshot["channel"];
          };
          NodeAssert.equal(resumedBody.channel.pausedAt, null);
          const postResumeDispatches = fakeT3.commands.filter((c) => c.type === "message.dispatch");
          NodeAssert.equal(postResumeDispatches.length, dispatchesBefore + 1);
          const resumedEnv = parseEnvelopeFromCommand(postResumeDispatches.at(-1)!);
          NodeAssert.equal(resumedEnv.previousUnclosed, true);

          // 7) Archive & Unarchive channel (subscription teardown + listing filter + restoration).
          const archiveRes = await fetch(`${baseUrl}/api/channels/${channel.id}/archive`, {
            method: "POST",
            headers: uiHeaders,
            body: JSON.stringify({}),
          });
          NodeAssert.equal(archiveRes.status, 200);
          NodeAssert.equal(fakeT3.subscribedThreadIds.has(state.coordinator.t3ThreadId), false);
          NodeAssert.equal(sidecar.db.getScheduledWake(channel.id, "quiet"), null);

          const activeList = (await (await fetch(`${baseUrl}/api/channels`)).json()) as {
            readonly channels: readonly ChannelStateSnapshot["channel"][];
          };
          NodeAssert.equal(activeList.channels.length, 0);

          const allList = (await (
            await fetch(`${baseUrl}/api/channels?includeArchived=1`)
          ).json()) as {
            readonly channels: readonly ChannelStateSnapshot["channel"][];
          };
          NodeAssert.equal(allList.channels.length, 1);
          NodeAssert.ok(allList.channels[0]?.archivedAt);

          const unarchiveRes = await fetch(`${baseUrl}/api/channels/${channel.id}/unarchive`, {
            method: "POST",
            headers: uiHeaders,
            body: JSON.stringify({}),
          });
          NodeAssert.equal(unarchiveRes.status, 200);
          NodeAssert.equal(fakeT3.subscribedThreadIds.has(state.coordinator.t3ThreadId), true);
        } finally {
          await sidecar.stop();
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
    );

    NodeTest.it(
      "enforces P0-5 safe read-only file preview boundaries (header, ownership, symlink, denylist, FIFO, size, binary)",
      async () => {
        const tmpDir = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "t3-projects-v3-preview-"),
        );
        const rootDir = NodePath.join(tmpDir, "root-repo");
        const wtDir = NodePath.join(tmpDir, "wt-1");
        const outsideDir = NodePath.join(tmpDir, "outside");
        const dataDir = NodePath.join(tmpDir, "data");
        NodeFS.mkdirSync(NodePath.join(rootDir, "src"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(rootDir, ".git"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(rootDir, "nested", ".git"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(wtDir, "src"), { recursive: true });
        NodeFS.mkdirSync(outsideDir, { recursive: true });

        // Populate files for test cases.
        NodeFS.writeFileSync(
          NodePath.join(wtDir, "src", "hello.ts"),
          "export const x = 42;\n",
          "utf8",
        );
        NodeFS.writeFileSync(NodePath.join(rootDir, "src", "root.txt"), "from root\n", "utf8");
        NodeFS.writeFileSync(NodePath.join(outsideDir, "secret.txt"), "OUTSIDE SECRET\n", "utf8");
        NodeFS.symlinkSync(
          NodePath.join(outsideDir, "secret.txt"),
          NodePath.join(wtDir, "src", "escape-link.txt"),
        );
        NodeFS.symlinkSync(outsideDir, NodePath.join(wtDir, "linked-dir"));
        NodeFS.writeFileSync(NodePath.join(rootDir, ".git", "config"), "[core]\n", "utf8");
        NodeFS.writeFileSync(
          NodePath.join(rootDir, "nested", ".git", "HEAD"),
          "ref: main\n",
          "utf8",
        );
        NodeFS.writeFileSync(NodePath.join(rootDir, ".env"), "SECRET=1\n", "utf8");
        NodeFS.writeFileSync(NodePath.join(rootDir, ".env.local"), "SECRET=2\n", "utf8");
        NodeFS.writeFileSync(
          NodePath.join(rootDir, ".npmrc"),
          "//registry/:_authToken=1\n",
          "utf8",
        );
        NodeFS.writeFileSync(NodePath.join(rootDir, ".netrc"), "password foo\n", "utf8");
        NodeFS.writeFileSync(NodePath.join(rootDir, "server.PEM"), "-----BEGIN-----\n", "utf8");
        NodeFS.writeFileSync(NodePath.join(rootDir, "tls.key"), "PRIVATE\n", "utf8");
        NodeFS.writeFileSync(NodePath.join(rootDir, "id_ed25519"), "SSHKEY\n", "utf8");
        NodeFS.writeFileSync(NodePath.join(rootDir, "Credentials.json"), "{}\n", "utf8");
        NodeFS.writeFileSync(
          NodePath.join(wtDir, "big.txt"),
          "A".repeat(MAX_PREVIEW_BYTES + 1),
          "utf8",
        );
        NodeFS.writeFileSync(
          NodePath.join(wtDir, "binary.bin"),
          Buffer.from([0x48, 0x69, 0x00, 0x21]),
        );

        let hasFifo = false;
        const fifoPath = NodePath.join(wtDir, "pipe.fifo");
        try {
          NodeChildProcess.execFileSync("mkfifo", [fifoPath], { stdio: "ignore" });
          hasFifo = true;
        } catch {
          hasFifo = false;
        }

        const fakeT3 = createFakeT3Client();
        fakeT3.setProjects([{ id: "proj_repo", title: "Repo", workspaceRoot: rootDir }]);
        const config = resolveSidecarConfig(["--port=0", `--data-dir=${dataDir}`], {
          T3_PROJECTS_DATA_DIR: dataDir,
          T3_SERVER_ORIGIN: "http://127.0.0.1:3773",
          T3_SERVER_TOKEN: "tok",
        });
        const sidecar = await startSidecar({
          config,
          t3Client: fakeT3.client,
          schedulerIntervalMs: 0,
        });

        const baseUrl = `http://127.0.0.1:${sidecar.port}`;
        const uiGetHeaders = { "x-t3-projects-ui": "1" };
        const nowIso = "2026-12-28T10:00:00.000Z";

        try {
          await sidecar.runtime.onT3Connected();
          const { channel } = await sidecar.runtime.createChannel({
            title: "Preview",
            targetT3ProjectId: "proj_repo",
            defaultModelSelection: { instanceId: "claude", model: "claude-sonnet" },
            defaultRuntimeMode: "full-access",
          });

          const wtWorker = sidecar.db.createThread({
            id: "th_wt",
            channelId: channel.id,
            role: "worker",
            t3ThreadId: "t3_wt",
            title: "WT Worker",
            workspaceMode: "worktree",
            worktreePath: wtDir,
            modelSelection: channel.defaultModelSelection,
            nowIso,
          });
          const wtNoPathWorker = sidecar.db.createThread({
            id: "th_wt_empty",
            channelId: channel.id,
            role: "worker",
            t3ThreadId: "t3_wt_empty",
            title: "WT Empty",
            workspaceMode: "worktree",
            worktreePath: null,
            modelSelection: channel.defaultModelSelection,
            nowIso,
          });
          const rootWorker = sidecar.db.createThread({
            id: "th_root",
            channelId: channel.id,
            role: "worker",
            t3ThreadId: "t3_root",
            title: "Root Worker",
            workspaceMode: "root",
            worktreePath: null,
            modelSelection: channel.defaultModelSelection,
            nowIso,
          });

          const addWorkerFileMsg = (
            threadId: string,
            ref: string,
            kind: "file" | "note" = "file",
          ) =>
            sidecar.db.addMessage({
              channelId: channel.id,
              scope: "thread",
              threadId,
              author: "worker",
              content: "artifact",
              outputs: [{ kind, title: "Artifact", ref }],
              nowIso,
            });

          const okMsg = addWorkerFileMsg(wtWorker.id, "src/hello.ts");

          // Missing x-t3-projects-ui header on GET -> 403.
          const noHeaderRes = await fetch(`${baseUrl}/api/messages/${okMsg.id}/outputs/0/content`);
          NodeAssert.equal(noHeaderRes.status, 403);

          // Valid worktree file -> 200 JSON.
          const okRes = await fetch(`${baseUrl}/api/messages/${okMsg.id}/outputs/0/content`, {
            headers: uiGetHeaders,
          });
          NodeAssert.equal(okRes.status, 200);
          const okBody = (await okRes.json()) as OutputFileContentResponse;
          NodeAssert.equal(okBody.content, "export const x = 42;\n");
          NodeAssert.equal(okBody.sizeBytes, Buffer.byteLength("export const x = 42;\n"));

          // Non-file output -> 400.
          const noteMsg = addWorkerFileMsg(wtWorker.id, "src/hello.ts", "note");
          NodeAssert.equal(
            (
              await fetch(`${baseUrl}/api/messages/${noteMsg.id}/outputs/0/content`, {
                headers: uiGetHeaders,
              })
            ).status,
            400,
          );

          // Worktree mode with null worktreePath -> 409 (never falls back to root!).
          const emptyWtMsg = addWorkerFileMsg(wtNoPathWorker.id, "src/root.txt");
          NodeAssert.equal(
            (
              await fetch(`${baseUrl}/api/messages/${emptyWtMsg.id}/outputs/0/content`, {
                headers: uiGetHeaders,
              })
            ).status,
            409,
          );

          // Coordinator message with unique threadLinks -> 200; with 0 or 2 distinct threads -> 409.
          const coordUniqueMsg = sidecar.db.addMessage({
            channelId: channel.id,
            scope: "channel",
            author: "coordinator",
            content: "Deliverable",
            outputs: [{ kind: "file", title: "hello.ts", ref: "src/hello.ts" }],
            threadLinks: [
              { threadId: wtWorker.id, kind: "reported" },
              { threadId: wtWorker.id, kind: "dispatched" },
            ],
            nowIso,
          });
          NodeAssert.equal(
            (
              await fetch(`${baseUrl}/api/messages/${coordUniqueMsg.id}/outputs/0/content`, {
                headers: uiGetHeaders,
              })
            ).status,
            200,
          );

          const coordAmbiguousMsg = sidecar.db.addMessage({
            channelId: channel.id,
            scope: "channel",
            author: "coordinator",
            content: "Ambiguous",
            outputs: [{ kind: "file", title: "hello.ts", ref: "src/hello.ts" }],
            threadLinks: [
              { threadId: wtWorker.id, kind: "reported" },
              { threadId: rootWorker.id, kind: "reported" },
            ],
            nowIso,
          });
          NodeAssert.equal(
            (
              await fetch(`${baseUrl}/api/messages/${coordAmbiguousMsg.id}/outputs/0/content`, {
                headers: uiGetHeaders,
              })
            ).status,
            409,
          );

          const coordUnlinkedMsg = sidecar.db.addMessage({
            channelId: channel.id,
            scope: "channel",
            author: "coordinator",
            content: "No links",
            outputs: [{ kind: "file", title: "hello.ts", ref: "src/hello.ts" }],
            nowIso,
          });
          NodeAssert.equal(
            (
              await fetch(`${baseUrl}/api/messages/${coordUnlinkedMsg.id}/outputs/0/content`, {
                headers: uiGetHeaders,
              })
            ).status,
            409,
          );

          // Path traversal, absolute path, symlink file, symlink dir -> 403.
          for (const badRef of [
            "../outside/secret.txt",
            NodePath.join(outsideDir, "secret.txt"),
            "src/escape-link.txt",
            "linked-dir/secret.txt",
          ]) {
            const m = addWorkerFileMsg(wtWorker.id, badRef);
            const r = await fetch(`${baseUrl}/api/messages/${m.id}/outputs/0/content`, {
              headers: uiGetHeaders,
            });
            NodeAssert.equal(r.status, 403, `Expected 403 for ref=${badRef}, got ${r.status}`);
          }

          // Sensitive denylist -> 403.
          for (const sensitiveRef of [
            ".git/config",
            "nested/.git/HEAD",
            ".env",
            ".env.local",
            ".npmrc",
            ".netrc",
            "server.PEM",
            "tls.key",
            "id_ed25519",
            "Credentials.json",
          ]) {
            const m = addWorkerFileMsg(rootWorker.id, sensitiveRef);
            const r = await fetch(`${baseUrl}/api/messages/${m.id}/outputs/0/content`, {
              headers: uiGetHeaders,
            });
            NodeAssert.equal(
              r.status,
              403,
              `Expected 403 for sensitive ref=${sensitiveRef}, got ${r.status}`,
            );
          }

          // FIFO -> 403 without blocking.
          if (hasFifo) {
            const fifoMsg = addWorkerFileMsg(wtWorker.id, "pipe.fifo");
            const fifoRes = await fetch(`${baseUrl}/api/messages/${fifoMsg.id}/outputs/0/content`, {
              headers: uiGetHeaders,
            });
            NodeAssert.equal(fifoRes.status, 403);
          }

          // > 512 KB -> 413.
          const bigMsg = addWorkerFileMsg(wtWorker.id, "big.txt");
          NodeAssert.equal(
            (
              await fetch(`${baseUrl}/api/messages/${bigMsg.id}/outputs/0/content`, {
                headers: uiGetHeaders,
              })
            ).status,
            413,
          );

          // Binary NUL byte -> 415.
          const binMsg = addWorkerFileMsg(wtWorker.id, "binary.bin");
          NodeAssert.equal(
            (
              await fetch(`${baseUrl}/api/messages/${binMsg.id}/outputs/0/content`, {
                headers: uiGetHeaders,
              })
            ).status,
            415,
          );
        } finally {
          await sidecar.stop();
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
    );

    NodeTest.it(
      "tracks threadLinks (dispatched + explicit/inferred reported) and decision dismiss + activity reset",
      async () => {
        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-projects-v3-links-"));
        const repoDir = NodePath.join(tmpDir, "repo");
        const dataDir = NodePath.join(tmpDir, "data");
        NodeFS.mkdirSync(repoDir, { recursive: true });

        const fakeT3 = createFakeT3Client();
        fakeT3.setProjects([{ id: "proj_repo", title: "Repo", workspaceRoot: repoDir }]);
        let clock = 1_798_452_000_000;

        const config = resolveSidecarConfig(["--port=0", `--data-dir=${dataDir}`], {
          T3_PROJECTS_DATA_DIR: dataDir,
          T3_SERVER_ORIGIN: "http://127.0.0.1:3773",
          T3_SERVER_TOKEN: "tok",
        });
        const sidecar = await startSidecar({
          config,
          t3Client: fakeT3.client,
          nowMs: () => clock,
          schedulerIntervalMs: 0,
        });

        const baseUrl = `http://127.0.0.1:${sidecar.port}`;
        const uiHeaders = {
          "content-type": "application/json",
          "x-t3-projects-ui": "1",
        };

        try {
          await sidecar.runtime.onT3Connected();
          const { channel, state } = await sidecar.runtime.createChannel({
            title: "Links",
            targetT3ProjectId: "proj_repo",
            defaultModelSelection: { instanceId: "claude", model: "claude-sonnet" },
            defaultRuntimeMode: "full-access",
          });

          // Wake 1 (user_message): start_thread + post_message -> gets dispatched link, NO inferred reported (because user_message).
          const u1 = await sidecar.runtime.postChannelMessage(channel.id, "Build feature A");
          const start1 = await sidecar.runtime.mcp.callTool(
            { t3ThreadId: state.coordinator.t3ThreadId, role: "coordinator" },
            "start_thread",
            {
              title: "Worker A",
              goal: "Implement A",
              source_user_message_ids: [u1.message.id],
              workspace_mode: "root",
            },
          );
          NodeAssert.equal(start1.ok, true);
          const workerAId = (start1.result as { readonly threadId: string }).threadId;

          const post1 = await sidecar.runtime.mcp.callTool(
            { t3ThreadId: state.coordinator.t3ThreadId, role: "coordinator" },
            "post_message",
            { content: "Started Worker A", last_message: true },
          );
          NodeAssert.equal(post1.ok, true);
          const post1Msg = sidecar.db.getMessage(
            (post1.result as { readonly messageId: string }).messageId,
          )!;
          NodeAssert.deepEqual(post1Msg.threadLinks, [{ threadId: workerAId, kind: "dispatched" }]);
          await sidecar.runtime.wakeEngine.handleRunTerminal({
            t3ThreadId: state.coordinator.t3ThreadId,
            status: "completed",
          });

          // Wake 2 (worker event, NO user_message): single post_message without about_thread_ids -> infers reported!
          // Plus send_to_thread AFTER post_message -> backfills dispatched on wake close!
          await sidecar.runtime.wakeEngine.enqueueEvent({
            channelId: channel.id,
            targetThreadId: state.coordinator.id,
            eventType: "thread_message",
            payload: { threadId: workerAId, untrustedText: "Draft ready" },
          });
          const post2 = await sidecar.runtime.mcp.callTool(
            { t3ThreadId: state.coordinator.t3ThreadId, role: "coordinator" },
            "post_message",
            { content: "Worker A reported draft; sending follow-up." },
          );
          NodeAssert.equal(post2.ok, true);
          const post2Id = (post2.result as { readonly messageId: string }).messageId;
          await sidecar.runtime.mcp.callTool(
            { t3ThreadId: state.coordinator.t3ThreadId, role: "coordinator" },
            "send_to_thread",
            { thread_id: workerAId, message: "Add tests too." },
          );
          await sidecar.runtime.mcp.callTool(
            { t3ThreadId: state.coordinator.t3ThreadId, role: "coordinator" },
            "no_reply_needed",
            { reason: "nothing_to_add" },
          );
          const post2Msg = sidecar.db.getMessage(post2Id)!;
          NodeAssert.deepEqual(post2Msg.threadLinks, [
            { threadId: workerAId, kind: "reported" },
            { threadId: workerAId, kind: "dispatched" },
          ]);
          await sidecar.runtime.wakeEngine.handleRunTerminal({
            t3ThreadId: state.coordinator.t3ThreadId,
            status: "completed",
          });

          // Wake 3 (worker event, 2 post_messages without about_thread_ids): inferred reported MUST be stripped from msg 1!
          await sidecar.runtime.wakeEngine.enqueueEvent({
            channelId: channel.id,
            targetThreadId: state.coordinator.id,
            eventType: "thread_message",
            payload: { threadId: workerAId, untrustedText: "Tests done" },
          });
          const m3a = await sidecar.runtime.mcp.callTool(
            { t3ThreadId: state.coordinator.t3ThreadId, role: "coordinator" },
            "post_message",
            { content: "First note" },
          );
          NodeAssert.equal(m3a.ok, true);
          const m3aId = (m3a.result as { readonly messageId: string }).messageId;
          NodeAssert.deepEqual(sidecar.db.getMessage(m3aId)?.threadLinks, [
            { threadId: workerAId, kind: "reported" },
          ]);
          const m3b = await sidecar.runtime.mcp.callTool(
            { t3ThreadId: state.coordinator.t3ThreadId, role: "coordinator" },
            "post_message",
            {
              content: "Second note with explicit about_thread_ids",
              about_thread_ids: [workerAId, "th_invalid_foreign"],
              last_message: true,
            },
          );
          NodeAssert.equal(m3b.ok, true);
          const m3bId = (m3b.result as { readonly messageId: string }).messageId;
          NodeAssert.equal(sidecar.db.getMessage(m3aId)?.threadLinks, undefined);
          NodeAssert.deepEqual(sidecar.db.getMessage(m3bId)?.threadLinks, [
            { threadId: workerAId, kind: "reported" },
          ]);
          await sidecar.runtime.wakeEngine.handleRunTerminal({
            t3ThreadId: state.coordinator.t3ThreadId,
            status: "completed",
          });

          // Decision dismiss: runtime_request -> 400; agent_decision -> dismissed, worker restored to working,
          // decision_dismissed event enqueued, activity updated, circuit breaker reset, repeat -> 409!
          const runtimeDec = sidecar.db.createDecision({
            channelId: channel.id,
            threadId: workerAId,
            kind: "runtime_request",
            title: "Run rm",
            question: "Approve?",
            options: [{ id: "accept", label: "Approve" }],
            blocking: true,
            runtimeRequestId: "rt_1",
            runtimeRequestKind: "command",
            nowIso: new Date(clock).toISOString(),
          });
          const badDismissRes = await fetch(`${baseUrl}/api/decisions/${runtimeDec.id}/respond`, {
            method: "POST",
            headers: uiHeaders,
            body: JSON.stringify({ dismiss: true }),
          });
          NodeAssert.equal(badDismissRes.status, 400);
          // Resolve runtime decision so worker only has our agent decision blocking.
          sidecar.db.resolveDecision(runtimeDec.id, {
            status: "answered",
            selectedOptionId: "accept",
            nowIso: new Date(clock).toISOString(),
          });

          const agentDec = sidecar.db.createDecision({
            channelId: channel.id,
            threadId: workerAId,
            kind: "agent_decision",
            title: "Pick style",
            question: "Tabs or spaces?",
            options: [{ id: "spaces", label: "Spaces" }],
            blocking: true,
            nowIso: new Date(clock).toISOString(),
          });
          sidecar.db.updateThread(workerAId, {
            status: "needs_you",
            nowIso: new Date(clock).toISOString(),
          });
          sidecar.db.deleteActiveWakeByThread(workerAId);
          // Pump consecutiveAutoWakes and advance clock to verify reset + activity update.
          sidecar.db.incrementConsecutiveAutoWakes(channel.id, new Date(clock).toISOString());
          sidecar.db.incrementConsecutiveAutoWakes(channel.id, new Date(clock).toISOString());
          clock += 45_000;

          const dismissRes = await fetch(`${baseUrl}/api/decisions/${agentDec.id}/respond`, {
            method: "POST",
            headers: uiHeaders,
            body: JSON.stringify({ dismiss: true }),
          });
          NodeAssert.equal(dismissRes.status, 200);
          const dismissed = (
            (await dismissRes.json()) as {
              readonly decision: { readonly status: string };
            }
          ).decision;
          NodeAssert.equal(dismissed.status, "dismissed");
          NodeAssert.equal(sidecar.db.getThread(workerAId)?.status, "working");
          NodeAssert.equal(sidecar.db.getChannel(channel.id)?.consecutiveAutoWakes, 0);
          NodeAssert.equal(sidecar.db.getChannelInternal(channel.id)?.lastThreadUserMsgAt, clock);

          const workerT3Id = sidecar.db.getThread(workerAId)!.t3ThreadId;
          const workerDismissCmd = fakeT3.commands
            .filter((c) => c.type === "message.dispatch" && c.threadId === workerT3Id)
            .at(-1)!;
          const dismissEnv = parseEnvelopeFromCommand(workerDismissCmd);
          const dismissEvents = dismissEnv.events as readonly {
            readonly type: string;
            readonly guidance?: string;
          }[];
          NodeAssert.equal(dismissEvents.at(-1)?.type, "decision_dismissed");
          NodeAssert.match(dismissEvents.at(-1)?.guidance ?? "", /update_thread/);

          // Repeat dismiss on already-closed decision -> 409!
          const repeatDismissRes = await fetch(`${baseUrl}/api/decisions/${agentDec.id}/respond`, {
            method: "POST",
            headers: uiHeaders,
            body: JSON.stringify({ dismiss: true }),
          });
          NodeAssert.equal(repeatDismissRes.status, 409);
        } finally {
          await sidecar.stop();
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
    );

    NodeTest.it(
      "computes on-demand Channel usage with 4/3/2/none honest fallbacks, retired coordinators, and partial/missing flags",
      async () => {
        const db = new ProjectsDb(":memory:");
        const fakeT3 = createFakeT3Client();
        const nowIso = "2026-12-28T10:00:00.000Z";

        try {
          db.createChannel({
            id: "ch_u",
            title: "Usage",
            targetT3ProjectId: "proj_1",
            targetWorkspaceRoot: "/repo",
            coordinatorThreadId: "th_coord",
            defaultModelSelection: { instanceId: "claude", model: "claude-sonnet" },
            defaultRuntimeMode: "full-access",
            nowIso,
          });
          db.createThread({
            id: "th_coord",
            channelId: "ch_u",
            role: "coordinator",
            t3ThreadId: "t3_coord_new",
            title: "Coordinator",
            modelSelection: { instanceId: "claude", model: "claude-sonnet" },
            nowIso,
          });
          // Record a retired coordinator thread so its historical turns are counted.
          db.replaceCoordinatorT3ThreadAtomic({
            channelId: "ch_u",
            coordinatorThreadId: "th_coord",
            oldT3ThreadId: "t3_coord_old",
            newT3ThreadId: "t3_coord_new",
            modelSelection: { instanceId: "claude", model: "claude-sonnet" },
            instructionsVersion: 0,
            systemMessageContent: "Coordinator 已重启",
            nowIso,
          });
          const w1 = db.createThread({
            id: "th_w1",
            channelId: "ch_u",
            role: "worker",
            t3ThreadId: "t3_w1",
            title: "Worker 1",
            modelSelection: { instanceId: "claude", model: "claude-sonnet" },
            nowIso,
          });
          db.addMessage({
            channelId: "ch_u",
            scope: "thread",
            threadId: w1.id,
            author: "worker",
            content: "Done",
            outputs: [{ kind: "pr", title: "PR #101", ref: "https://example.com/101" }],
            nowIso,
          });

          // Case 1: Four-segment mode (all counted turns have cachedInputTokens + cacheCreationTokens),
          // excludes running + localCommand, counts unavailable as missingTurns, sums retired coordinator!
          fakeT3.setProjectionTurns("t3_coord_old", [
            {
              id: "pt_old_1",
              status: "completed",
              turnTokenUsage: {
                usageStatus: "complete",
                inputTokens: 1000,
                cachedInputTokens: 400,
                cacheCreationTokens: 200,
                outputTokens: 300,
              },
            },
          ]);
          fakeT3.setProjectionTurns("t3_coord_new", [
            {
              id: "pt_new_1",
              status: "running",
              turnTokenUsage: {
                usageStatus: "complete",
                inputTokens: 9999,
                outputTokens: 9999,
              },
            },
            {
              id: "pt_new_2",
              status: "completed",
              turnTokenUsage: {
                usageStatus: "complete",
                localCommand: true,
                inputTokens: 500,
                outputTokens: 50,
              },
            },
            {
              id: "pt_new_3",
              status: "completed",
              turnTokenUsage: {
                usageStatus: "unavailable",
              },
            },
          ]);
          fakeT3.setProjectionTurns("t3_w1", [
            {
              id: "pt_w1_1",
              status: "completed",
              turnTokenUsage: {
                usageStatus: "complete",
                inputTokens: 2000,
                cachedInputTokens: 1000,
                cacheCreationTokens: 500,
                outputTokens: 700,
              },
            },
          ]);

          const fourRes: ChannelUsageResponse = await computeChannelUsage(
            db,
            fakeT3.client,
            "ch_u",
          );
          // Verify fields: ["providerTurns"] was passed on every projection call!
          NodeAssert.equal(
            fakeT3.projectionCalls.every(
              (call) =>
                call.fields !== undefined &&
                call.fields.length === 1 &&
                call.fields[0] === "providerTurns",
            ),
            true,
          );
          NodeAssert.equal(fourRes.totalTokens, 1300 + 2700);
          NodeAssert.equal(fourRes.isAtLeast, false);
          NodeAssert.equal(fourRes.missingTurns, 1);
          NodeAssert.deepEqual(fourRes.breakdown, {
            mode: "four",
            uncachedInput: 400 + 500,
            cacheWrite: 200 + 500,
            cacheRead: 400 + 1000,
            output: 300 + 700,
          });
          NodeAssert.equal(fourRes.rows[0]?.title, "Worker 1");
          NodeAssert.deepEqual(fourRes.rows[0]?.outputs, ["PR #101"]);
          NodeAssert.equal(fourRes.rows[1]?.kind, "coordinator");
          NodeAssert.equal(fourRes.rows[1]?.tokens, 1300);

          // Case 2: Three-segment fallback (worker misses cacheCreationTokens, plus a partial turn -> isAtLeast=true).
          fakeT3.setProjectionTurns("t3_w1", [
            {
              id: "pt_w1_codex",
              status: "completed",
              turnTokenUsage: {
                usageStatus: "partial",
                inputTokens: 1000,
                cachedInputTokens: 600,
                outputTokens: 200,
              },
            },
          ]);
          const threeRes = await computeChannelUsage(db, fakeT3.client, "ch_u");
          NodeAssert.equal(threeRes.isAtLeast, true);
          NodeAssert.equal(threeRes.partialTurns, 1);
          NodeAssert.deepEqual(threeRes.breakdown, {
            mode: "three",
            inputWithCacheWrite: 600 + 400,
            cacheRead: 400 + 600,
            output: 300 + 200,
          });

          // Case 3: Two-segment fallback (worker misses cachedInputTokens too).
          fakeT3.setProjectionTurns("t3_w1", [
            {
              id: "pt_w1_min",
              status: "completed",
              turnTokenUsage: {
                usageStatus: "complete",
                inputTokens: 500,
                outputTokens: 100,
              },
            },
          ]);
          const twoRes = await computeChannelUsage(db, fakeT3.client, "ch_u");
          NodeAssert.deepEqual(twoRes.breakdown, {
            mode: "two",
            input: 1000 + 500,
            output: 300 + 100,
          });

          // Case 4: None mode when zero counted turns exist.
          fakeT3.setProjectionTurns("t3_coord_old", []);
          fakeT3.setProjectionTurns("t3_coord_new", []);
          fakeT3.setProjectionTurns("t3_w1", []);
          const noneRes = await computeChannelUsage(db, fakeT3.client, "ch_u");
          NodeAssert.equal(noneRes.totalTokens, 0);
          NodeAssert.deepEqual(noneRes.breakdown, { mode: "none" });

          // P1-6: Partial fetch failure degrades with isAtLeast=true; total fetch failure throws 503.
          fakeT3.setProjectionTurns("t3_coord_old", "error");
          fakeT3.setProjectionTurns("t3_coord_new", []);
          fakeT3.setProjectionTurns("t3_w1", [
            {
              id: "pt_w1_partial_ok",
              status: "completed",
              turnTokenUsage: { usageStatus: "complete", inputTokens: 100, outputTokens: 50 },
            },
          ]);
          const partialFailureRes = await computeChannelUsage(db, fakeT3.client, "ch_u");
          NodeAssert.equal(partialFailureRes.totalTokens, 150);
          NodeAssert.equal(partialFailureRes.isAtLeast, true);

          fakeT3.setProjectionTurns("t3_coord_old", "error");
          fakeT3.setProjectionTurns("t3_coord_new", "error");
          fakeT3.setProjectionTurns("t3_w1", "error");
          await NodeAssert.rejects(
            () => computeChannelUsage(db, fakeT3.client, "ch_u"),
            (error: unknown) => error instanceof HttpError && error.status === 503,
          );
        } finally {
          db.close();
        }
      },
    );

    NodeTest.it(
      "covers phase-3 review regressions (P1-1 .env*, P1-2/P1-3 archive+unarchive, P1-4 restart retry, P1-6 503, P1-7 paused retry, P2-2/P2-3/P2-5)",
      async () => {
        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-projects-v3-rev-"));
        const repoDir = NodePath.join(tmpDir, "repo");
        const dataDir = NodePath.join(tmpDir, "data");
        NodeFS.mkdirSync(repoDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(repoDir, ".envrc"), "export A=1\n", "utf8");
        NodeFS.writeFileSync(NodePath.join(repoDir, ".env_local"), "B=2\n", "utf8");
        NodeFS.writeFileSync(NodePath.join(repoDir, ".env-prod"), "C=3\n", "utf8");

        const config = resolveSidecarConfig(["--port=0", `--data-dir=${dataDir}`], {
          T3_PROJECTS_DATA_DIR: dataDir,
          T3_SERVER_ORIGIN: "http://127.0.0.1:3773",
          T3_SERVER_TOKEN: "tok",
        });
        const fakeT3 = createFakeT3Client();
        fakeT3.setProjects([
          { id: "proj_repo", title: "Repo", workspaceRoot: repoDir },
          { id: "proj_internal", title: "Internal", workspaceRoot: config.coordinatorsRootDir },
        ]);

        let clock = 1_798_452_000_000;
        const sidecar = await startSidecar({
          config,
          t3Client: fakeT3.client,
          nowMs: () => clock,
          schedulerIntervalMs: 0,
        });

        const baseUrl = `http://127.0.0.1:${sidecar.port}`;
        const uiHeaders = {
          "content-type": "application/json",
          "x-t3-projects-ui": "1",
        };

        try {
          await sidecar.runtime.onT3Connected();

          // P2-5: Reject creating a channel targeting the internal coordinatorsRootDir.
          const internalProjRes = await fetch(`${baseUrl}/api/channels`, {
            method: "POST",
            headers: uiHeaders,
            body: JSON.stringify({
              title: "BadTarget",
              targetT3ProjectId: "proj_internal",
              defaultModelSelection: { instanceId: "claude", model: "claude-sonnet" },
              defaultRuntimeMode: "full-access",
            }),
          });
          NodeAssert.equal(internalProjRes.status, 400);

          const { channel, state } = await sidecar.runtime.createChannel({
            title: "ReviewChannel",
            targetT3ProjectId: "proj_repo",
            instructions: "Keep changes minimal.",
            defaultModelSelection: { instanceId: "claude", model: "claude-sonnet" },
            defaultRuntimeMode: "full-access",
          });

          const worker = await sidecar.runtime.startWorkerThread({
            channelId: channel.id,
            title: "Worker 1",
            goal: "Test regressions",
            sourceUserMessageIds: [],
            workspaceMode: "root",
          });
          const nowIso = new Date(clock).toISOString();

          // P1-1: .envrc, .env_local, .env-prod are all rejected with 403.
          for (const envName of [".envrc", ".env_local", ".env-prod"]) {
            const msg = sidecar.db.addMessage({
              channelId: channel.id,
              scope: "thread",
              threadId: worker.id,
              author: "worker",
              content: "env file",
              outputs: [{ kind: "file", title: envName, ref: envName }],
              nowIso,
            });
            const res = await fetch(`${baseUrl}/api/messages/${msg.id}/outputs/0/content`, {
              headers: { "x-t3-projects-ui": "1" },
            });
            NodeAssert.equal(res.status, 403, `Expected 403 for ${envName}, got ${res.status}`);
          }

          // P1-3: performThreadAction("archive") unsubscribes worker; "unarchive" re-subscribes worker.
          NodeAssert.equal(fakeT3.subscribedThreadIds.has(worker.t3ThreadId), true);
          await sidecar.runtime.performThreadAction(channel.id, worker.id, "archive");
          NodeAssert.equal(fakeT3.subscribedThreadIds.has(worker.t3ThreadId), false);
          await sidecar.runtime.performThreadAction(channel.id, worker.id, "unarchive");
          NodeAssert.equal(fakeT3.subscribedThreadIds.has(worker.t3ThreadId), true);

          // P1-2: Archiving channel while coordinator has an active wake clears active_wakes & restores inbox,
          // so unarchiving leaves coordinatorRunning=false instead of stuck!
          await sidecar.runtime.postChannelMessage(channel.id, "Active before archive");
          NodeAssert.equal(sidecar.runtime.getChannelState(channel.id)?.coordinatorRunning, true);
          await sidecar.runtime.archiveChannel(channel.id);
          NodeAssert.equal(sidecar.db.getActiveWakeByThread(state.coordinator.id), null);
          NodeAssert.equal(
            sidecar.db
              .listPendingInbox(state.coordinator.id)
              .some((ev) => ev.eventType === "user_message"),
            true,
          );
          const unarchived = await sidecar.runtime.unarchiveChannel(channel.id);
          NodeAssert.equal(unarchived.state.coordinatorRunning, false);
          NodeAssert.equal(unarchived.state.activeWakeStartedAt, null);

          // P1-4: Non-paused restartCoordinator persists coordinator_restarted in wake_inbox;
          // if first bootstrap dispatch fails with T3RpcError, subsequent retry still injects P0-1 context!
          const openDec = sidecar.db.createDecision({
            channelId: channel.id,
            kind: "agent_decision",
            title: "Retry decision",
            question: "Continue?",
            options: [{ id: "yes", label: "Yes" }],
            blocking: true,
            nowIso,
          });
          let failFirstDispatch = true;
          fakeT3.setDispatchInterceptor((cmd) => {
            if (cmd.type === "message.dispatch" && failFirstDispatch) {
              failFirstDispatch = false;
              throw new T3RpcError("Transient provider rejection");
            }
          });
          const restarted = await sidecar.runtime.restartCoordinator(channel.id);
          fakeT3.setDispatchInterceptor(null);
          const newCoordT3Id = restarted.state.coordinator.t3ThreadId;
          NodeAssert.equal(restarted.state.coordinatorRunning, false);
          NodeAssert.equal(
            sidecar.db
              .listPendingInbox(state.coordinator.id)
              .some((ev) => ev.eventType === "coordinator_restarted"),
            true,
          );

          const retryCoordRes = await fetch(
            `${baseUrl}/api/channels/${channel.id}/retry-coordinator`,
            { method: "POST", headers: uiHeaders, body: JSON.stringify({}) },
          );
          NodeAssert.equal(retryCoordRes.status, 200);
          const retryDispatch = fakeT3.commands
            .filter((c) => c.type === "message.dispatch" && c.threadId === newCoordT3Id)
            .at(-1)!;
          const retryEnv = parseEnvelopeFromCommand(retryDispatch);
          NodeAssert.equal(retryEnv.kind, "bootstrap");
          NodeAssert.equal(retryEnv.instructions, "Keep changes minimal.");
          NodeAssert.equal(Array.isArray(retryEnv.recentChannelMessages), true);
          NodeAssert.equal(
            (retryEnv.openDecisions as readonly { readonly id: string }[]).some(
              (d) => d.id === openDec.id,
            ),
            true,
          );

          // P2-3: Explicit about_thread_ids: [] suppresses fallback reported inference.
          sidecar.runtime.wakeEngine.handlePostMessageClose(
            sidecar.db.getThread(state.coordinator.id)!,
          );
          await sidecar.runtime.wakeEngine.handleRunTerminal({
            t3ThreadId: newCoordT3Id,
            status: "completed",
          });
          await sidecar.runtime.wakeEngine.enqueueEvent({
            channelId: channel.id,
            targetThreadId: state.coordinator.id,
            eventType: "thread_message",
            payload: { threadId: worker.id, untrustedText: "Done" },
          });
          const noInferPost = await sidecar.runtime.mcp.callTool(
            { t3ThreadId: newCoordT3Id, role: "coordinator" },
            "post_message",
            { content: "General channel note", about_thread_ids: [], last_message: true },
          );
          NodeAssert.equal(noInferPost.ok, true);
          const noInferMsgId = (noInferPost.result as { readonly messageId: string }).messageId;
          NodeAssert.equal(sidecar.db.getMessage(noInferMsgId)?.threadLinks, undefined);
          await sidecar.runtime.wakeEngine.handleRunTerminal({
            t3ThreadId: newCoordT3Id,
            status: "completed",
          });

          // P2-2 (a): Dismissing Coordinator agent_decision passes isUserInitiated=true (updates lastUserMsgAt).
          clock += 120_000;
          const dismissCoordRes = await fetch(`${baseUrl}/api/decisions/${openDec.id}/respond`, {
            method: "POST",
            headers: uiHeaders,
            body: JSON.stringify({ dismiss: true }),
          });
          NodeAssert.equal(dismissCoordRes.status, 200);
          NodeAssert.equal(sidecar.db.getChannelInternal(channel.id)?.lastUserMsgAt, clock);

          // P2-2 (b): Answering runtime_request re-reads thread inside txn so concurrent done status is preserved.
          sidecar.db.updateThread(worker.id, { status: "needs_you", nowIso });
          const rtDec = sidecar.db.createDecision({
            channelId: channel.id,
            threadId: worker.id,
            kind: "runtime_request",
            title: "Approve command",
            question: "Run build?",
            options: [{ id: "accept", label: "Approve" }],
            blocking: true,
            runtimeRequestId: "rt_race_1",
            runtimeRequestKind: "command",
            nowIso,
          });
          fakeT3.setDispatchInterceptor((cmd) => {
            if (cmd.type === "runtime-request.respond" && cmd.requestId === "rt_race_1") {
              sidecar.db.updateThread(worker.id, { status: "done", nowIso });
            }
          });
          await sidecar.runtime.respondDecision(rtDec.id, { decision: "accept" });
          fakeT3.setDispatchInterceptor(null);
          NodeAssert.equal(sidecar.db.getThread(worker.id)?.status, "done");

          // P1-6 via HTTP: GET /api/channels/:id/usage returns 503 when all thread projections fail.
          fakeT3.setProjectionTurns(newCoordT3Id, "error");
          fakeT3.setProjectionTurns(state.coordinator.t3ThreadId, "error");
          fakeT3.setProjectionTurns(worker.t3ThreadId, "error");
          const usage503Res = await fetch(`${baseUrl}/api/channels/${channel.id}/usage`);
          NodeAssert.equal(usage503Res.status, 503);

          // P1-7: Retrying coordinator or worker while channel is paused returns 409 without clearing lastError.
          sidecar.db.updateThread(state.coordinator.id, { lastError: "Coord err", nowIso });
          sidecar.db.updateThread(worker.id, { lastError: "Worker err", nowIso });
          await sidecar.runtime.pauseChannel(channel.id);

          const pausedCoordRetry = await fetch(
            `${baseUrl}/api/channels/${channel.id}/retry-coordinator`,
            { method: "POST", headers: uiHeaders, body: JSON.stringify({}) },
          );
          NodeAssert.equal(pausedCoordRetry.status, 409);
          NodeAssert.equal(sidecar.db.getThread(state.coordinator.id)?.lastError, "Coord err");

          const pausedWorkerRetry = await fetch(
            `${baseUrl}/api/channels/${channel.id}/threads/${worker.id}/actions`,
            { method: "POST", headers: uiHeaders, body: JSON.stringify({ action: "retry" }) },
          );
          NodeAssert.equal(pausedWorkerRetry.status, 409);
          NodeAssert.equal(sidecar.db.getThread(worker.id)?.lastError, "Worker err");
        } finally {
          await sidecar.stop();
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
    );

    NodeTest.it(
      "expands model optionDescriptors & capability profiles, filters disabled providers, and forwards modelSelection.options",
      async () => {
        // Validator checks for modelSelection.options.
        const validOpts = validateCreateChannelRequest({
          title: "Opts",
          targetT3ProjectId: "proj_repo",
          defaultModelSelection: {
            instanceId: "claude",
            model: "claude-opus-5-6",
            options: { fastMode: true, effort: "high" },
          },
          defaultRuntimeMode: "full-access",
        });
        NodeAssert.equal(validOpts.ok, true);
        if (validOpts.ok) {
          NodeAssert.deepEqual(validOpts.value.defaultModelSelection.options, {
            effort: "high",
            fastMode: true,
          });
        }
        const emptyOpts = validateCreateChannelRequest({
          title: "EmptyOpts",
          targetT3ProjectId: "proj_repo",
          defaultModelSelection: { instanceId: "claude", model: "claude-opus-5-6", options: {} },
          defaultRuntimeMode: "full-access",
        });
        NodeAssert.equal(emptyOpts.ok, true);
        if (emptyOpts.ok) {
          NodeAssert.equal(emptyOpts.value.defaultModelSelection.options, undefined);
        }
        const invalidNestedOpts = validateCreateChannelRequest({
          title: "BadOpts",
          targetT3ProjectId: "proj_repo",
          defaultModelSelection: {
            instanceId: "claude",
            model: "claude-opus-5-6",
            options: { effort: { nested: true } },
          },
          defaultRuntimeMode: "full-access",
        });
        NodeAssert.equal(invalidNestedOpts.ok, false);

        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-projects-v3-models-"));
        const repoDir = NodePath.join(tmpDir, "repo");
        const dataDir = NodePath.join(tmpDir, "data");
        NodeFS.mkdirSync(repoDir, { recursive: true });

        const config = resolveSidecarConfig(["--port=0", `--data-dir=${dataDir}`], {
          T3_PROJECTS_DATA_DIR: dataDir,
          T3_SERVER_ORIGIN: "http://127.0.0.1:3773",
          T3_SERVER_TOKEN: "tok",
        });
        const fakeT3 = createFakeT3Client();
        fakeT3.setProjects([{ id: "proj_repo", title: "Repo", workspaceRoot: repoDir }]);
        fakeT3.setServerConfig({
          modelCapabilityProfiles: {
            p0: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                role: "reasoning",
                promptInjectedValues: ["ultrathink"],
                options: [
                  { id: "medium", label: "Medium", isDefault: true },
                  { id: "high", label: "High" },
                  { id: "ultrathink", label: "Ultrathink" },
                ],
              },
              {
                id: "fastMode",
                label: "Fast Mode",
                type: "boolean",
                currentValue: false,
              },
            ],
          },
          providers: [
            {
              instanceId: "claude",
              driver: "claudeAgent",
              displayName: "Claude",
              accentColor: "#d97757",
              enabled: true,
              installed: true,
              status: "ready",
              models: [
                {
                  slug: "claude-opus-5-6",
                  name: "Claude Opus 5.6",
                  shortName: "Opus 5.6",
                  badge: "new",
                  isDefault: true,
                  capabilities: { optionProfileId: "p0" },
                },
              ],
              supportedRuntimeModes: ["approval-required", "full-access"],
            },
            {
              instanceId: "antigravity",
              driver: "antigravity",
              displayName: "Antigravity",
              enabled: true,
              installed: true,
              status: "ready",
              models: [
                {
                  slug: "gemini-4-neon",
                  name: "Gemini 4 Neon",
                  shortName: "Neon",
                  subProvider: "google",
                  isLegacy: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "thought_level",
                        label: "Thinking",
                        type: "select",
                        role: "reasoning",
                        options: [
                          { id: "low", label: "Low" },
                          { id: "high", label: "High", isDefault: true },
                        ],
                      },
                    ],
                  },
                },
              ],
              supportedRuntimeModes: ["full-access"],
            },
            {
              instanceId: "codex-disabled",
              driver: "codex",
              displayName: "Codex (Disabled)",
              enabled: false,
              installed: true,
              status: "disabled",
              models: [{ slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" }],
            },
            {
              instanceId: "cursor-error",
              driver: "cursor",
              displayName: "Cursor (Error)",
              enabled: true,
              installed: false,
              status: "error",
              models: [{ slug: "auto", name: "Auto" }],
            },
            {
              instanceId: "legacy-ok",
              driver: "fx",
              displayName: "Legacy FX",
              availability: "available",
              models: [{ id: "fx-1", name: "FX 1" }],
            },
          ],
          settings: {},
        });

        const sidecar = await startSidecar({
          config,
          t3Client: fakeT3.client,
          schedulerIntervalMs: 0,
        });

        const baseUrl = `http://127.0.0.1:${sidecar.port}`;
        const uiHeaders = {
          "content-type": "application/json",
          "x-t3-projects-ui": "1",
        };

        try {
          await sidecar.runtime.onT3Connected();

          // Verify /api/t3/meta exposes expanded optionDescriptors, metadata, and accurate available flags.
          const meta = sidecar.runtime.getT3Meta();
          const claude = meta.providers.find((p) => p.instanceId === "claude");
          NodeAssert.ok(claude);
          NodeAssert.equal(claude.available, true);
          NodeAssert.equal(claude.enabled, true);
          NodeAssert.equal(claude.installed, true);
          NodeAssert.equal(claude.status, "ready");
          NodeAssert.equal(claude.accentColor, "#d97757");
          const opus = claude.models[0]!;
          NodeAssert.equal(opus.shortName, "Opus 5.6");
          NodeAssert.equal(opus.badge, "new");
          NodeAssert.equal(opus.isDefault, true);
          NodeAssert.equal(opus.optionDescriptors?.length, 2);
          NodeAssert.equal(opus.optionDescriptors?.[0]?.id, "effort");
          if (opus.optionDescriptors?.[0]?.type === "select") {
            NodeAssert.deepEqual(opus.optionDescriptors[0].promptInjectedValues, ["ultrathink"]);
          }

          const agy = meta.providers.find((p) => p.instanceId === "antigravity");
          NodeAssert.equal(agy?.available, true);
          NodeAssert.equal(agy?.models[0]?.subProvider, "google");
          NodeAssert.equal(agy?.models[0]?.optionDescriptors?.[0]?.id, "thought_level");

          const disabledCodex = meta.providers.find((p) => p.instanceId === "codex-disabled");
          NodeAssert.equal(disabledCodex?.available, false);
          NodeAssert.equal(disabledCodex?.enabled, false);
          NodeAssert.equal(disabledCodex?.status, "disabled");

          const errorCursor = meta.providers.find((p) => p.instanceId === "cursor-error");
          NodeAssert.equal(errorCursor?.available, false);
          NodeAssert.equal(errorCursor?.installed, false);
          NodeAssert.equal(errorCursor?.status, "error");

          const legacyFx = meta.providers.find((p) => p.instanceId === "legacy-ok");
          NodeAssert.equal(legacyFx?.available, true);

          // createChannel forwards modelSelection.options to thread.create.
          const createRes = await fetch(`${baseUrl}/api/channels`, {
            method: "POST",
            headers: uiHeaders,
            body: JSON.stringify({
              title: "ThinkingChannel",
              targetT3ProjectId: "proj_repo",
              defaultModelSelection: {
                instanceId: "claude",
                model: "claude-opus-5-6",
                options: { effort: "high", fastMode: true },
              },
              defaultRuntimeMode: "full-access",
            }),
          });
          NodeAssert.equal(createRes.status, 201);
          const created = (await createRes.json()) as {
            readonly channel: ChannelStateSnapshot["channel"];
            readonly state: ChannelStateSnapshot;
          };
          NodeAssert.deepEqual(created.channel.defaultModelSelection.options, {
            effort: "high",
            fastMode: true,
          });
          const coordCreateCmd = fakeT3.commands.find(
            (c) =>
              c.type === "thread.create" && c.threadId === created.state.coordinator.t3ThreadId,
          );
          NodeAssert.deepEqual(coordCreateCmd?.modelSelection, {
            instanceId: "claude",
            model: "claude-opus-5-6",
            options: { effort: "high", fastMode: true },
          });

          // updateChannel changing ONLY coordinatorModelSelection.options sends thread.model-selection.set!
          const patchRes = await fetch(`${baseUrl}/api/channels/${created.channel.id}`, {
            method: "PATCH",
            headers: uiHeaders,
            body: JSON.stringify({
              coordinatorModelSelection: {
                instanceId: "claude",
                model: "claude-opus-5-6",
                options: { effort: "ultrathink", fastMode: false },
              },
            }),
          });
          NodeAssert.equal(patchRes.status, 200);
          const setModelCmd = fakeT3.commands
            .filter((c) => c.type === "thread.model-selection.set")
            .at(-1);
          NodeAssert.deepEqual(setModelCmd?.modelSelection, {
            instanceId: "claude",
            model: "claude-opus-5-6",
            options: { effort: "ultrathink", fastMode: false },
          });

          // startWorkerThread forwards defaultModelSelection.options to both thread.create and launchThread.
          const worker = await sidecar.runtime.startWorkerThread({
            channelId: created.channel.id,
            title: "Worktree Worker",
            goal: "Preserve options",
            sourceUserMessageIds: [],
            workspaceMode: "worktree",
          });
          const launchCmd = fakeT3.commands
            .filter((c) => c.type === "launchThread" && c.threadId === worker.t3ThreadId)
            .at(-1);
          NodeAssert.deepEqual(launchCmd?.modelSelection, {
            instanceId: "claude",
            model: "claude-opus-5-6",
            options: { effort: "high", fastMode: true },
          });
        } finally {
          await sidecar.stop();
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
    );
  },
);
