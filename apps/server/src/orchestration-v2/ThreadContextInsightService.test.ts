import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { claudeProjectSlug } from "../provider/ClaudeContextTranscript.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadContextInsightService from "./ThreadContextInsightService.ts";

const T0 = DateTime.makeUnsafe("2026-12-13T10:00:00.000Z");
const T1 = DateTime.makeUnsafe("2026-12-13T10:01:00.000Z");
const T2 = DateTime.makeUnsafe("2026-12-13T10:02:00.000Z");
const T3 = DateTime.makeUnsafe("2026-12-13T10:03:00.000Z");

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const NODE_ID = NodeId.make("node-root");

interface FixtureRecords {
  readonly thread: OrchestrationV2AppThread;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
}

function makeThread(overrides: Partial<OrchestrationV2AppThread> = {}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Context Insight Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: ProviderThreadId.make("pt-1"),
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD_ID },
    forkedFrom: null,
    createdAt: T0,
    updatedAt: T3,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeProviderThread(
  overrides: Partial<OrchestrationV2ProviderThread> = {},
): OrchestrationV2ProviderThread {
  return {
    id: ProviderThreadId.make("pt-1"),
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: null,
    appThreadId: THREAD_ID,
    ownerNodeId: NODE_ID,
    nativeThreadRef: {
      driver: ProviderDriverKind.make("codex"),
      nativeId: "native-1",
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: null,
    nativeMetadata: null,
    goal: null,
    createdAt: T0,
    updatedAt: T3,
    ...overrides,
  };
}

function makeServerProvider(
  driver: string,
  instanceId: string,
  skills: ReadonlyArray<{
    readonly name: string;
    readonly description?: string;
    readonly enabled: boolean;
  }> = [],
): ServerProvider {
  return {
    driver: ProviderDriverKind.make(driver),
    instanceId: ProviderInstanceId.make(instanceId),
    displayName: instanceId,
    enabled: true,
    status: "ready",
    installed: true,
    auth: { status: "authenticated" },
    models: [],
    slashCommands: [],
    skills: skills.map((skill) => ({
      name: skill.name,
      enabled: skill.enabled,
      ...(skill.description === undefined ? {} : { description: skill.description }),
    })),
    checkedAt: DateTime.formatIso(T0),
  } as unknown as ServerProvider;
}

function makeServiceLayer(input: {
  readonly records?: FixtureRecords | null;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly settings?: ServerSettings;
  readonly workspaceRoot?: string;
  readonly stateDir?: string;
  readonly onGetThreadRecords?: () => void;
}) {
  const projectionLayer = Layer.succeed(ProjectionStore.ProjectionStoreV2)({
    getThreadRecords: ((threadId: ThreadId) => {
      input.onGetThreadRecords?.();
      if (!input.records || input.records.thread.id !== threadId) {
        return Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }));
      }
      return Effect.succeed(input.records);
    }) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"],
  } as ProjectionStore.ProjectionStoreV2["Service"]);

  const providerRegistryLayer = Layer.succeed(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed(input.providers ?? []),
  } as ProviderRegistry.ProviderRegistry["Service"]);

  const settingsLayer = Layer.succeed(ServerSettingsService.ServerSettingsService)({
    getSettings: Effect.succeed(input.settings ?? DEFAULT_SERVER_SETTINGS),
  } as unknown as ServerSettingsService.ServerSettingsService["Service"]);

  const projectServiceLayer = Layer.succeed(ProjectService.ProjectService)({
    getShell: () =>
      Effect.succeed(
        input.workspaceRoot === undefined
          ? Option.none()
          : Option.some({
              id: PROJECT_ID,
              workspaceRoot: input.workspaceRoot,
            } as unknown as Parameters<typeof Option.some>[0]),
      ),
  } as unknown as ProjectService.ProjectService["Service"]);

  const serverConfigLayer =
    input.stateDir !== undefined
      ? Layer.succeed(ServerConfig.ServerConfig)({
          stateDir: input.stateDir,
        } as ServerConfig.ServerConfig["Service"])
      : ServerConfig.layerTest(process.cwd(), { prefix: "t3-ctx-insight-" }).pipe(
          Layer.provide(NodeServices.layer),
        );

  return ThreadContextInsightService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        projectionLayer,
        providerRegistryLayer,
        settingsLayer,
        projectServiceLayer,
        serverConfigLayer,
        NodeCrypto.layerDigest,
        NodeServices.layer,
      ),
    ),
  );
}

describe("ThreadContextInsightService", () => {
  it.effect("returns unsupported for non-target providers", () =>
    Effect.gen(function* () {
      const records: FixtureRecords = {
        thread: makeThread({
          providerInstanceId: ProviderInstanceId.make("opencode"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "custom-model",
          },
          activeProviderThreadId: ProviderThreadId.make("pt-oc"),
        }),
        providerThreads: [
          makeProviderThread({
            id: ProviderThreadId.make("pt-oc"),
            driver: ProviderDriverKind.make("opencode"),
            providerInstanceId: ProviderInstanceId.make("opencode"),
          }),
        ],
        providerTurns: [],
        turnItems: [],
        messages: [],
        runs: [],
        attempts: [],
      };
      const service = yield* ThreadContextInsightService.ThreadContextInsightService.pipe(
        Effect.provide(makeServiceLayer({ records })),
      );
      const snapshot = yield* service.getThreadContextInsight({ threadId: THREAD_ID });
      expect(snapshot.supported).toBe(false);
      expect(snapshot.fidelity).toBe("unsupported");
      expect(snapshot.buckets).toEqual([]);
      expect(snapshot.rawIndex).toEqual([]);
    }),
  );

  it.effect(
    "slices active window across freshContext, rolled_back, and compaction while computing non-double-counted cache metrics",
    () =>
      Effect.gen(function* () {
        const run1 = RunId.make("run-1");
        const run2 = RunId.make("run-2");
        const run3 = RunId.make("run-3");
        const run4 = RunId.make("run-4");
        const att1 = RunAttemptId.make("att-1");
        const att2 = RunAttemptId.make("att-2");
        const att3 = RunAttemptId.make("att-3");
        const att4 = RunAttemptId.make("att-4");
        const ptId = ProviderThreadId.make("pt-1");
        const turn1 = ProviderTurnId.make("turn-1");
        const turn2 = ProviderTurnId.make("turn-2");
        const turn3 = ProviderTurnId.make("turn-3");
        const turn4 = ProviderTurnId.make("turn-4");

        const mkRun = (
          id: RunId,
          ordinal: number,
          status: OrchestrationV2Run["status"],
          freshContext?: boolean,
        ): OrchestrationV2Run => ({
          id,
          threadId: THREAD_ID,
          ordinal,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
          },
          providerThreadId: ptId,
          userMessageId: MessageId.make(`msg-${ordinal}`),
          rootNodeId: NODE_ID,
          activeAttemptId: RunAttemptId.make(`att-${ordinal}`),
          status,
          requestedAt: T0,
          startedAt: T0,
          completedAt: T1,
          checkpointId: null,
          contextHandoffId: null,
          ...(freshContext === undefined ? {} : { freshContext }),
        });

        const mkAttempt = (
          id: RunAttemptId,
          runId: RunId,
          providerTurnId: ProviderTurnId,
        ): OrchestrationV2RunAttempt => ({
          id,
          runId,
          attemptOrdinal: 1,
          rootNodeId: NODE_ID,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          providerThreadId: ptId,
          providerTurnId,
          reason: "initial",
          status: "completed",
          startedAt: T0,
          completedAt: T1,
        });

        const records: FixtureRecords = {
          thread: makeThread({
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-opus-5-5",
            },
            activeProviderThreadId: ptId,
          }),
          providerThreads: [
            makeProviderThread({
              id: ptId,
              driver: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            }),
          ],
          runs: [
            mkRun(run1, 1, "completed"),
            mkRun(run2, 2, "completed", true),
            mkRun(run3, 3, "completed"),
            mkRun(run4, 4, "rolled_back"),
          ],
          attempts: [
            mkAttempt(att1, run1, turn1),
            mkAttempt(att2, run2, turn2),
            mkAttempt(att3, run3, turn3),
            mkAttempt(att4, run4, turn4),
          ],
          providerTurns: [
            // Excluded by freshContext on run 2.
            {
              id: turn1,
              providerThreadId: ptId,
              nodeId: NODE_ID,
              runAttemptId: att1,
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: T0,
              completedAt: T0,
              tokenUsage: {
                usedTokens: 5_000,
                maxTokens: 200_000,
                inputTokens: 4_000,
                cachedInputTokens: 0,
                updatedAt: DateTime.formatIso(T0),
              },
            },
            // Compaction happened at T1; turn2 has usage at T1 (post-compaction in same turn).
            {
              id: turn2,
              providerThreadId: ptId,
              nodeId: NODE_ID,
              runAttemptId: att2,
              nativeTurnRef: null,
              ordinal: 2,
              status: "completed",
              startedAt: T1,
              completedAt: T1,
              model: "claude-sonnet-4-6",
              tokenUsage: {
                usedTokens: 10_000,
                maxTokens: 200_000,
                inputTokens: 10_000,
                cachedInputTokens: 8_000,
                autoCompactThreshold: 167_000,
                updatedAt: DateTime.formatIso(T1),
              },
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "complete",
                hasSubagents: false,
                inputTokens: 10_000,
                cachedInputTokens: 8_000,
                cacheCreationTokens: 1_000,
                outputTokens: 500,
              },
            },
            // Turn 3 after compaction with low cache hit (30% -> counts as 1 cache miss) and model switch.
            {
              id: turn3,
              providerThreadId: ptId,
              nodeId: NODE_ID,
              runAttemptId: att3,
              nativeTurnRef: null,
              ordinal: 3,
              status: "completed",
              startedAt: T2,
              completedAt: T2,
              model: "claude-opus-5-5",
              tokenUsage: {
                usedTokens: 14_000,
                maxTokens: 200_000,
                inputTokens: 10_000,
                cachedInputTokens: 3_000,
                autoCompactThreshold: 167_000,
                updatedAt: DateTime.formatIso(T2),
              },
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "complete",
                hasSubagents: false,
                inputTokens: 10_000,
                cachedInputTokens: 3_000,
                cacheCreationTokens: 2_000,
                outputTokens: 800,
              },
            },
            // Excluded because run4 is rolled_back.
            {
              id: turn4,
              providerThreadId: ptId,
              nodeId: NODE_ID,
              runAttemptId: att4,
              nativeTurnRef: null,
              ordinal: 4,
              status: "completed",
              startedAt: T3,
              completedAt: T3,
              tokenUsage: {
                usedTokens: 99_000,
                maxTokens: 200_000,
                inputTokens: 90_000,
                cachedInputTokens: 0,
                updatedAt: DateTime.formatIso(T3),
              },
            },
          ],
          messages: [],
          turnItems: [
            {
              id: TurnItemId.make("item-old"),
              threadId: THREAD_ID,
              runId: run1,
              nodeId: NODE_ID,
              providerThreadId: ptId,
              providerTurnId: turn1,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: "Old",
              startedAt: T0,
              completedAt: T0,
              updatedAt: T0,
              type: "reasoning",
              text: "Should be excluded by freshContext",
              streaming: false,
            },
            {
              id: TurnItemId.make("item-pre-compact"),
              threadId: THREAD_ID,
              runId: run2,
              nodeId: NODE_ID,
              providerThreadId: ptId,
              providerTurnId: turn2,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "completed",
              title: "Before compact",
              startedAt: T1,
              completedAt: T1,
              updatedAt: T1,
              type: "reasoning",
              text: "Should be excluded by compaction",
              streaming: false,
            },
            {
              id: TurnItemId.make("item-compact"),
              threadId: THREAD_ID,
              runId: run2,
              nodeId: NODE_ID,
              providerThreadId: ptId,
              providerTurnId: turn2,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 3,
              status: "completed",
              title: "Context compacted",
              startedAt: T1,
              completedAt: T1,
              updatedAt: T1,
              type: "compaction",
              driver: ProviderDriverKind.make("claudeAgent"),
              summary: "Compacted summary text",
              beforeTokenCount: 50_000,
              afterTokenCount: 8_000,
            },
            {
              id: TurnItemId.make("item-shell"),
              threadId: THREAD_ID,
              runId: run3,
              nodeId: NODE_ID,
              providerThreadId: ptId,
              providerTurnId: turn3,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 4,
              status: "completed",
              title: "Run tests",
              startedAt: T2,
              completedAt: T2,
              updatedAt: T2,
              type: "command_execution",
              input: "pnpm test",
              output: "All tests passed",
              exitCode: 0,
            },
            {
              id: TurnItemId.make("item-rolled-back"),
              threadId: THREAD_ID,
              runId: run4,
              nodeId: NODE_ID,
              providerThreadId: ptId,
              providerTurnId: turn4,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 5,
              status: "completed",
              title: "Rolled back",
              startedAt: T3,
              completedAt: T3,
              updatedAt: T3,
              type: "reasoning",
              text: "Should be excluded by rollback",
              streaming: false,
            },
          ],
        };

        const service = yield* ThreadContextInsightService.ThreadContextInsightService.pipe(
          Effect.provide(makeServiceLayer({ records })),
        );
        const snapshot = yield* service.getThreadContextInsight({ threadId: THREAD_ID });

        expect(snapshot.supported).toBe(true);
        expect(snapshot.window.measuredTokens).toBe(14_000);
        expect(snapshot.window.maxTokens).toBe(200_000);
        expect(snapshot.window.compactionTrigger).toBe(167_000);
        expect(snapshot.window.hasCompactionBoundary).toBe(true);
        // Total input across turn2 + turn3 = 20_000; cacheRead = 11_000; cacheWrite = 3_000; pure new input = 6_000.
        // Denominator is 6_000 + 11_000 + 3_000 = 20_000 (not double counted!).
        expect(snapshot.window.inputTokens).toBe(6_000);
        expect(snapshot.window.cacheRead).toBe(11_000);
        expect(snapshot.window.cacheWrite).toBe(3_000);
        expect(snapshot.window.sessionCachePct).toBe(55);
        expect(snapshot.window.lastCachePct).toBe(30);
        expect(snapshot.window.cacheStepCount).toBe(2);
        expect(snapshot.window.cacheMissCount).toBe(1);

        expect(snapshot.steps).toHaveLength(2);
        expect(snapshot.steps[0]?.afterCompaction).toBe(true);
        expect(snapshot.steps[0]?.deltaTokens).toBe(10_000);
        expect(snapshot.steps[1]?.deltaTokens).toBe(4_000);
        expect(snapshot.steps[1]?.modelSwitched).toBe(true);
        expect(snapshot.steps[1]?.primaryCat).toBe("shell");

        // Only post-compaction non-rolled-back items appear in rawIndex.
        const partIds = snapshot.rawIndex.map((entry) => entry.partId);
        expect(partIds).toContain("item:item-compact");
        expect(partIds).toContain("item:item-shell");
        expect(partIds).not.toContain("item:item-old");
        expect(partIds).not.toContain("item:item-pre-compact");
        expect(partIds).not.toContain("item:item-rolled-back");
      }),
  );

  it.effect(
    "classifies 15+1 buckets, splits Codex local/global instructionSources, and truncates oversized part payloads",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ctx-ws-" });
        const globalDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ctx-global-" });
        const localAgentsPath = path.join(workspaceDir, "AGENTS.md");
        const globalAgentsPath = path.join(globalDir, "AGENTS.md");
        const undeclaredPath = path.join(workspaceDir, "CLAUDE.md");
        yield* fs.writeFileString(localAgentsPath, "Local workspace rules ".repeat(40));
        yield* fs.writeFileString(globalAgentsPath, "Global user rules ".repeat(30));
        yield* fs.writeFileString(undeclaredPath, "MUST NOT BE SCANNED");

        const ptId = ProviderThreadId.make("pt-codex");
        const turnId = ProviderTurnId.make("turn-codex-1");
        const runId = RunId.make("run-codex-1");
        const attId = RunAttemptId.make("att-codex-1");
        const hugeOutput = "x".repeat(300_000);

        const records: FixtureRecords = {
          thread: makeThread({
            worktreePath: workspaceDir,
            activeProviderThreadId: ptId,
            toolOverrides: { skills: { "disabled-skill": false } },
          }),
          providerThreads: [
            makeProviderThread({
              id: ptId,
              driver: ProviderDriverKind.make("codex"),
              nativeMetadata: {
                instructionSources: [localAgentsPath, globalAgentsPath, "/nonexistent/AGENTS.md"],
                setupSummary: {
                  mcpServers: [{ name: "linear", status: "connected" }],
                },
              },
            }),
          ],
          runs: [
            {
              id: runId,
              threadId: THREAD_ID,
              ordinal: 1,
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.4",
              },
              providerThreadId: ptId,
              userMessageId: MessageId.make("msg-1"),
              rootNodeId: NODE_ID,
              activeAttemptId: attId,
              status: "completed",
              requestedAt: T0,
              startedAt: T0,
              completedAt: T1,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
          attempts: [
            {
              id: attId,
              runId,
              attemptOrdinal: 1,
              rootNodeId: NODE_ID,
              providerInstanceId: ProviderInstanceId.make("codex"),
              providerThreadId: ptId,
              providerTurnId: turnId,
              reason: "initial",
              status: "completed",
              startedAt: T0,
              completedAt: T1,
            },
          ],
          providerTurns: [
            {
              id: turnId,
              providerThreadId: ptId,
              nodeId: NODE_ID,
              runAttemptId: attId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: T0,
              completedAt: T1,
              tokenUsage: {
                usedTokens: 180_000,
                maxTokens: 256_000,
                inputTokens: 170_000,
                cachedInputTokens: 100_000,
                updatedAt: DateTime.formatIso(T1),
              },
            },
          ],
          messages: [],
          turnItems: [
            {
              id: TurnItemId.make("item-user"),
              threadId: THREAD_ID,
              runId,
              nodeId: NODE_ID,
              providerThreadId: ptId,
              providerTurnId: turnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: null,
              startedAt: T0,
              completedAt: T0,
              updatedAt: T0,
              createdBy: "user",
              creationSource: "web",
              type: "user_message",
              messageId: MessageId.make("msg-1"),
              inputIntent: "turn_start",
              text: "Inspect screenshot and run checks",
              attachments: [
                {
                  type: "image",
                  id: ChatAttachmentId.make("img1"),
                  name: "screen.png",
                  mimeType: "image/png",
                  sizeBytes: 150_000,
                },
                {
                  type: "file",
                  id: ChatAttachmentId.make("pdf1"),
                  name: "spec.pdf",
                  mimeType: "application/pdf",
                  sizeBytes: 24_000,
                },
              ],
            },
            {
              id: TurnItemId.make("item-huge-shell"),
              threadId: THREAD_ID,
              runId,
              nodeId: NODE_ID,
              providerThreadId: ptId,
              providerTurnId: turnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Huge command",
              startedAt: T0,
              completedAt: T1,
              updatedAt: T1,
              type: "command_execution",
              input: "cat big.log",
              output: hugeOutput,
              outputIndicatesFailure: true,
              exitCode: 1,
            },
            {
              id: TurnItemId.make("item-tool"),
              threadId: THREAD_ID,
              runId,
              nodeId: NODE_ID,
              providerThreadId: ptId,
              providerTurnId: turnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 3,
              status: "completed",
              title: "Tool call",
              startedAt: T0,
              completedAt: T1,
              updatedAt: T1,
              type: "dynamic_tool",
              toolName: "read_data",
              input: { query: "abc" },
              output: { rows: "result".repeat(50) },
            },
            {
              id: TurnItemId.make("item-file"),
              threadId: THREAD_ID,
              runId,
              nodeId: NODE_ID,
              providerThreadId: ptId,
              providerTurnId: turnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 4,
              status: "completed",
              title: "Edit file",
              startedAt: T0,
              completedAt: T1,
              updatedAt: T1,
              type: "file_change",
              fileName: "src/app.ts",
              diffStr: "+const x = 1;\n",
            },
            {
              id: TurnItemId.make("item-subagent"),
              threadId: THREAD_ID,
              runId,
              nodeId: NODE_ID,
              providerThreadId: ptId,
              providerTurnId: turnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 5,
              status: "completed",
              title: "Researcher",
              startedAt: T0,
              completedAt: T1,
              updatedAt: T1,
              type: "subagent",
              subagentId: NodeId.make("sub-1"),
              origin: "app_owned",
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: ProviderInstanceId.make("codex"),
              childThreadId: null,
              prompt: "Research API",
              result: "Done researching",
            },
            {
              id: TurnItemId.make("item-notice"),
              threadId: THREAD_ID,
              runId,
              nodeId: NODE_ID,
              providerThreadId: ptId,
              providerTurnId: turnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 6,
              status: "completed",
              title: null,
              startedAt: T0,
              completedAt: T1,
              updatedAt: T1,
              type: "system_notice",
              message: "Notice text",
            },
          ],
        };

        let storeReads = 0;
        const providers = [
          makeServerProvider("codex", "codex", [
            { name: "enabled-skill", description: "Helpful skill", enabled: true },
            { name: "disabled-skill", description: "Disabled skill", enabled: true },
          ]),
        ];

        const service = yield* ThreadContextInsightService.ThreadContextInsightService.pipe(
          Effect.provide(
            makeServiceLayer({
              records,
              providers,
              workspaceRoot: workspaceDir,
              onGetThreadRecords: () => {
                storeReads += 1;
              },
            }),
          ),
        );

        const snapshot = yield* service.getThreadContextInsight({ threadId: THREAD_ID });
        const bucketIds = new Set(snapshot.buckets.map((bucket) => bucket.id));
        expect(bucketIds.has("baseline")).toBe(true);
        expect(bucketIds.has("cm_catalog")).toBe(true);
        expect(bucketIds.has("agents_local")).toBe(true);
        expect(bucketIds.has("agents_global")).toBe(true);
        expect(bucketIds.has("skills")).toBe(true);
        expect(bucketIds.has("mcp")).toBe(true);
        expect(bucketIds.has("chat")).toBe(true);
        expect(bucketIds.has("media")).toBe(true);
        expect(bucketIds.has("shell")).toBe(true);
        expect(bucketIds.has("codemode")).toBe(true);
        expect(bucketIds.has("files")).toBe(true);
        expect(bucketIds.has("agents")).toBe(true);
        expect(bucketIds.has("notices")).toBe(true);

        // Undeclared CLAUDE.md was never scanned; disabled skill was filtered out.
        const localBucket = snapshot.buckets.find((b) => b.id === "agents_local")!;
        expect(localBucket.count).toBe(1);
        expect(localBucket.items[0]?.title).toBe("AGENTS.md");
        const skillsBucket = snapshot.buckets.find((b) => b.id === "skills")!;
        expect(skillsBucket.items.map((item) => item.title)).toEqual(["enabled-skill"]);

        // Media summary & codemode inputPct metadata are populated.
        expect(snapshot.mediaSummary).toEqual({ count: 1, totalBytes: 150_000 });
        const codemodeBucket = snapshot.buckets.find((b) => b.id === "codemode")!;
        expect(typeof codemodeBucket.meta?.inputPct).toBe("number");

        // Lazy part payload enforces 120k char limit and 256 KiB payload size cap.
        const hugePart = yield* service.getThreadContextPart({
          threadId: THREAD_ID,
          partId: "item:item-huge-shell",
        });
        expect(hugePart.truncated).toBe(true);
        expect(
          hugePart.sections?.some((section) => section.id === "error" && section.truncated),
        ).toBe(true);
        expect(Buffer.byteLength(JSON.stringify(hugePart), "utf8")).toBeLessThanOrEqual(256 * 1024);

        // Non-image attachment is attached to the user message part payload.
        const userPart = yield* service.getThreadContextPart({
          threadId: THREAD_ID,
          partId: "item:item-user",
        });
        expect(userPart.media).toEqual([
          {
            name: "spec.pdf",
            mimeType: "application/pdf",
            sizeBytes: 24_000,
            assetUrl: null,
            isImage: false,
          },
        ]);

        // Unknown partId fails with structured part-not-found error.
        const missingPartExit = yield* Effect.exit(
          service.getThreadContextPart({ threadId: THREAD_ID, partId: "missing-part" }),
        );
        expect(missingPartExit._tag).toBe("Failure");

        // Store reads were called on each entry point (to verify cache key freshness), and cache reused computation.
        expect(storeReads).toBe(4);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "extracts embedded base64 images from dynamic_tool outputs into media instead of counting base64 as text",
    () =>
      Effect.gen(function* () {
        const ptId = ProviderThreadId.make("pt-img-tool");
        const runId = RunId.make("run-img-tool");
        const attemptId = RunAttemptId.make("att-img-tool");
        const turnId = ProviderTurnId.make("turn-img-tool");
        const fakeBase64 = "A".repeat(400_000); // ~300 KiB decoded; as raw text would be >105k tokens.
        const mcpOutputJson = JSON.stringify({
          content: [
            { type: "image", mimeType: "image/png", data: fakeBase64 },
            { type: "text", text: "Snapshot captured" },
          ],
        });

        const records: FixtureRecords = {
          thread: makeThread({
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            activeProviderThreadId: ptId,
            modelSelection: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "gemini-4-neon",
            },
          }),
          providerThreads: [
            makeProviderThread({
              id: ptId,
              driver: ProviderDriverKind.make("antigravity"),
              providerInstanceId: ProviderInstanceId.make("antigravity"),
              contextUsage: { usedTokens: 25_000, maxTokens: 1_048_576 },
            }),
          ],
          providerTurns: [
            {
              id: turnId,
              providerThreadId: ptId,
              nodeId: NODE_ID,
              runAttemptId: attemptId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: T0,
              completedAt: T1,
              tokenUsage: {
                usedTokens: 25_000,
                maxTokens: 1_048_576,
                inputTokens: 24_500,
                cachedInputTokens: 20_000,
                outputTokens: 500,
                updatedAt: DateTime.formatIso(T1),
              },
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("item-preview-snap"),
              threadId: THREAD_ID,
              runId,
              nodeId: NODE_ID,
              providerThreadId: ptId,
              providerTurnId: turnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: "preview_snapshot",
              startedAt: T0,
              completedAt: T1,
              updatedAt: T1,
              type: "dynamic_tool",
              toolName: "t3-code.preview_snapshot",
              input: { includeImage: true },
              output: mcpOutputJson,
            },
          ],
          messages: [],
          runs: [
            {
              id: runId,
              threadId: THREAD_ID,
              ordinal: 1,
              providerInstanceId: ProviderInstanceId.make("antigravity"),
              modelSelection: {
                instanceId: ProviderInstanceId.make("antigravity"),
                model: "gemini-4-neon",
              },
              providerThreadId: ptId,
              userMessageId: MessageId.make("msg-snap"),
              rootNodeId: NODE_ID,
              activeAttemptId: attemptId,
              status: "completed",
              requestedAt: T0,
              startedAt: T0,
              completedAt: T1,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
          attempts: [
            {
              id: attemptId,
              runId,
              attemptOrdinal: 1,
              rootNodeId: NODE_ID,
              providerInstanceId: ProviderInstanceId.make("antigravity"),
              providerThreadId: ptId,
              providerTurnId: turnId,
              reason: "initial",
              status: "completed",
              startedAt: T0,
              completedAt: T1,
            },
          ],
        };

        const service = yield* ThreadContextInsightService.ThreadContextInsightService.pipe(
          Effect.provide(
            makeServiceLayer({
              records,
              providers: [makeServerProvider("antigravity", "antigravity")],
            }),
          ),
        );

        const snapshot = yield* service.getThreadContextInsight({ threadId: THREAD_ID });
        expect(snapshot.reconcile.kind).toBe("under");
        const codemodeBucket = snapshot.buckets.find((b) => b.id === "codemode")!;
        expect(codemodeBucket.estTokens).toBeLessThan(200);
        const mediaBucket = snapshot.buckets.find((b) => b.id === "media")!;
        expect(mediaBucket.count).toBe(1);
        expect(mediaBucket.estTokens).toBeGreaterThanOrEqual(300);
        expect(mediaBucket.estTokens).toBeLessThanOrEqual(500);
        expect(snapshot.mediaSummary).toEqual({ count: 1, totalBytes: 300_000 });

        const toolPart = yield* service.getThreadContextPart({
          threadId: THREAD_ID,
          partId: "item:item-preview-snap",
        });
        expect(toolPart.sections?.find((s) => s.id === "output")?.text).not.toContain(
          fakeBase64.slice(0, 64),
        );
      }),
  );

  it.effect(
    "omits app_owned subagent prompt from estimation while keeping provider_native subagent prompt",
    () =>
      Effect.gen(function* () {
        const ptId = ProviderThreadId.make("pt-sub");
        const runId = RunId.make("run-sub");
        const attemptId = RunAttemptId.make("att-sub");
        const turnId = ProviderTurnId.make("turn-sub");
        const hugePrompt = "P".repeat(4_000);

        const records: FixtureRecords = {
          thread: makeThread({ activeProviderThreadId: ptId }),
          providerThreads: [makeProviderThread({ id: ptId })],
          providerTurns: [
            {
              id: turnId,
              providerThreadId: ptId,
              nodeId: NODE_ID,
              runAttemptId: attemptId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: T0,
              completedAt: T1,
              tokenUsage: {
                usedTokens: 20_000,
                maxTokens: 200_000,
                inputTokens: 19_000,
                cachedInputTokens: 0,
                updatedAt: DateTime.formatIso(T1),
              },
            },
          ],
          messages: [],
          runs: [
            {
              id: runId,
              threadId: THREAD_ID,
              ordinal: 1,
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
              providerThreadId: ptId,
              userMessageId: MessageId.make("msg-sub"),
              rootNodeId: NODE_ID,
              activeAttemptId: attemptId,
              status: "completed",
              requestedAt: T0,
              startedAt: T0,
              completedAt: T1,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
          attempts: [
            {
              id: attemptId,
              runId,
              attemptOrdinal: 1,
              rootNodeId: NODE_ID,
              providerInstanceId: ProviderInstanceId.make("codex"),
              providerThreadId: ptId,
              providerTurnId: turnId,
              reason: "initial",
              status: "completed",
              startedAt: T0,
              completedAt: T1,
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("sub-app"),
              threadId: THREAD_ID,
              runId,
              nodeId: NODE_ID,
              providerThreadId: ptId,
              providerTurnId: turnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: "App subagent",
              startedAt: T0,
              completedAt: T1,
              updatedAt: T1,
              type: "subagent",
              subagentId: NodeId.make("sub-app"),
              origin: "app_owned",
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: ProviderInstanceId.make("codex"),
              childThreadId: null,
              prompt: hugePrompt,
              result: "Short result",
            },
            {
              id: TurnItemId.make("sub-native"),
              threadId: THREAD_ID,
              runId,
              nodeId: NODE_ID,
              providerThreadId: ptId,
              providerTurnId: turnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "completed",
              title: "Native subagent",
              startedAt: T0,
              completedAt: T1,
              updatedAt: T1,
              type: "subagent",
              subagentId: NodeId.make("sub-native"),
              origin: "provider_native",
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: ProviderInstanceId.make("codex"),
              childThreadId: null,
              prompt: hugePrompt,
              result: "Short result",
            },
          ],
        };

        const service = yield* ThreadContextInsightService.ThreadContextInsightService.pipe(
          Effect.provide(makeServiceLayer({ records })),
        );
        const appPart = yield* service.getThreadContextPart({
          threadId: THREAD_ID,
          partId: "item:sub-app",
        });
        const nativePart = yield* service.getThreadContextPart({
          threadId: THREAD_ID,
          partId: "item:sub-native",
        });

        expect(appPart.sections?.map((s) => s.id)).toEqual(["output"]);
        expect(appPart.estTokens).toBeLessThan(20);
        expect(nativePart.sections?.map((s) => s.id)).toEqual(["input", "output"]);
        expect(nativePart.estTokens).toBeGreaterThan(1_000);
      }),
  );

  it.effect(
    "serves measured Antigravity insight from native transcript_full.jsonl, carves setup and tool parts from baseline, and falls back to reconstructed when absent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const digest = yield* Digest.Digest;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ctx-agy-state-" });
        const instanceId = ProviderInstanceId.make("antigravity");
        const nativeId = "agy-measured-session-1";
        const ptId = ProviderThreadId.make("pt-agy-m");
        const runId = RunId.make("run-agy-m");
        const attemptId = RunAttemptId.make("att-agy-m");
        const turnId = ProviderTurnId.make("turn-agy-m");

        const records: FixtureRecords = {
          thread: makeThread({
            providerInstanceId: instanceId,
            activeProviderThreadId: ptId,
            modelSelection: { instanceId, model: "gemini-4-neon" },
          }),
          providerThreads: [
            makeProviderThread({
              id: ptId,
              driver: ProviderDriverKind.make("antigravity"),
              providerInstanceId: instanceId,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("antigravity"),
                nativeId,
                strength: "strong",
              },
              nativeMetadata: {
                setupSummary: {
                  mcpServers: [{ name: "linear", status: "connected" }],
                },
              },
              contextUsage: {
                usedTokens: 25_000,
                maxTokens: 1_048_576,
              },
            }),
          ],
          providerTurns: [
            {
              id: turnId,
              providerThreadId: ptId,
              nodeId: NODE_ID,
              runAttemptId: attemptId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: T0,
              completedAt: T1,
              tokenUsage: {
                usedTokens: 25_000,
                maxTokens: 1_048_576,
                inputTokens: 24_500,
                cachedInputTokens: 20_000,
                updatedAt: DateTime.formatIso(T1),
              },
            },
          ],
          turnItems: [],
          messages: [],
          runs: [
            {
              id: runId,
              threadId: THREAD_ID,
              ordinal: 1,
              providerInstanceId: instanceId,
              modelSelection: { instanceId, model: "gemini-4-neon" },
              providerThreadId: ptId,
              userMessageId: MessageId.make("msg-agy-m"),
              rootNodeId: NODE_ID,
              activeAttemptId: attemptId,
              status: "completed",
              requestedAt: T0,
              startedAt: T0,
              completedAt: T1,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
          attempts: [
            {
              id: attemptId,
              runId,
              attemptOrdinal: 1,
              rootNodeId: NODE_ID,
              providerInstanceId: instanceId,
              providerThreadId: ptId,
              providerTurnId: turnId,
              reason: "initial",
              status: "completed",
              startedAt: T0,
              completedAt: T1,
            },
          ],
        };

        const service = yield* ThreadContextInsightService.ThreadContextInsightService.pipe(
          Effect.provide(
            makeServiceLayer({
              records,
              providers: [
                makeServerProvider("antigravity", "antigravity", [
                  { name: "ste", description: "Simplified technical Chinese", enabled: true },
                ]),
              ],
              stateDir,
            }),
          ),
        );

        // Before transcript exists, service falls back to reconstructed estimation path.
        const fallback = yield* service.getThreadContextInsight({ threadId: THREAD_ID });
        expect(fallback.fidelity).toBe("reconstructed");
        expect(fallback.window.measuredTokens).toBe(25_000);
        const reconstructedBaseline = yield* service.getThreadContextPart({
          threadId: THREAD_ID,
          partId: "sys:baseline:0",
        });
        expect(reconstructedBaseline.text).toContain("<t3_code_instructions>");
        expect(reconstructedBaseline.text).toContain("<runtime_info>");

        // Seed transcript_full.jsonl and profile-managed GEMINI.md symlink + mcp_config.json.
        const dirs = yield* resolveAntigravityInstanceDirectories(stateDir, instanceId).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.provideService(Path.Path, path),
        );
        const geminiHomeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ctx-agy-gemini-" });
        const realGeminiMd = path.join(geminiHomeDir, "GEMINI.md");
        yield* fs.writeFileString(realGeminiMd, "Global Antigravity GEMINI rules. ".repeat(20));
        yield* fs.makeDirectory(path.join(dirs.profile, "config"), { recursive: true });
        yield* fs.symlink(realGeminiMd, path.join(dirs.profile, "GEMINI.md"));
        yield* fs.writeFileString(
          path.join(dirs.profile, "config", "mcp_config.json"),
          JSON.stringify({
            mcpServers: {
              "claude-mem": {},
              "disabled-mcp": { disabled: true },
              "t3-code": {},
            },
          }),
        );
        const canonicalGeminiMd = yield* fs.realPath(realGeminiMd);
        const logFile = path.join(
          dirs.profile,
          "antigravity-acp",
          "brain",
          nativeId,
          ".system_generated",
          "logs",
          "transcript_full.jsonl",
        );
        yield* fs.makeDirectory(path.dirname(logFile), { recursive: true });
        yield* fs.writeFileString(
          logFile,
          `${[
            {
              step_index: 0,
              type: "USER_INPUT",
              status: "DONE",
              created_at: "2026-12-14T08:00:00Z",
              content: "Inspect the server",
            },
            {
              step_index: 1,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              created_at: "2026-12-14T08:00:05Z",
              model: "gemini-4-neon",
              input_tokens: 15_000,
              cache_read_tokens: 0,
              output_tokens: 600,
              tool_calls: [{ name: "read_file", args: { Path: "/repo/server.ts" } }],
            },
            {
              step_index: 2,
              type: "GENERIC",
              status: "DONE",
              created_at: "2026-12-14T08:00:06Z",
              content: "Created At: 2026-12-14T08:00:06Z\nconst server = true;\n".repeat(100),
            },
            {
              step_index: 3,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              created_at: "2026-12-14T08:00:10Z",
              model: "gemini-4-neon",
              input_tokens: 4_000,
              cache_read_tokens: 15_000,
              output_tokens: 400,
              content: "Looks good.",
            },
          ]
            .map((line) => JSON.stringify(line))
            .join("\n")}\n`,
        );

        const measured = yield* service.getThreadContextInsight({ threadId: THREAD_ID });
        expect(measured.fidelity).toBe("measured");
        expect(measured.window.measuredTokens).toBe(19_400);
        expect(measured.window.maxTokens).toBe(1_048_576);
        expect(measured.reconcile.unattributedTokens).toBe(0);
        expect(measured.reconcile.scale).toBe(1);
        expect(measured.rawIndex.reduce((sum, item) => sum + item.estTokens, 0)).toBe(19_400);
        expect(measured.steps).toHaveLength(1);
        expect(measured.buckets.some((bucket) => bucket.id === "files")).toBe(true);
        expect(measured.buckets.some((bucket) => bucket.id === "reasoning")).toBe(true);
        expect(measured.buckets.some((bucket) => bucket.id === "skills")).toBe(true);
        expect(measured.buckets.some((bucket) => bucket.id === "agents_global")).toBe(true);
        expect(measured.buckets.some((bucket) => bucket.id === "mcp")).toBe(true);
        expect(measured.buckets.some((bucket) => bucket.id === "cm_catalog")).toBe(true);

        const geminiGlobalItem = measured.rawIndex.find(
          (item) => item.wire === "system.instruction_source" && item.cat === "agents_global",
        );
        expect(geminiGlobalItem).toBeDefined();
        expect(geminiGlobalItem?.meta).toBe(`${canonicalGeminiMd} · estimated`);
        expect(geminiGlobalItem?.title).not.toContain(dirs.profile);

        const mcpTitles = measured.rawIndex
          .filter((item) => item.wire === "system.mcp_server")
          .map((item) => item.title);
        expect(mcpTitles).toEqual(["linear", "claude-mem"]);
        expect(mcpTitles).not.toContain("disabled-mcp");
        expect(mcpTitles).not.toContain("t3-code");

        const residualBaseline = measured.rawIndex.find(
          (item) => item.partId === "measured:baseline",
        );
        expect(residualBaseline?.title).toBe("Provider baseline");
        expect(residualBaseline?.meta).toBe("measured");
        expect(residualBaseline?.estTokens).toBeGreaterThan(0);

        const carvedTools = measured.rawIndex.filter((item) => item.slot === "tools");
        expect(carvedTools.length).toBeGreaterThan(0);
        for (const tool of carvedTools) {
          expect(tool.wire).toBe("tool.schema");
          expect(tool.cat).toBe("cm_catalog");
          expect(tool.meta).toMatch(/estimated$/u);
        }

        // Leading slots strictly follow system -> tools -> messages.
        const firstToolIdx = measured.rawIndex.findIndex((item) => item.slot === "tools");
        const firstMessageIdx = measured.rawIndex.findIndex((item) => item.slot === "messages");
        expect(firstToolIdx).toBeGreaterThan(0);
        expect(firstMessageIdx).toBeGreaterThan(firstToolIdx);
        expect(
          measured.rawIndex.slice(0, firstToolIdx).every((item) => item.slot === "system"),
        ).toBe(true);
        expect(
          measured.rawIndex
            .slice(firstToolIdx, firstMessageIdx)
            .every((item) => item.slot === "tools"),
        ).toBe(true);

        // Antigravity measured mode carves only PULL_REQUEST_LINKING_INSTRUCTIONS (not USER_INPUT wrappers).
        const carvedBaselinePart = yield* service.getThreadContextPart({
          threadId: THREAD_ID,
          partId: "sys:baseline:0",
        });
        expect(carvedBaselinePart.meta).toBe("estimated");
        expect(carvedBaselinePart.text).toContain("<pull_request_linking>");
        expect(carvedBaselinePart.text).not.toContain("<t3_code_instructions>");
        expect(carvedBaselinePart.text).not.toContain("<runtime_info>");

        const carvedSkillPart = yield* service.getThreadContextPart({
          threadId: THREAD_ID,
          partId: "sys:skill:0",
        });
        expect(carvedSkillPart.title).toBe("ste");
        expect(carvedSkillPart.meta).toBe("estimated");
        expect(carvedSkillPart.text).toContain("Simplified technical Chinese");

        const carvedMcpPart = yield* service.getThreadContextPart({
          threadId: THREAD_ID,
          partId: "sys:mcp:0",
        });
        expect(carvedMcpPart.title).toBe("linear");
        expect(carvedMcpPart.meta).toBe("connected · estimated");

        const profileMcpPart = yield* service.getThreadContextPart({
          threadId: THREAD_ID,
          partId: "sys:mcp:1",
        });
        expect(profileMcpPart.title).toBe("claude-mem");
        expect(profileMcpPart.text).toBe("claude-mem (profile)");
        expect(profileMcpPart.meta).toBe("profile · estimated");

        // Updating the symlinked GEMINI.md invalidates the cache and refreshes tokens while preserving conservation.
        const updatedGeminiText = "Updated Antigravity GEMINI rules with extra guidance. ".repeat(
          60,
        );
        yield* fs.writeFileString(realGeminiMd, updatedGeminiText);
        const refreshed = yield* service.getThreadContextInsight({ threadId: THREAD_ID });
        expect(refreshed.rawIndex.reduce((sum, item) => sum + item.estTokens, 0)).toBe(19_400);
        const refreshedGeminiItem = refreshed.rawIndex.find(
          (item) => item.partId === geminiGlobalItem!.partId,
        );
        expect(refreshedGeminiItem?.estTokens).toBeGreaterThan(geminiGlobalItem!.estTokens);
        const refreshedGeminiPart = yield* service.getThreadContextPart({
          threadId: THREAD_ID,
          partId: geminiGlobalItem!.partId,
        });
        expect(refreshedGeminiPart.text).toBe(updatedGeminiText);

        const carvedToolPart = yield* service.getThreadContextPart({
          threadId: THREAD_ID,
          partId: carvedTools[0]!.partId,
        });
        expect(carvedToolPart.slot).toBe("tools");
        expect(carvedToolPart.meta).toMatch(/estimated$/u);
        expect(carvedToolPart.text).toContain("inputSchema");

        const readPart = yield* service.getThreadContextPart({
          threadId: THREAD_ID,
          partId: "step:1:tool:0:in",
        });
        expect(readPart.cat).toBe("files");
        expect(readPart.sections?.map((s) => s.id)).toEqual(["input", "output"]);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest))),
  );

  it.effect(
    "dispatches Claude and Codex measured transcripts, deduplicates transcript setup items, and preserves token conservation",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ctx-dispatch-" });
        const claudeHome = path.join(root, "claude-home");
        const codexHome = path.join(root, "codex-home");
        const workspaceRoot = path.join(root, "workspace");
        const globalRulesDir = path.join(root, "global-rules");
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });
        yield* fs.makeDirectory(globalRulesDir, { recursive: true });

        const localClaudeMd = path.join(workspaceRoot, "CLAUDE.md");
        const globalClaudeMd = path.join(globalRulesDir, "CLAUDE.md");
        const localAgentsMd = path.join(workspaceRoot, "AGENTS.md");
        yield* fs.writeFileString(localClaudeMd, "Local Claude workspace rules ".repeat(15));
        yield* fs.writeFileString(globalClaudeMd, "Global Claude user rules ".repeat(15));
        yield* fs.writeFileString(localAgentsMd, "Local Codex repo rules ".repeat(15));

        const runDriver = (input: {
          readonly driver: "claudeAgent" | "codex";
          readonly nativeId: string;
          readonly model: string;
          readonly homePath: string;
          readonly logPath: string;
          readonly logContent: string;
          readonly expectedTokens: number;
          readonly nativeMetadata: NonNullable<OrchestrationV2ProviderThread["nativeMetadata"]>;
          readonly skills: ReadonlyArray<{
            readonly name: string;
            readonly description?: string;
            readonly enabled: boolean;
          }>;
        }) =>
          Effect.gen(function* () {
            const instanceId = ProviderInstanceId.make(input.driver);
            const ptId = ProviderThreadId.make(`pt-${input.driver}`);
            const records: FixtureRecords = {
              thread: makeThread({
                providerInstanceId: instanceId,
                activeProviderThreadId: ptId,
                modelSelection: { instanceId, model: input.model },
              }),
              providerThreads: [
                makeProviderThread({
                  id: ptId,
                  driver: ProviderDriverKind.make(input.driver),
                  providerInstanceId: instanceId,
                  nativeThreadRef: {
                    driver: ProviderDriverKind.make(input.driver),
                    nativeId: input.nativeId,
                    strength: "strong",
                  },
                  nativeMetadata: input.nativeMetadata,
                  contextUsage: { usedTokens: input.expectedTokens, maxTokens: 200_000 },
                }),
              ],
              providerTurns: [],
              turnItems: [],
              messages: [],
              runs: [],
              attempts: [],
            };
            const settings: ServerSettings = {
              ...DEFAULT_SERVER_SETTINGS,
              providerInstances: {
                ...DEFAULT_SERVER_SETTINGS.providerInstances,
                [instanceId]: {
                  driver: ProviderDriverKind.make(input.driver),
                  config: { homePath: input.homePath },
                },
              },
            };
            const service = yield* ThreadContextInsightService.ThreadContextInsightService.pipe(
              Effect.provide(
                makeServiceLayer({
                  records,
                  providers: [makeServerProvider(input.driver, input.driver, input.skills)],
                  settings,
                  workspaceRoot,
                }),
              ),
            );
            const fallback = yield* service.getThreadContextInsight({ threadId: THREAD_ID });
            expect(fallback.fidelity).toBe("reconstructed");

            yield* fs.makeDirectory(path.dirname(input.logPath), { recursive: true });
            yield* fs.writeFileString(input.logPath, input.logContent);
            const measured = yield* service.getThreadContextInsight({ threadId: THREAD_ID });
            expect(measured.fidelity).toBe("measured");
            expect(measured.window.measuredTokens).toBe(input.expectedTokens);
            expect(measured.reconcile.unattributedTokens).toBe(0);
            expect(measured.reconcile.scale).toBe(1);
            expect(measured.rawIndex.reduce((sum, item) => sum + item.estTokens, 0)).toBe(
              input.expectedTokens,
            );
            return { measured, service };
          });

        // Claude: carves systemPrompt.append, non-duplicate instruction source/MCP, and T3 tools;
        // deduplicates path-matched instructions, skill_listing, and mcp_instructions_delta mentions,
        // while keeping late mid-session attachments in their original position after messages.
        const claudeResult = yield* runDriver({
          driver: "claudeAgent",
          nativeId: "claude-dispatch-1",
          model: "claude-opus-5-5",
          homePath: claudeHome,
          expectedTokens: 16_200,
          nativeMetadata: {
            instructionSources: [localClaudeMd, globalClaudeMd],
            setupSummary: {
              skills: ["extra-skill"],
              mcpServers: [
                { name: "claude-mem", status: "connected" },
                { name: "linear", status: "connected" },
              ],
            },
          },
          skills: [{ name: "ste", description: "Simplified Chinese", enabled: true }],
          logPath: path.join(
            claudeHome,
            "projects",
            claudeProjectSlug(workspaceRoot),
            "claude-dispatch-1.jsonl",
          ),
          logContent: `${[
            {
              type: "user",
              message: { role: "user", content: "Inspect workspace" },
            },
            {
              type: "assistant",
              message: {
                id: "msg_d1",
                model: "claude-opus-5-5",
                usage: { input_tokens: 15_000, output_tokens: 300 },
                content: [{ type: "text", text: "Working on it." }],
              },
            },
            {
              type: "attachment",
              attachment: {
                type: "instructions",
                files: [
                  {
                    path: `${globalRulesDir}/./CLAUDE.md`,
                    content: "Global Claude rules",
                  },
                ],
              },
            },
            {
              type: "attachment",
              attachment: {
                type: "skill_listing",
                content: "- ste: simplified chinese",
              },
            },
            {
              type: "attachment",
              attachment: {
                type: "mcp_instructions_delta",
                addedBlocks: ["## claude-mem\nUse memory tools."],
              },
            },
            {
              type: "assistant",
              message: {
                id: "msg_d2",
                model: "claude-opus-5-5",
                usage: { input_tokens: 16_000, output_tokens: 200 },
                content: [{ type: "text", text: "Done." }],
              },
            },
          ]
            .map((line) => JSON.stringify(line))
            .join("\n")}\n`,
        });

        const claudePartIds = claudeResult.measured.rawIndex.map((item) => item.partId);
        expect(claudePartIds).toContain("sys:baseline:0");
        // Global CLAUDE.md shares basename "CLAUDE.md" with local CLAUDE.md, so dedup must match by normalized path.
        expect(claudePartIds).toContain("sys:instr:0");
        expect(claudePartIds).not.toContain("sys:instr:1");
        expect(claudePartIds.some((id) => id.startsWith("sys:skill:"))).toBe(false);
        expect(
          claudeResult.measured.rawIndex
            .filter((item) => item.partId.startsWith("sys:mcp:"))
            .map((item) => item.title),
        ).toEqual(["linear"]);
        expect(claudeResult.measured.rawIndex.some((item) => item.slot === "tools")).toBe(true);
        expect(
          claudeResult.measured.rawIndex.find((item) => item.partId === "measured:baseline")?.title,
        ).toBe("Provider baseline");

        // Leading carved system -> carved tools -> messages, with late attachments kept after msg_d1.
        const claudeFirstToolIdx = claudeResult.measured.rawIndex.findIndex(
          (item) => item.slot === "tools",
        );
        const claudeFirstMsgIdx = claudeResult.measured.rawIndex.findIndex(
          (item) => item.slot === "messages",
        );
        const claudeLateSkillIdx = claudeResult.measured.rawIndex.findIndex(
          (item) => item.wire === "system.skill",
        );
        expect(claudeFirstToolIdx).toBeGreaterThan(0);
        expect(claudeFirstMsgIdx).toBeGreaterThan(claudeFirstToolIdx);
        expect(claudeLateSkillIdx).toBeGreaterThan(claudeFirstMsgIdx);

        // Claude with T3 prompt_snapshot: carves claude:system_prompt + claude:t3_instructions and suppresses sys:baseline:0.
        const claudeWithT3Snap = yield* runDriver({
          driver: "claudeAgent",
          nativeId: "claude-dispatch-snap-t3",
          model: "claude-opus-5-5",
          homePath: claudeHome,
          expectedTokens: 16_200,
          nativeMetadata: {},
          skills: [],
          logPath: path.join(
            claudeHome,
            "projects",
            claudeProjectSlug(workspaceRoot),
            "claude-dispatch-snap-t3.jsonl",
          ),
          logContent: `${[
            {
              uuid: "snap-t3-1",
              parentUuid: null,
              type: "attachment",
              attachment: {
                type: "prompt_snapshot",
                systemPrompt: [
                  "You are Claude Code. ".repeat(30),
                  "__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__",
                  "<runtime_info>T3 Code runtime</runtime_info>\n## T3 Code\nOrchestration guidance. ".repeat(
                    20,
                  ),
                ],
              },
            },
            {
              uuid: "snap-t3-u1",
              parentUuid: "snap-t3-1",
              type: "user",
              message: { role: "user", content: "Inspect workspace" },
            },
            {
              uuid: "snap-t3-a1",
              parentUuid: "snap-t3-u1",
              type: "assistant",
              message: {
                id: "msg_snap_t3",
                model: "claude-opus-5-5",
                usage: { input_tokens: 16_000, output_tokens: 200 },
                content: [{ type: "text", text: "Done." }],
              },
            },
          ]
            .map((line) => JSON.stringify(line))
            .join("\n")}\n`,
        });
        const claudeT3SnapIds = claudeWithT3Snap.measured.rawIndex.map((item) => item.partId);
        expect(claudeT3SnapIds).toContain("claude:system_prompt");
        expect(claudeT3SnapIds).toContain("claude:t3_instructions");
        expect(claudeT3SnapIds).not.toContain("sys:baseline:0");
        expect(
          claudeWithT3Snap.measured.rawIndex.find((item) => item.partId === "claude:system_prompt"),
        ).toMatchObject({
          wire: "system.base_instructions",
          meta: "prompt_snapshot · estimated",
        });
        expect(
          claudeWithT3Snap.measured.rawIndex.find(
            (item) => item.partId === "claude:t3_instructions",
          ),
        ).toMatchObject({
          wire: "system.prompt",
          meta: "prompt_snapshot · estimated",
        });

        // Claude CLI without T3 segment: carves only claude:system_prompt, suppresses sys:baseline:0 without fabricating T3 instructions.
        const claudeCliSnap = yield* runDriver({
          driver: "claudeAgent",
          nativeId: "claude-dispatch-snap-cli",
          model: "claude-opus-5-5",
          homePath: claudeHome,
          expectedTokens: 16_200,
          nativeMetadata: {},
          skills: [],
          logPath: path.join(
            claudeHome,
            "projects",
            claudeProjectSlug(workspaceRoot),
            "claude-dispatch-snap-cli.jsonl",
          ),
          logContent: `${[
            {
              uuid: "snap-cli-1",
              parentUuid: null,
              type: "attachment",
              attachment: {
                type: "prompt_snapshot",
                systemPrompt: ["You are standalone Claude Code CLI. ".repeat(30)],
              },
            },
            {
              uuid: "snap-cli-u1",
              parentUuid: "snap-cli-1",
              type: "user",
              message: { role: "user", content: "Inspect workspace" },
            },
            {
              uuid: "snap-cli-a1",
              parentUuid: "snap-cli-u1",
              type: "assistant",
              message: {
                id: "msg_snap_cli",
                model: "claude-opus-5-5",
                usage: { input_tokens: 16_000, output_tokens: 200 },
                content: [{ type: "text", text: "Done." }],
              },
            },
          ]
            .map((line) => JSON.stringify(line))
            .join("\n")}\n`,
        });
        const claudeCliSnapIds = claudeCliSnap.measured.rawIndex.map((item) => item.partId);
        expect(claudeCliSnapIds).toContain("claude:system_prompt");
        expect(claudeCliSnapIds).not.toContain("claude:t3_instructions");
        expect(claudeCliSnapIds).not.toContain("sys:baseline:0");
        expect(
          claudeCliSnap.measured.rawIndex.find((item) => item.partId === "claude:system_prompt"),
        ).toMatchObject({
          wire: "system.prompt",
          meta: "prompt_snapshot · estimated",
        });

        // Codex: native developer/AGENTS.md/skills_instructions suppress duplicate carving,
        // while T3 tools and non-duplicate MCP servers are carved from measured:baseline.
        const codexResult = yield* runDriver({
          driver: "codex",
          nativeId: "01a21158-c9a8-7df2-9151-750a822e8999",
          model: "gpt-6.2-sol",
          homePath: codexHome,
          expectedTokens: 12_250,
          nativeMetadata: {
            instructionSources: [localAgentsMd],
            setupSummary: {
              mcpServers: [{ name: "linear", status: "connected" }],
            },
          },
          skills: [{ name: "codex-skill", description: "Repo workflow", enabled: true }],
          logPath: path.join(
            codexHome,
            "sessions",
            "2026",
            "12",
            "13",
            "rollout-2026-12-13T10-00-00-01a21158-c9a8-7df2-9151-750a822e8999.jsonl",
          ),
          logContent: `${[
            {
              type: "session_meta",
              payload: {
                base_instructions: {
                  text: "You are Codex, an autonomous software engineering agent. ".repeat(25),
                },
              },
            },
            {
              type: "response_item",
              payload: {
                type: "message",
                role: "developer",
                content: [
                  {
                    type: "input_text",
                    text: "<t3_code_instructions>Rules</t3_code_instructions>",
                  },
                ],
              },
            },
            {
              type: "response_item",
              payload: {
                type: "message",
                role: "user",
                content: [
                  { type: "input_text", text: "# AGENTS.md instructions for /workspace\nRules" },
                ],
              },
            },
            {
              type: "response_item",
              payload: {
                type: "message",
                role: "user",
                content: [
                  {
                    type: "input_text",
                    text: "<skills_instructions>\n- codex-skill\n</skills_instructions>",
                  },
                ],
              },
            },
            {
              type: "response_item",
              payload: {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: "Fix the bug" }],
              },
            },
            {
              type: "token_usage_record",
              payload: {
                response_id: "resp_d1",
                usage: { input_tokens: 12_000, output_tokens: 250 },
              },
            },
          ]
            .map((line) => JSON.stringify(line))
            .join("\n")}\n`,
        });

        const codexPartIds = codexResult.measured.rawIndex.map((item) => item.partId);
        expect(codexPartIds).toContain("codex:base_instructions");
        expect(
          codexResult.measured.rawIndex.find((item) => item.partId === "codex:base_instructions"),
        ).toMatchObject({
          wire: "system.base_instructions",
          cat: "baseline",
          title: "Codex base instructions",
          meta: "session_meta · estimated",
        });
        expect(codexResult.measured.rawIndex.some((item) => item.wire === "system.prompt")).toBe(
          true,
        );
        expect(
          codexResult.measured.rawIndex.some((item) => item.wire === "system.instruction_source"),
        ).toBe(true);
        expect(codexResult.measured.rawIndex.some((item) => item.wire === "system.skill")).toBe(
          true,
        );
        expect(codexPartIds).not.toContain("sys:baseline:0");
        expect(codexPartIds.some((id) => id.startsWith("sys:instr:"))).toBe(false);
        expect(codexPartIds.some((id) => id.startsWith("sys:skill:"))).toBe(false);
        expect(
          codexResult.measured.rawIndex
            .filter((item) => item.partId.startsWith("sys:mcp:"))
            .map((item) => item.title),
        ).toEqual(["linear"]);
        expect(codexResult.measured.rawIndex.some((item) => item.slot === "tools")).toBe(true);
        expect(
          codexResult.measured.rawIndex.find((item) => item.partId === "measured:baseline")?.title,
        ).toBe("Provider baseline");

        // Leading native system items stay before carved tools, which precede messages.
        const codexFirstToolIdx = codexResult.measured.rawIndex.findIndex(
          (item) => item.slot === "tools",
        );
        const codexFirstMsgIdx = codexResult.measured.rawIndex.findIndex(
          (item) => item.slot === "messages",
        );
        expect(codexFirstToolIdx).toBeGreaterThan(0);
        expect(codexFirstMsgIdx).toBeGreaterThan(codexFirstToolIdx);
        expect(
          codexResult.measured.rawIndex
            .slice(0, codexFirstToolIdx)
            .every((item) => item.slot === "system"),
        ).toBe(true);
        expect(
          codexResult.measured.rawIndex
            .slice(codexFirstToolIdx, codexFirstMsgIdx)
            .every((item) => item.slot === "tools"),
        ).toBe(true);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest))),
  );

  it.effect(
    "scales carved baseline candidates on budget overflow and skips carving when measured baseline is zero",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const digest = yield* Digest.Digest;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ctx-carve-edge-" });
        const rulesDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ctx-carve-rules-" });
        const bigRulesFile = path.join(rulesDir, "AGENTS.md");
        yield* fs.writeFileString(bigRulesFile, "Detailed repository rules.\n".repeat(120));

        const instanceId = ProviderInstanceId.make("antigravity");
        const dirs = yield* resolveAntigravityInstanceDirectories(stateDir, instanceId).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.provideService(Path.Path, path),
        );

        const runEdge = (input: {
          readonly nativeId: string;
          readonly userContent: string;
          readonly inputTokens: number;
          readonly outputTokens: number;
        }) =>
          Effect.gen(function* () {
            const ptId = ProviderThreadId.make(`pt-${input.nativeId}`);
            const logFile = path.join(
              dirs.profile,
              "antigravity-acp",
              "brain",
              input.nativeId,
              ".system_generated",
              "logs",
              "transcript_full.jsonl",
            );
            yield* fs.makeDirectory(path.dirname(logFile), { recursive: true });
            yield* fs.writeFileString(
              logFile,
              `${[
                {
                  step_index: 0,
                  type: "USER_INPUT",
                  status: "DONE",
                  created_at: "2026-12-14T08:00:00Z",
                  content: input.userContent,
                },
                {
                  step_index: 1,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  created_at: "2026-12-14T08:00:05Z",
                  model: "gemini-4-neon",
                  input_tokens: input.inputTokens,
                  cache_read_tokens: 0,
                  output_tokens: input.outputTokens,
                  content: "OK",
                },
              ]
                .map((line) => JSON.stringify(line))
                .join("\n")}\n`,
            );

            const records: FixtureRecords = {
              thread: makeThread({
                providerInstanceId: instanceId,
                activeProviderThreadId: ptId,
                modelSelection: { instanceId, model: "gemini-4-neon" },
              }),
              providerThreads: [
                makeProviderThread({
                  id: ptId,
                  driver: ProviderDriverKind.make("antigravity"),
                  providerInstanceId: instanceId,
                  nativeThreadRef: {
                    driver: ProviderDriverKind.make("antigravity"),
                    nativeId: input.nativeId,
                    strength: "strong",
                  },
                  nativeMetadata: {
                    instructionSources: [bigRulesFile],
                    setupSummary: { mcpServers: [{ name: "linear", status: "connected" }] },
                  },
                }),
              ],
              providerTurns: [],
              turnItems: [],
              messages: [],
              runs: [],
              attempts: [],
            };

            const service = yield* ThreadContextInsightService.ThreadContextInsightService.pipe(
              Effect.provide(
                makeServiceLayer({
                  records,
                  providers: [
                    makeServerProvider("antigravity", "antigravity", [
                      { name: "ste", description: "Chinese style", enabled: true },
                    ]),
                  ],
                  stateDir,
                }),
              ),
            );
            return yield* service.getThreadContextInsight({ threadId: THREAD_ID });
          });

        // 1. Overflow: candidateSum >> baselineBudget (199) -> proportional Hamilton split, drop measured:baseline.
        const overflow = yield* runEdge({
          nativeId: "agy-carve-overflow-1",
          userContent: "Hi",
          inputTokens: 200,
          outputTokens: 50,
        });
        expect(overflow.fidelity).toBe("measured");
        expect(overflow.window.measuredTokens).toBe(250);
        expect(overflow.reconcile.unattributedTokens).toBe(0);
        expect(overflow.reconcile.scale).toBe(1);
        expect(overflow.rawIndex.reduce((sum, item) => sum + item.estTokens, 0)).toBe(250);
        expect(overflow.rawIndex.some((item) => item.partId === "measured:baseline")).toBe(false);
        const carvedOverflowParts = overflow.rawIndex.filter(
          (item) => item.partId.startsWith("sys:") || item.partId.startsWith("tool:t3:"),
        );
        expect(carvedOverflowParts.length).toBeGreaterThan(0);
        for (const part of carvedOverflowParts) {
          expect(part.estTokens).toBeGreaterThan(0);
          expect(part.meta).toMatch(/estimated$/u);
        }

        // 2. Zero baseline: huge initial USER_INPUT exceeds promptTokens -> no measured:baseline, no fabricated parts.
        const zeroBaseline = yield* runEdge({
          nativeId: "agy-carve-zero-1",
          userContent: "word ".repeat(500),
          inputTokens: 100,
          outputTokens: 50,
        });
        expect(zeroBaseline.fidelity).toBe("measured");
        expect(zeroBaseline.window.measuredTokens).toBe(150);
        expect(zeroBaseline.reconcile.unattributedTokens).toBe(0);
        expect(zeroBaseline.reconcile.scale).toBe(1);
        expect(zeroBaseline.rawIndex.reduce((sum, item) => sum + item.estTokens, 0)).toBe(150);
        expect(zeroBaseline.rawIndex.some((item) => item.partId === "measured:baseline")).toBe(
          false,
        );
        expect(
          zeroBaseline.rawIndex.some(
            (item) => item.partId.startsWith("sys:") || item.partId.startsWith("tool:t3:"),
          ),
        ).toBe(false);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest))),
  );
});
