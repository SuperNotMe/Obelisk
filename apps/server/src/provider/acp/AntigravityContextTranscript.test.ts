import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  classifyAntigravityToolCategory,
  makeAntigravityContextTranscriptReader,
} from "./AntigravityContextTranscript.ts";

const SESSION_ID = "session-ctx-1";

function transcriptPath(path: Path.Path, profileDirectory: string, sessionId = SESSION_ID) {
  return path.join(
    profileDirectory,
    "antigravity-acp",
    "brain",
    sessionId,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
}

describe("AntigravityContextTranscript", () => {
  it("maps Antigravity tool names to existing context categories", () => {
    expect(classifyAntigravityToolCategory("run_command")).toBe("shell");
    expect(classifyAntigravityToolCategory("read_file")).toBe("files");
    expect(classifyAntigravityToolCategory("edit_file")).toBe("files");
    expect(classifyAntigravityToolCategory("invoke_subagent")).toBe("agents");
    expect(classifyAntigravityToolCategory("update_steps")).toBe("notices");
    expect(classifyAntigravityToolCategory("call_mcp_tool")).toBe("codemode");
  });

  it.effect(
    "parses transcript_full.jsonl with compaction reset, tool pairing, turn-aggregated steps, partial-line incremental appends, and truncation reset",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-ctx-" });
        const filePath = transcriptPath(path, profileDir);
        yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });

        const initialLines = [
          {
            step_index: 0,
            type: "USER_INPUT",
            status: "DONE",
            created_at: "2026-12-14T08:00:00Z",
            content: "Old task before compaction",
          },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-14T08:00:05Z",
            model: "gemini-test",
            input_tokens: 50_000,
            cache_read_tokens: 0,
            output_tokens: 500,
            content: "Old reply",
          },
          {
            step_index: 2,
            type: "CHECKPOINT",
            status: "DONE",
            created_at: "2026-12-14T08:10:00Z",
            input_tokens: 5_000,
            cache_read_tokens: 45_000,
            output_tokens: 1_200,
            content: "# Resuming from a compaction\n".repeat(40),
          },
          {
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-14T08:10:10Z",
            model: "gemini-test",
            input_tokens: 12_000,
            cache_read_tokens: 0,
            output_tokens: 400,
            thinking: "Need to inspect code and run tests.",
            tool_calls: [
              { name: "read_file", args: { Path: "/repo/src/app.ts" } },
              { name: "run_command", args: { CommandLine: "pnpm test" } },
              {
                name: "call_mcp_tool",
                args: { ServerName: "claude-mem", ToolName: "search", Arguments: { q: "ctx" } },
              },
            ],
          },
          {
            step_index: 4,
            type: "GENERIC",
            status: "DONE",
            created_at: "2026-12-14T08:10:11Z",
            content:
              "Created At: 2026-12-14T08:10:11Z\nCompleted At: 2026-12-14T08:10:12Z\n" +
              "file line\n".repeat(120),
          },
          {
            step_index: 5,
            type: "GENERIC",
            status: "DONE",
            exit_code: 0,
            created_at: "2026-12-14T08:10:12Z",
            content:
              "Created At: 2026-12-14T08:10:12Z\nCompleted At: 2026-12-14T08:10:13Z\nAll tests passed\n".repeat(
                20,
              ),
          },
          {
            step_index: 6,
            type: "GENERIC",
            status: "DONE",
            created_at: "2026-12-14T08:10:13Z",
            content:
              "Created At: 2026-12-14T08:10:13Z\nCompleted At: 2026-12-14T08:10:14Z\nFound 2 memories",
          },
          {
            step_index: 7,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-14T08:10:20Z",
            model: "gemini-test",
            input_tokens: 2_000,
            cache_read_tokens: 12_000,
            output_tokens: 300,
            content: "Done checking everything.",
          },
        ];

        const initialText = `${initialLines.map((line) => JSON.stringify(line)).join("\n")}\n`;
        yield* fs.writeFileString(filePath, initialText);

        const reader = makeAntigravityContextTranscriptReader();

        const first = yield* reader.read({ profileDirectory: profileDir, sessionId: SESSION_ID });
        expect(first).toBeDefined();
        expect(first!.hasCompactionBoundary).toBe(true);
        expect(first!.measuredTokens).toBe(14_300);
        // Step 3 (tool call) + step 7 (final answer) aggregate into 1 turn-level step.
        expect(first!.steps).toHaveLength(1);
        expect(first!.steps[0]?.afterCompaction).toBe(true);
        expect(first!.hasCacheMetrics).toBe(true);
        expect(first!.cacheRead).toBe(12_000);
        expect(first!.inputTokens).toBe(14_000);
        expect(first!.parts.reduce((sum, part) => sum + part.estTokens, 0)).toBe(14_300);

        expect(first!.parts.some((part) => part.partId === "step:0:user")).toBe(false);
        expect(first!.parts.some((part) => part.partId === "step:2:compaction")).toBe(true);

        const readPart = first!.parts.find((part) => part.partId === "step:3:tool:0:in");
        expect(readPart?.cat).toBe("files");
        expect(readPart?.title).toBe("read_file src/app.ts");
        expect(readPart?.sections?.map((s) => s.id)).toEqual(["input", "output"]);

        const shellPart = first!.parts.find((part) => part.partId === "step:3:tool:1:in");
        expect(shellPart?.cat).toBe("shell");
        expect(shellPart?.meta).toBe("exit 0");

        const mcpPart = first!.parts.find((part) => part.partId === "step:3:tool:2:in");
        expect(mcpPart?.cat).toBe("codemode");
        expect(mcpPart?.title).toBe("claude-mem.search");

        // Unchanged file returns identical snapshot from cache.
        const second = yield* reader.read({ profileDirectory: profileDir, sessionId: SESSION_ID });
        expect(second?.measuredTokens).toBe(14_300);

        // Append a partial (incomplete) JSON line; reader keeps valid state without failing.
        const nextLine = JSON.stringify({
          step_index: 8,
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-12-14T08:11:00Z",
          content: "Follow-up user question",
        });
        const nextPlanner = JSON.stringify({
          step_index: 9,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-14T08:11:05Z",
          model: "gemini-test",
          input_tokens: 1_000,
          cache_read_tokens: 14_000,
          output_tokens: 200,
          content: "Follow-up answer",
        });
        const halfChunk = nextLine.slice(0, 32);
        yield* fs.writeFileString(filePath, halfChunk, { flag: "a" });

        const partial = yield* reader.read({ profileDirectory: profileDir, sessionId: SESSION_ID });
        expect(partial?.measuredTokens).toBe(14_300);

        // Finish writing the line plus a new turn; incremental read picks up the new turn.
        yield* fs.writeFileString(filePath, `${nextLine.slice(32)}\n${nextPlanner}\n`, {
          flag: "a",
        });

        const grown = yield* reader.read({ profileDirectory: profileDir, sessionId: SESSION_ID });
        expect(grown?.measuredTokens).toBe(15_200);
        expect(grown?.steps).toHaveLength(2);
        expect(grown?.parts.reduce((sum, part) => sum + part.estTokens, 0)).toBe(15_200);

        // File truncation triggers clean full re-parse.
        const shrunkText = `${JSON.stringify({
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          input_tokens: 5_000,
          cache_read_tokens: 0,
          output_tokens: 100,
          content: "Fresh",
        })}\n`;
        yield* fs.writeFileString(filePath, shrunkText);

        const reset = yield* reader.read({ profileDirectory: profileDir, sessionId: SESSION_ID });
        expect(reset?.measuredTokens).toBe(5_100);
        expect(reset?.hasCompactionBoundary).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns undefined for missing or unparseable transcripts so caller falls back", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-missing-" });
      const reader = makeAntigravityContextTranscriptReader();

      expect(
        yield* reader.read({ profileDirectory: profileDir, sessionId: SESSION_ID }),
      ).toBeUndefined();

      const filePath = transcriptPath(path, profileDir);
      yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
      yield* fs.writeFileString(filePath, 'not valid json\n{"bad":true}\n');
      expect(
        yield* reader.read({ profileDirectory: profileDir, sessionId: SESSION_ID }),
      ).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
