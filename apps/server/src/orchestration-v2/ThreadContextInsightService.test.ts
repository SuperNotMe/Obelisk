import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  type ServerProvider,
  type ServerSettings,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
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
    "serves measured Antigravity insight from native transcript_full.jsonl and falls back to reconstructed when absent",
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
              providers: [makeServerProvider("antigravity", "antigravity")],
              stateDir,
            }),
          ),
        );

        // Before transcript exists, service falls back to reconstructed estimation path.
        const fallback = yield* service.getThreadContextInsight({ threadId: THREAD_ID });
        expect(fallback.fidelity).toBe("reconstructed");
        expect(fallback.window.measuredTokens).toBe(25_000);

        // Seed transcript_full.jsonl at the resolved provider profile path.
        const dirs = yield* resolveAntigravityInstanceDirectories(stateDir, instanceId).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.provideService(Path.Path, path),
        );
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
        expect(measured.steps).toHaveLength(1);
        expect(measured.buckets.some((bucket) => bucket.id === "files")).toBe(true);
        expect(measured.buckets.some((bucket) => bucket.id === "reasoning")).toBe(true);

        const readPart = yield* service.getThreadContextPart({
          threadId: THREAD_ID,
          partId: "step:1:tool:0:in",
        });
        expect(readPart.cat).toBe("files");
        expect(readPart.sections?.map((s) => s.id)).toEqual(["input", "output"]);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest))),
  );

  it.effect(
    "dispatches Claude and Codex measured transcripts by driver and falls back to reconstructed when missing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ctx-dispatch-" });
        const claudeHome = path.join(root, "claude-home");
        const codexHome = path.join(root, "codex-home");
        const workspaceRoot = path.join(root, "workspace");
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });

        const checkDriver = (input: {
          readonly driver: "claudeAgent" | "codex";
          readonly nativeId: string;
          readonly model: string;
          readonly homePath: string;
          readonly logPath: string;
          readonly logContent: string;
          readonly expectedTokens: number;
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
                  providers: [makeServerProvider(input.driver, input.driver)],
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
          });

        yield* checkDriver({
          driver: "claudeAgent",
          nativeId: "claude-dispatch-1",
          model: "claude-opus-5-5",
          homePath: claudeHome,
          expectedTokens: 10_300,
          logPath: path.join(
            claudeHome,
            "projects",
            claudeProjectSlug(workspaceRoot),
            "claude-dispatch-1.jsonl",
          ),
          logContent: `${JSON.stringify({
            type: "assistant",
            message: {
              id: "msg_d1",
              model: "claude-opus-5-5",
              usage: { input_tokens: 10_000, output_tokens: 300 },
              content: [{ type: "text", text: "OK" }],
            },
          })}\n`,
        });

        yield* checkDriver({
          driver: "codex",
          nativeId: "01a21158-c9a8-7df2-9151-750a822e8999",
          model: "gpt-6.2-sol",
          homePath: codexHome,
          expectedTokens: 12_250,
          logPath: path.join(
            codexHome,
            "sessions",
            "2026",
            "12",
            "13",
            "rollout-2026-12-13T10-00-00-01a21158-c9a8-7df2-9151-750a822e8999.jsonl",
          ),
          logContent: `${JSON.stringify({
            type: "token_usage_record",
            payload: {
              response_id: "resp_d1",
              usage: { input_tokens: 12_000, output_tokens: 250 },
            },
          })}\n`,
        });
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest))),
  );
});
