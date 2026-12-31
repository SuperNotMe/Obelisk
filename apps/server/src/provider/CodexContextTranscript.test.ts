import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  classifyCodexToolCategory,
  makeCodexContextTranscriptReader,
} from "./CodexContextTranscript.ts";

const THREAD_ID = "01a21158-c9a8-7df2-9151-750a822e8953";

describe("CodexContextTranscript", () => {
  it("maps Codex tool names to existing context categories", () => {
    expect(classifyCodexToolCategory("exec")).toBe("shell");
    expect(classifyCodexToolCategory("exec_command")).toBe("shell");
    expect(classifyCodexToolCategory("apply_patch")).toBe("files");
    expect(classifyCodexToolCategory("spawn_agent")).toBe("agents");
    expect(classifyCodexToolCategory("update_plan")).toBe("notices");
    expect(classifyCodexToolCategory("mcp__docs__query")).toBe("codemode");
  });

  it.effect(
    "parses replacement_history compaction, classifies Setup buckets, aligns token_usage_record ahead of delayed token_count, pairs tools, and appends incrementally",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const codexHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-ctx-" });
        const dayDir = path.join(codexHome, "sessions", "2026", "12", "14");
        const filePath = path.join(dayDir, `rollout-2026-12-14T08-00-00-${THREAD_ID}.jsonl`);
        yield* fs.makeDirectory(dayDir, { recursive: true });

        const smallPngB64 = Buffer.alloc(7_500, 2).toString("base64");
        const encryptedCompactionB64 = Buffer.alloc(3_800, 3).toString("base64");
        const initialLines = [
          {
            type: "session_meta",
            timestamp: "2026-12-14T07:59:59Z",
            payload: { base_instructions: "Stale base instructions" },
          },
          {
            type: "session_meta",
            timestamp: "2026-12-14T08:00:00Z",
            payload: {
              base_instructions: { text: "You are Codex, an autonomous coding agent." },
            },
          },
          {
            type: "turn_context",
            timestamp: "2026-12-14T08:00:00Z",
            payload: { model: "gpt-6.2-sol" },
          },
          {
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "Old message before compaction" }],
            },
          },
          {
            type: "token_usage_record",
            timestamp: "2026-12-14T08:00:05Z",
            payload: {
              response_id: "resp_old",
              usage: { input_tokens: 50_000, cached_input_tokens: 0, output_tokens: 400 },
            },
          },
          // Modern Codex compaction: empty `message`, content carried in `replacement_history`.
          {
            type: "compacted",
            timestamp: "2026-12-14T08:05:00Z",
            payload: {
              message: "",
              replacement_history: [
                {
                  type: "message",
                  role: "user",
                  content: [{ type: "input_text", text: "Retained user goal from earlier turn." }],
                },
                {
                  type: "message",
                  role: "developer",
                  content: [{ type: "input_text", text: "You are ChatGPT, an agent." }],
                },
                {
                  type: "message",
                  role: "developer",
                  content: [
                    {
                      type: "input_text",
                      text: "<skills_instructions>\n- ste skill\n</skills_instructions>",
                    },
                  ],
                },
                {
                  type: "message",
                  role: "user",
                  content: [
                    { type: "input_text", text: "# AGENTS.md instructions for /repo\nRules." },
                  ],
                },
                {
                  type: "compaction",
                  encrypted_content: encryptedCompactionB64,
                },
              ],
            },
          },
          {
            type: "response_item",
            payload: {
              type: "message",
              role: "developer",
              content: [{ type: "input_text", text: "Hook reminder notice" }],
            },
          },
          {
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [
                { type: "input_text", text: "Check tests and screenshot" },
                {
                  type: "input_image",
                  image_url: `data:image/png;base64,${smallPngB64}`,
                },
              ],
            },
          },
          {
            type: "response_item",
            payload: {
              type: "reasoning",
              summary: [{ text: "Running test suite first." }],
              encrypted_content: "opaque-encrypted-blob",
            },
          },
          {
            type: "response_item",
            payload: {
              type: "custom_tool_call",
              call_id: "call_1",
              name: "exec",
              input: JSON.stringify({ cmd: "pnpm test" }),
            },
          },
          {
            type: "token_usage_record",
            timestamp: "2026-12-14T08:05:10Z",
            payload: {
              response_id: "resp_1",
              usage: {
                input_tokens: 15_000,
                cached_input_tokens: 5_000,
                output_tokens: 500,
                reasoning_output_tokens: 300,
              },
            },
          },
          // Tool output written BEFORE delayed event_msg:token_count for resp_1.
          {
            type: "response_item",
            payload: {
              type: "custom_tool_call_output",
              call_id: "call_1",
              output: "PASS src/app.test.ts\n".repeat(40),
            },
          },
          {
            type: "event_msg",
            timestamp: "2026-12-14T08:05:11Z",
            payload: {
              type: "token_count",
              info: {
                last_token_usage: {
                  input_tokens: 15_000,
                  cached_input_tokens: 5_000,
                  output_tokens: 500,
                  reasoning_output_tokens: 300,
                },
                total_token_usage: { input_tokens: 65_000, output_tokens: 900 },
              },
            },
          },
          {
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "All tests are green." }],
            },
          },
          {
            type: "token_usage_record",
            timestamp: "2026-12-14T08:05:20Z",
            payload: {
              response_id: "resp_2",
              usage: {
                input_tokens: 16_200,
                cached_input_tokens: 14_800,
                output_tokens: 200,
                reasoning_output_tokens: 50,
              },
            },
          },
        ];

        yield* fs.writeFileString(
          filePath,
          `${initialLines.map((line) => JSON.stringify(line)).join("\n")}\n`,
        );

        const reader = makeCodexContextTranscriptReader();
        const createdAtMs = Date.parse("2026-12-14T08:00:00Z");
        const first = yield* reader.read({ codexHome, threadId: THREAD_ID, createdAtMs });
        expect(first).toBeDefined();
        expect(first!.hasCompactionBoundary).toBe(true);
        expect(first!.measuredTokens).toBe(16_400);
        // resp_1 (tool call) + resp_2 (final answer) aggregate into 1 turn-level step.
        expect(first!.steps).toHaveLength(1);
        expect(first!.steps[0]?.afterCompaction).toBe(true);
        expect(first!.steps[0]?.promptTokens).toBe(16_200);
        expect(first!.mediaImageCount).toBe(1);
        expect(first!.mediaTotalBytes).toBe(7_500);
        expect(first!.parts.reduce((sum, part) => sum + part.estTokens, 0)).toBe(16_400);
        expect(first!.parts.some((part) => part.partId === "codex:base_instructions")).toBe(false);
        expect(first!.baselineSetupParts).toEqual([
          {
            partId: "codex:base_instructions",
            slot: "system",
            wire: "system.base_instructions",
            role: "system",
            cat: "baseline",
            title: "Codex base instructions",
            text: "You are Codex, an autonomous coding agent.",
            chars: "You are Codex, an autonomous coding agent.".length,
            estTokens: expect.any(Number),
            meta: "session_meta",
          },
        ]);
        expect(first!.baselineSetupParts?.[0]?.estTokens).toBeGreaterThan(0);

        const compactionPart = first!.parts.find((part) => part.cat === "compaction");
        expect(compactionPart?.estTokens).toBeGreaterThan(0);
        expect(first!.parts.some((part) => part.cat === "skills")).toBe(true);
        expect(first!.parts.some((part) => part.cat === "agents_local")).toBe(true);
        expect(first!.parts.some((part) => part.cat === "notices")).toBe(true);
        expect(
          first!.parts.some((part) => part.cat === "shell" && part.sections?.length === 2),
        ).toBe(true);
        expect(first!.parts.some((part) => part.cat === "reasoning")).toBe(true);

        // Incremental append adds Turn 2.
        const appended = `${[
          {
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "One more check" }],
            },
          },
          {
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Checked." }],
            },
          },
          {
            type: "token_usage_record",
            timestamp: "2026-12-14T08:06:00Z",
            payload: {
              response_id: "resp_3",
              usage: {
                input_tokens: 16_500,
                cached_input_tokens: 16_000,
                output_tokens: 100,
                reasoning_output_tokens: 0,
              },
            },
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n")}\n`;
        yield* fs.writeFileString(filePath, appended, { flag: "a" });

        const grown = yield* reader.read({ codexHome, threadId: THREAD_ID, createdAtMs });
        expect(grown?.measuredTokens).toBe(16_600);
        expect(grown?.steps).toHaveLength(2);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("deduplicates legacy token_count events and rejects symlinked rollouts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-legacy-" });
      const codexHome = path.join(root, "codex");
      const dayDir = path.join(codexHome, "sessions", "2026", "03", "24");
      yield* fs.makeDirectory(dayDir, { recursive: true });

      const legacyId = "019d1f4e-f495-7f53-bbd0-3ef57195ce74";
      const legacyPath = path.join(dayDir, `rollout-2026-03-24T18-00-00-${legacyId}.jsonl`);
      const lines = [
        {
          type: "session_meta",
          payload: { base_instructions: "Legacy string Codex base instructions." },
        },
        { type: "turn_context", payload: { model: "gpt-5.4" } },
        {
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Hi" }] },
        },
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Hello" }],
          },
        },
        {
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 10_000,
                cached_input_tokens: 4_000,
                output_tokens: 120,
              },
              total_token_usage: { input_tokens: 10_000, output_tokens: 120 },
            },
          },
        },
        {
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 10_000,
                cached_input_tokens: 4_000,
                output_tokens: 120,
              },
              total_token_usage: { input_tokens: 10_000, output_tokens: 120 },
            },
          },
        },
      ];
      yield* fs.writeFileString(
        legacyPath,
        `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
      );

      const outside = path.join(root, "outside.jsonl");
      yield* fs.writeFileString(outside, `${JSON.stringify(lines[3])}\n`);
      yield* fs.symlink(outside, path.join(dayDir, "rollout-2026-03-24T19-00-00-linked-id.jsonl"));

      const reader = makeCodexContextTranscriptReader();
      const result = yield* reader.read({ codexHome, threadId: legacyId });
      expect(result).toBeDefined();
      expect(result!.steps).toHaveLength(1);
      expect(result!.measuredTokens).toBe(10_120);
      expect(result!.baselineSetupParts).toHaveLength(1);
      expect(result!.baselineSetupParts?.[0]).toMatchObject({
        partId: "codex:base_instructions",
        wire: "system.base_instructions",
        text: "Legacy string Codex base instructions.",
        meta: "session_meta",
      });
      expect(yield* reader.read({ codexHome, threadId: "linked-id" })).toBeUndefined();
      expect(yield* reader.read({ codexHome, threadId: "../outside" })).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "omits session_meta base_instructions from baselineSetupParts when the active window already contains the identical developer prompt",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const codexHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-dedup-" });
        const dayDir = path.join(codexHome, "sessions", "2026", "12", "31");
        yield* fs.makeDirectory(dayDir, { recursive: true });

        const baseInstructions = "You are Codex, an agent based on GPT-6.\n\n# Personality\nClear.";
        const threadId = "01a2cb6b-0ba7-7ac3-b4e7-ed0725e8715f";
        const filePath = path.join(dayDir, `rollout-2026-12-31T01-25-19-${threadId}.jsonl`);
        const initialLines = [
          {
            type: "session_meta",
            timestamp: "2026-12-31T09:25:19Z",
            payload: { base_instructions: { text: baseInstructions } },
          },
          {
            type: "turn_context",
            timestamp: "2026-12-31T09:25:19Z",
            payload: { model: "gpt-6.3-astra" },
          },
          {
            type: "response_item",
            payload: {
              type: "message",
              role: "developer",
              content: [{ type: "input_text", text: baseInstructions }],
            },
          },
          {
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "Review P1 fixes" }],
            },
          },
          {
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Done." }],
            },
          },
          {
            type: "event_msg",
            timestamp: "2026-12-31T09:25:30Z",
            payload: {
              type: "token_count",
              info: {
                last_token_usage: {
                  input_tokens: 10_000,
                  cached_input_tokens: 0,
                  output_tokens: 50,
                },
                total_token_usage: { input_tokens: 10_000, output_tokens: 50 },
              },
            },
          },
        ];

        yield* fs.writeFileString(
          filePath,
          `${initialLines.map((line) => JSON.stringify(line)).join("\n")}\n`,
        );

        const reader = makeCodexContextTranscriptReader();
        const createdAtMs = Date.parse("2026-12-31T09:25:19Z");
        const beforeCompaction = yield* reader.read({ codexHome, threadId, createdAtMs });
        expect(beforeCompaction).toBeDefined();
        expect(beforeCompaction!.baselineSetupParts).toBeUndefined();
        expect(
          beforeCompaction!.parts.filter((part) => part.wire === "system.prompt"),
        ).toHaveLength(1);

        // After compaction without re-injecting base_instructions into replacement_history,
        // session_meta fallback is retained.
        const compactedWithoutBase = `${[
          {
            type: "compacted",
            timestamp: "2026-12-31T09:26:00Z",
            payload: { message: "Compacted summary.", replacement_history: [] },
          },
          {
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "Continue" }],
            },
          },
          {
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Continuing." }],
            },
          },
          {
            type: "event_msg",
            timestamp: "2026-12-31T09:26:10Z",
            payload: {
              type: "token_count",
              info: {
                last_token_usage: {
                  input_tokens: 6_000,
                  cached_input_tokens: 0,
                  output_tokens: 40,
                },
                total_token_usage: { input_tokens: 16_000, output_tokens: 90 },
              },
            },
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n")}\n`;
        yield* fs.writeFileString(filePath, compactedWithoutBase, { flag: "a" });

        const afterCompactionWithoutBase = yield* reader.read({ codexHome, threadId, createdAtMs });
        expect(afterCompactionWithoutBase?.baselineSetupParts).toHaveLength(1);
        expect(afterCompactionWithoutBase?.baselineSetupParts?.[0]?.partId).toBe(
          "codex:base_instructions",
        );

        // After compaction that DOES re-inject the identical developer base prompt,
        // session_meta fallback is omitted again.
        const compactedWithBase = `${[
          {
            type: "compacted",
            timestamp: "2026-12-31T09:27:00Z",
            payload: {
              message: "",
              replacement_history: [
                {
                  type: "message",
                  role: "developer",
                  content: [{ type: "input_text", text: baseInstructions }],
                },
              ],
            },
          },
          {
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "Final check" }],
            },
          },
          {
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "All clear." }],
            },
          },
          {
            type: "event_msg",
            timestamp: "2026-12-31T09:27:10Z",
            payload: {
              type: "token_count",
              info: {
                last_token_usage: {
                  input_tokens: 7_000,
                  cached_input_tokens: 0,
                  output_tokens: 30,
                },
                total_token_usage: { input_tokens: 23_000, output_tokens: 120 },
              },
            },
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n")}\n`;
        yield* fs.writeFileString(filePath, compactedWithBase, { flag: "a" });

        const afterCompactionWithBase = yield* reader.read({ codexHome, threadId, createdAtMs });
        expect(afterCompactionWithBase?.baselineSetupParts).toBeUndefined();
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
