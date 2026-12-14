import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  classifyClaudeToolCategory,
  claudeProjectSlug,
  makeClaudeContextTranscriptReader,
} from "./ClaudeContextTranscript.ts";

const SESSION_ID = "claude-session-1";

describe("ClaudeContextTranscript", () => {
  it("computes Claude project slugs and maps tool categories", () => {
    expect(claudeProjectSlug("/Users/ada/work/t3_code")).toBe("-Users-ada-work-t3-code");
    expect(classifyClaudeToolCategory("Bash")).toBe("shell");
    expect(classifyClaudeToolCategory("Read")).toBe("files");
    expect(classifyClaudeToolCategory("Edit")).toBe("files");
    expect(classifyClaudeToolCategory("Agent")).toBe("agents");
    expect(classifyClaudeToolCategory("TodoWrite")).toBe("notices");
    expect(classifyClaudeToolCategory("mcp__docs__search")).toBe("codemode");
  });

  it.effect(
    "deduplicates split messages, drops abandoned parentUuid branches, classifies Setup attachments, handles images/compaction, and appends incrementally",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-ctx-" });
        const fakeCwd = "/Users/tester/proj";
        const projectDir = path.join(configDir, "projects", claudeProjectSlug(fakeCwd));
        const filePath = path.join(projectDir, `${SESSION_ID}.jsonl`);
        yield* fs.makeDirectory(projectDir, { recursive: true });

        const smallPngB64 = Buffer.alloc(9_000, 1).toString("base64");
        const initialLines = [
          // Pre-compaction messages.
          {
            uuid: "u-pre",
            parentUuid: null,
            type: "user",
            timestamp: "2026-12-14T08:00:00Z",
            message: { role: "user", content: "Old prompt before compaction" },
          },
          {
            uuid: "a-pre",
            parentUuid: "u-pre",
            type: "assistant",
            timestamp: "2026-12-14T08:00:02Z",
            message: {
              id: "msg_old",
              model: "claude-opus-5-5",
              usage: { input_tokens: 40_000, output_tokens: 500 },
              content: [{ type: "text", text: "Old reply" }],
            },
          },
          // Compaction boundary + summary user message.
          {
            uuid: "cb-1",
            parentUuid: null,
            logicalParentUuid: "a-pre",
            type: "system",
            subtype: "compact_boundary",
            timestamp: "2026-12-14T08:05:00Z",
            compactMetadata: { trigger: "auto", preTokens: 40_500, postTokens: 10_000 },
          },
          {
            uuid: "cs-1",
            parentUuid: "cb-1",
            type: "user",
            isCompactSummary: true,
            timestamp: "2026-12-14T08:05:01Z",
            message: { role: "user", content: "Compacted summary text. ".repeat(40) },
          },
          // Abandoned branch off cs-1 (must be excluded by parentUuid backtracking).
          {
            uuid: "a-abandoned",
            parentUuid: "cs-1",
            type: "assistant",
            timestamp: "2026-12-14T08:05:01Z",
            message: {
              id: "msg_abandoned",
              model: "claude-opus-5-5",
              usage: { input_tokens: 77_777, output_tokens: 777 },
              content: [{ type: "text", text: "Abandoned rollback attempt" }],
            },
          },
          // Setup attachments mapped into setup buckets (agents_global, agents_local, skills, mcp, baseline) + notice.
          {
            uuid: "att-instr",
            parentUuid: "cs-1",
            type: "attachment",
            timestamp: "2026-12-14T08:05:02Z",
            attachment: {
              type: "instructions",
              files: [
                { path: path.join(configDir, "CLAUDE.md"), content: "Global rules text" },
                { path: `${fakeCwd}/AGENTS.md`, content: "Local repo rules text" },
              ],
            },
          },
          {
            uuid: "att-skills",
            parentUuid: "att-instr",
            type: "attachment",
            timestamp: "2026-12-14T08:05:02Z",
            attachment: { type: "skill_listing", content: "- ste: simplified chinese" },
          },
          {
            uuid: "att-mcp",
            parentUuid: "att-skills",
            type: "attachment",
            timestamp: "2026-12-14T08:05:02Z",
            attachment: { type: "mcp_instructions_delta", addedBlocks: ["## claude-mem"] },
          },
          {
            uuid: "att-tools",
            parentUuid: "att-mcp",
            type: "attachment",
            timestamp: "2026-12-14T08:05:02Z",
            attachment: { type: "deferred_tools_delta", addedLines: ["CronCreate"] },
          },
          {
            uuid: "att-notice",
            parentUuid: "att-tools",
            type: "attachment",
            timestamp: "2026-12-14T08:05:02Z",
            attachment: { type: "queued_command", prompt: "Hook notice reminder" },
          },
          {
            uuid: "att-snap",
            parentUuid: "att-notice",
            type: "attachment",
            timestamp: "2026-12-14T08:05:02Z",
            attachment: { type: "prompt_snapshot", systemPrompt: "HUGE".repeat(5_000) },
          },
          // Non-display system record sitting in the middle of the parentUuid chain must not break backtracking.
          {
            uuid: "sys-hook-summary",
            parentUuid: "att-snap",
            type: "system",
            subtype: "stop_hook_summary",
            timestamp: "2026-12-14T08:05:03Z",
          },
          // Sidechain record (must be ignored).
          {
            uuid: "a-side",
            parentUuid: "sys-hook-summary",
            type: "assistant",
            isSidechain: true,
            timestamp: "2026-12-14T08:05:03Z",
            message: {
              id: "msg_sidechain",
              model: "claude-opus-5-5",
              usage: { input_tokens: 99_999, output_tokens: 999 },
              content: [{ type: "text", text: "Subagent text" }],
            },
          },
          // Request 1 split across three rows with interleaved tool_result.
          {
            uuid: "a-1a",
            parentUuid: "sys-hook-summary",
            type: "assistant",
            timestamp: "2026-12-14T08:05:10Z",
            message: {
              id: "msg_1",
              model: "claude-opus-5-5",
              usage: {
                input_tokens: 1_000,
                cache_creation_input_tokens: 2_000,
                cache_read_input_tokens: 7_000,
                output_tokens: 400,
              },
              content: [{ type: "thinking", thinking: "Inspecting files." }],
            },
          },
          {
            uuid: "a-1b",
            parentUuid: "a-1a",
            type: "assistant",
            timestamp: "2026-12-14T08:05:10Z",
            message: {
              id: "msg_1",
              model: "claude-opus-5-5",
              usage: {
                input_tokens: 1_000,
                cache_creation_input_tokens: 2_000,
                cache_read_input_tokens: 7_000,
                output_tokens: 400,
              },
              content: [
                {
                  type: "tool_use",
                  id: "tu_1",
                  name: "Read",
                  input: { file_path: "/repo/src/index.ts" },
                },
              ],
            },
          },
          {
            uuid: "u-tr1",
            parentUuid: "a-1b",
            type: "user",
            timestamp: "2026-12-14T08:05:11Z",
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tu_1",
                  content: [
                    { type: "text", text: "export const ok = true;\n".repeat(30) },
                    {
                      type: "image",
                      source: { type: "base64", media_type: "image/png", data: smallPngB64 },
                    },
                  ],
                },
              ],
            },
          },
          {
            uuid: "a-1c",
            parentUuid: "u-tr1",
            type: "assistant",
            timestamp: "2026-12-14T08:05:11Z",
            message: {
              id: "msg_1",
              model: "claude-opus-5-5",
              usage: {
                input_tokens: 1_000,
                cache_creation_input_tokens: 2_000,
                cache_read_input_tokens: 7_000,
                output_tokens: 400,
              },
              content: [
                { type: "tool_use", id: "tu_2", name: "Bash", input: { command: "pnpm test" } },
              ],
            },
          },
          {
            uuid: "u-tr2",
            parentUuid: "a-1c",
            type: "user",
            timestamp: "2026-12-14T08:05:12Z",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tu_2", content: "All passed" }],
            },
          },
          // Synthetic API error (must be ignored).
          {
            uuid: "a-err",
            parentUuid: "u-tr2",
            type: "assistant",
            isApiErrorMessage: true,
            timestamp: "2026-12-14T08:05:13Z",
            message: {
              id: "msg_err",
              model: "<synthetic>",
              usage: { input_tokens: 0, output_tokens: 0 },
              content: [{ type: "text", text: "Overloaded" }],
            },
          },
          // Request 2 final answer (ends turn 1).
          {
            uuid: "a-2",
            parentUuid: "u-tr2",
            type: "assistant",
            timestamp: "2026-12-14T08:05:20Z",
            message: {
              id: "msg_2",
              model: "claude-opus-5-5",
              usage: {
                input_tokens: 500,
                cache_creation_input_tokens: 1_500,
                cache_read_input_tokens: 10_000,
                output_tokens: 200,
              },
              content: [{ type: "text", text: "Everything looks clean." }],
            },
          },
        ];

        yield* fs.writeFileString(
          filePath,
          `${initialLines.map((line) => JSON.stringify(line)).join("\n")}\n`,
        );

        const reader = makeClaudeContextTranscriptReader();
        const first = yield* reader.read({ configDir, sessionId: SESSION_ID, cwd: fakeCwd });
        expect(first).toBeDefined();
        expect(first!.hasCompactionBoundary).toBe(true);
        expect(first!.measuredTokens).toBe(12_200);
        // Request 1 (tool calls) + Request 2 (final answer) aggregate into 1 turn-level step.
        expect(first!.steps).toHaveLength(1);
        expect(first!.steps[0]?.afterCompaction).toBe(true);
        expect(first!.steps[0]?.promptTokens).toBe(12_000);
        expect(first!.cacheWrite).toBe(3_500);
        expect(first!.cacheRead).toBe(17_000);
        expect(first!.mediaImageCount).toBe(1);
        expect(first!.mediaTotalBytes).toBe(9_000);
        expect(first!.parts.reduce((sum, part) => sum + part.estTokens, 0)).toBe(12_200);

        // Abandoned branch was excluded.
        expect(first!.parts.some((part) => part.partId.includes("msg_abandoned"))).toBe(false);
        // Setup buckets populated from attachments.
        expect(first!.parts.some((part) => part.cat === "agents_global")).toBe(true);
        expect(first!.parts.some((part) => part.cat === "agents_local")).toBe(true);
        expect(first!.parts.some((part) => part.cat === "skills")).toBe(true);
        expect(first!.parts.some((part) => part.cat === "mcp")).toBe(true);
        expect(first!.parts.some((part) => part.cat === "compaction")).toBe(true);
        expect(
          first!.parts.some((part) => part.cat === "files" && part.sections?.length === 2),
        ).toBe(true);
        expect(
          first!.parts.some((part) => part.cat === "shell" && part.sections?.length === 2),
        ).toBe(true);
        expect(first!.parts.some((part) => part.cat === "media")).toBe(true);
        expect(first!.parts.some((part) => part.cat === "notices")).toBe(true);

        // Incremental append adds Turn 2.
        const appended = `${[
          {
            uuid: "u-3",
            parentUuid: "a-2",
            type: "user",
            timestamp: "2026-12-14T08:06:00Z",
            message: { role: "user", content: "Follow up question" },
          },
          {
            uuid: "a-3",
            parentUuid: "u-3",
            type: "assistant",
            timestamp: "2026-12-14T08:06:05Z",
            message: {
              id: "msg_3",
              model: "claude-opus-5-5",
              usage: {
                input_tokens: 100,
                cache_creation_input_tokens: 400,
                cache_read_input_tokens: 12_000,
                output_tokens: 150,
              },
              content: [{ type: "text", text: "Follow up answer" }],
            },
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n")}\n`;
        yield* fs.writeFileString(filePath, appended, { flag: "a" });

        const grown = yield* reader.read({ configDir, sessionId: SESSION_ID, cwd: fakeCwd });
        expect(grown?.measuredTokens).toBe(12_650);
        expect(grown?.steps).toHaveLength(2);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "parses prompt_snapshot systemPrompt into baselineSetupParts across compaction and distinguishes T3 vs CLI-only snapshots",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-snap-" });
        const fakeCwd = "/Users/tester/snap-proj";
        const projectDir = path.join(configDir, "projects", claudeProjectSlug(fakeCwd));
        yield* fs.makeDirectory(projectDir, { recursive: true });

        const reader = makeClaudeContextTranscriptReader();

        // 1. Snapshot with built-in + T3 segments: takes latest on active branch, ignores abandoned branch and boundary marker.
        const t3SessionId = "claude-snap-t3";
        const t3Path = path.join(projectDir, `${t3SessionId}.jsonl`);
        const t3Lines = [
          {
            uuid: "s-old",
            parentUuid: null,
            type: "attachment",
            attachment: {
              type: "prompt_snapshot",
              systemPrompt: ["Stale system prompt before update"],
            },
          },
          {
            uuid: "u-1",
            parentUuid: "s-old",
            type: "user",
            message: { role: "user", content: "Old question" },
          },
          {
            uuid: "a-1",
            parentUuid: "u-1",
            type: "assistant",
            message: {
              id: "msg_old",
              model: "claude-opus-5-5",
              usage: { input_tokens: 20_000, output_tokens: 100 },
              content: [{ type: "text", text: "Old answer" }],
            },
          },
          {
            uuid: "cb-1",
            parentUuid: null,
            logicalParentUuid: "a-1",
            type: "system",
            subtype: "compact_boundary",
            compactMetadata: { trigger: "auto", preTokens: 20_100, postTokens: 8_000 },
          },
          // Abandoned branch with newer snapshot that must be dropped.
          {
            uuid: "s-abandoned",
            parentUuid: "cb-1",
            type: "attachment",
            attachment: {
              type: "prompt_snapshot",
              systemPrompt: ["Abandoned branch system prompt"],
            },
          },
          {
            uuid: "a-abandoned",
            parentUuid: "s-abandoned",
            type: "assistant",
            message: {
              id: "msg_abandoned",
              model: "claude-opus-5-5",
              usage: { input_tokens: 9_000, output_tokens: 50 },
              content: [{ type: "text", text: "Abandoned" }],
            },
          },
          // Active branch snapshot with dynamic boundary, non-strings, empty strings, built-in + T3 segments.
          {
            uuid: "s-active",
            parentUuid: "cb-1",
            type: "attachment",
            attachment: {
              type: "prompt_snapshot",
              systemPrompt: [
                "You are Claude Code.",
                "",
                42,
                "__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__",
                "Follow repository conventions.",
                "<runtime_info>Running in T3 Code</runtime_info>\n## T3 Code\nUse tools carefully.",
              ],
            },
          },
          {
            uuid: "u-2",
            parentUuid: "s-active",
            type: "user",
            message: { role: "user", content: "Inspect tests" },
          },
          {
            uuid: "a-2",
            parentUuid: "u-2",
            type: "assistant",
            message: {
              id: "msg_active",
              model: "claude-opus-5-5",
              usage: { input_tokens: 10_000, output_tokens: 200 },
              content: [{ type: "text", text: "Done." }],
            },
          },
        ];
        yield* fs.writeFileString(t3Path, `${t3Lines.map((l) => JSON.stringify(l)).join("\n")}\n`);

        const t3Result = yield* reader.read({ configDir, sessionId: t3SessionId, cwd: fakeCwd });
        expect(t3Result).toBeDefined();
        expect(t3Result!.measuredTokens).toBe(10_200);
        expect(t3Result!.parts.reduce((sum, part) => sum + part.estTokens, 0)).toBe(10_200);
        expect(
          t3Result!.parts.some(
            (part) =>
              part.partId === "claude:system_prompt" || part.partId === "claude:t3_instructions",
          ),
        ).toBe(false);
        expect(t3Result!.baselineSetupParts).toEqual([
          {
            partId: "claude:system_prompt",
            slot: "system",
            wire: "system.base_instructions",
            role: "system",
            cat: "baseline",
            title: "Claude system prompt",
            text: "You are Claude Code.\n\nFollow repository conventions.",
            chars: "You are Claude Code.\n\nFollow repository conventions.".length,
            estTokens: expect.any(Number),
            meta: "prompt_snapshot",
          },
          {
            partId: "claude:t3_instructions",
            slot: "system",
            wire: "system.prompt",
            role: "system",
            cat: "baseline",
            title: "T3 Code system instructions",
            text: "<runtime_info>Running in T3 Code</runtime_info>\n## T3 Code\nUse tools carefully.",
            chars:
              "<runtime_info>Running in T3 Code</runtime_info>\n## T3 Code\nUse tools carefully."
                .length,
            estTokens: expect.any(Number),
            meta: "prompt_snapshot",
          },
        ]);

        // 2. CLI-only snapshot emitted before compaction (no T3 segment): retained after compaction with wire "system.prompt".
        const cliSessionId = "claude-snap-cli";
        const cliPath = path.join(projectDir, `${cliSessionId}.jsonl`);
        const cliLines = [
          {
            uuid: "cli-s1",
            parentUuid: null,
            type: "attachment",
            attachment: {
              type: "prompt_snapshot",
              systemPrompt: [
                "You are Claude Code CLI.",
                "__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__",
                "Built-in tool guidance.",
              ],
            },
          },
          {
            uuid: "cli-a1",
            parentUuid: "cli-s1",
            type: "assistant",
            message: {
              id: "cli_msg_1",
              model: "claude-opus-5-5",
              usage: { input_tokens: 15_000, output_tokens: 100 },
              content: [{ type: "text", text: "Pre-compact reply" }],
            },
          },
          {
            uuid: "cli-cb",
            parentUuid: null,
            logicalParentUuid: "cli-a1",
            type: "system",
            subtype: "compact_boundary",
            compactMetadata: { trigger: "auto", preTokens: 15_100, postTokens: 6_000 },
          },
          {
            uuid: "cli-a2",
            parentUuid: "cli-cb",
            type: "assistant",
            message: {
              id: "cli_msg_2",
              model: "claude-opus-5-5",
              usage: { input_tokens: 6_000, output_tokens: 150 },
              content: [{ type: "text", text: "Post-compact reply" }],
            },
          },
        ];
        yield* fs.writeFileString(
          cliPath,
          `${cliLines.map((l) => JSON.stringify(l)).join("\n")}\n`,
        );

        const cliResult = yield* reader.read({ configDir, sessionId: cliSessionId, cwd: fakeCwd });
        expect(cliResult).toBeDefined();
        expect(cliResult!.hasCompactionBoundary).toBe(true);
        expect(cliResult!.measuredTokens).toBe(6_150);
        expect(cliResult!.baselineSetupParts).toEqual([
          {
            partId: "claude:system_prompt",
            slot: "system",
            wire: "system.prompt",
            role: "system",
            cat: "baseline",
            title: "Claude system prompt",
            text: "You are Claude Code CLI.\n\nBuilt-in tool guidance.",
            chars: "You are Claude Code CLI.\n\nBuilt-in tool guidance.".length,
            estTokens: expect.any(Number),
            meta: "prompt_snapshot",
          },
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects symlinked transcripts and traversal session IDs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-sec-" });
      const configDir = path.join(root, "claude");
      const outside = path.join(root, "outside.jsonl");
      const projectDir = path.join(configDir, "projects", "-tmp-work");
      yield* fs.makeDirectory(projectDir, { recursive: true });
      yield* fs.writeFileString(
        outside,
        `${JSON.stringify({
          type: "assistant",
          message: {
            id: "msg_sec",
            model: "claude-opus-5-5",
            usage: { input_tokens: 1_000, output_tokens: 50 },
            content: [{ type: "text", text: "secret" }],
          },
        })}\n`,
      );
      yield* fs.symlink(outside, path.join(projectDir, "linked-session.jsonl"));

      const reader = makeClaudeContextTranscriptReader();
      expect(
        yield* reader.read({ configDir, sessionId: "linked-session", cwd: "/tmp/work" }),
      ).toBeUndefined();
      expect(
        yield* reader.read({ configDir, sessionId: "../outside", cwd: "/tmp/work" }),
      ).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
