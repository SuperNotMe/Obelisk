import type { ContextInsightCategoryId } from "@t3tools/contracts/contextInsight";
import { estimateContextTokens } from "@t3tools/shared/contextInsight";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import {
  buildMeasuredTranscriptContext,
  ContextTranscriptReadError,
  firstLinePreview,
  makeIncrementalJsonlCache,
  type MeasuredTranscriptContext,
  type MeasuredTranscriptFingerprint,
  pickStringArg,
  retainPreviewText,
  shortFileLabel,
  stringifyArgs,
  type TranscriptEntryDescriptor,
  type TranscriptOutputDescriptor,
  type TranscriptRequestDescriptor,
} from "../ContextTranscriptShared.ts";
import {
  ANTIGRAVITY_NATIVE_ID,
  type AntigravityTranscriptStep,
  cleanAntigravityToolResultContent,
  decodeAntigravityTranscriptLine,
} from "./AntigravityChildWork.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";

const SHELL_TOOL_NAMES = new Set([
  "run_command",
  "bash",
  "shell",
  "manage_task",
  "send_command_input",
  "command_status",
  "read_terminal",
]);

const FILE_TOOL_NAMES = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "list_dir",
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "grep_search",
  "find_by_name",
  "glob",
  "ripgrep",
  "client_view_file",
]);

const AGENT_TOOL_NAMES = new Set([
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "send_message",
  "swarm",
  "swarm_wait",
  "run_workflow",
]);

const NOTICE_TOOL_NAMES = new Set(["update_steps", "ask_question", "schedule"]);

interface ParsedToolCall {
  readonly name: string;
  readonly cat: ContextInsightCategoryId;
  readonly title: string;
  readonly argsPreview: string;
  readonly chars: number;
  readonly estTokens: number;
}

interface ParsedTranscriptStep {
  readonly stepIndex: number;
  readonly type: string;
  readonly status?: string;
  readonly createdAt?: string;
  readonly model?: string;
  readonly inputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly outputTokens?: number;
  readonly exitCode?: number;
  readonly contentPreview: string;
  readonly contentChars: number;
  readonly contentEstTokens: number;
  readonly contentTitle: string;
  readonly thinkingPreview: string;
  readonly thinkingChars: number;
  readonly thinkingEstTokens: number;
  readonly errorPreview: string;
  readonly errorChars: number;
  readonly errorEstTokens: number;
  readonly toolCalls: ReadonlyArray<ParsedToolCall>;
}

export function classifyAntigravityToolCategory(name: string): ContextInsightCategoryId {
  const normalized = name.trim().toLowerCase();
  if (SHELL_TOOL_NAMES.has(normalized)) return "shell";
  if (FILE_TOOL_NAMES.has(normalized)) return "files";
  if (AGENT_TOOL_NAMES.has(normalized)) return "agents";
  if (NOTICE_TOOL_NAMES.has(normalized)) return "notices";
  return "codemode";
}

function formatAntigravityToolTitle(name: string, args: unknown): string {
  const trimmedName = name.trim() || "Tool call";
  const lower = trimmedName.toLowerCase();
  const record = Predicate.isObject(args) ? (args as Record<string, unknown>) : null;
  if (record === null) return trimmedName;

  if (lower === "call_mcp_tool") {
    const server = pickStringArg(record, ["ServerName", "serverName", "server"]);
    const tool = pickStringArg(record, ["ToolName", "toolName", "tool"]);
    if (server !== null && tool !== null) return `${server}.${tool}`;
    if (tool !== null) return tool;
  }

  const summary = pickStringArg(record, ["toolSummary"]);
  if (summary !== null) return firstLinePreview(summary, 80);

  if (SHELL_TOOL_NAMES.has(lower)) {
    const command = pickStringArg(record, [
      "CommandLine",
      "command_line",
      "commandLine",
      "command",
    ]);
    if (command !== null) return firstLinePreview(command, 80);
  }

  if (FILE_TOOL_NAMES.has(lower)) {
    const filePath = pickStringArg(record, [
      "Path",
      "TargetFile",
      "AbsolutePath",
      "DirectoryPath",
      "SearchPath",
      "path",
      "file_path",
      "filePath",
    ]);
    if (filePath !== null) return `${trimmedName} ${shortFileLabel(filePath)}`;
  }

  if (AGENT_TOOL_NAMES.has(lower)) {
    const role = pickStringArg(record, ["Role", "role", "name"]);
    if (role !== null) return `${trimmedName} ${role}`;
  }

  return trimmedName;
}

function toParsedStep(step: AntigravityTranscriptStep): ParsedTranscriptStep {
  const rawContent = step.content ?? "";
  const cleanedContent =
    step.type === "GENERIC"
      ? (cleanAntigravityToolResultContent(rawContent) ?? rawContent)
      : rawContent;
  const rawThinking = step.thinking ?? "";
  const rawError = step.error ?? "";

  const toolCalls: Array<ParsedToolCall> = (step.tool_calls ?? []).map((call) => {
    const argsText = stringifyArgs(call.args);
    const fullText = argsText.length > 0 ? `${call.name}\n${argsText}` : call.name;
    return {
      name: call.name,
      cat: classifyAntigravityToolCategory(call.name),
      title: formatAntigravityToolTitle(call.name, call.args),
      argsPreview: retainPreviewText(argsText),
      chars: argsText.length,
      estTokens: estimateContextTokens(fullText),
    };
  });

  return {
    stepIndex: step.step_index,
    type: step.type,
    ...(step.status === undefined ? {} : { status: step.status }),
    ...(step.created_at === undefined ? {} : { createdAt: step.created_at }),
    ...(step.model === undefined ? {} : { model: step.model }),
    ...(step.input_tokens === undefined ? {} : { inputTokens: step.input_tokens }),
    ...(step.cache_read_tokens === undefined ? {} : { cacheReadTokens: step.cache_read_tokens }),
    ...(step.output_tokens === undefined ? {} : { outputTokens: step.output_tokens }),
    ...(step.exit_code === undefined ? {} : { exitCode: step.exit_code }),
    contentPreview: retainPreviewText(cleanedContent),
    contentChars: rawContent.length,
    contentEstTokens: estimateContextTokens(rawContent),
    contentTitle: firstLinePreview(cleanedContent),
    thinkingPreview: retainPreviewText(rawThinking),
    thinkingChars: rawThinking.length,
    thinkingEstTokens: estimateContextTokens(rawThinking),
    errorPreview: retainPreviewText(rawError),
    errorChars: rawError.length,
    errorEstTokens: estimateContextTokens(rawError),
    toolCalls,
  };
}

function parseAntigravityLine(lineText: string): ParsedTranscriptStep | undefined {
  const decoded = decodeAntigravityTranscriptLine(lineText);
  return Option.isSome(decoded) ? toParsedStep(decoded.value) : undefined;
}

function isStepFailure(step: ParsedTranscriptStep): boolean {
  const status = step.status?.trim().toUpperCase();
  return (
    status === "ERROR" ||
    status === "FAILED" ||
    (step.exitCode !== undefined && step.exitCode !== 0) ||
    step.errorChars > 0
  );
}

function buildMeasuredContextFromSteps(
  steps: ReadonlyArray<ParsedTranscriptStep>,
  fingerprint: MeasuredTranscriptFingerprint,
): MeasuredTranscriptContext | undefined {
  if (steps.length === 0) return undefined;

  const entries: Array<TranscriptEntryDescriptor> = [];
  const requests: Array<TranscriptRequestDescriptor> = [];
  let pendingCalls: ReadonlyArray<{ readonly inputId: string; readonly call: ParsedToolCall }> = [];
  let toolCursor = 0;

  for (const step of steps) {
    if (step.type === "CHECKPOINT") {
      const beforeTokens = (step.inputTokens ?? 0) + (step.cacheReadTokens ?? 0);
      entries.push({
        id: `step:${step.stepIndex}:compaction`,
        cat: "compaction",
        title: "Context compacted",
        estTokens: step.contentEstTokens,
        intervalIndex: requests.length,
        isCompaction: true,
        wire: "message.compaction",
        role: "system",
        previewText: step.contentPreview,
        chars: step.contentChars,
        ...(beforeTokens > 0 ? { compactionPreTokens: Math.round(beforeTokens) } : {}),
      });
      pendingCalls = [];
      toolCursor = 0;
      continue;
    }

    if (step.type === "USER_INPUT") {
      entries.push({
        id: `step:${step.stepIndex}:user`,
        cat: "chat",
        title: step.contentTitle || "User message",
        estTokens: step.contentEstTokens,
        intervalIndex: requests.length,
        wire: "message.user",
        role: "user",
        previewText: step.contentPreview,
        chars: step.contentChars,
      });
      pendingCalls = [];
      toolCursor = 0;
      continue;
    }

    if (step.type === "SYSTEM_MESSAGE") {
      entries.push({
        id: `step:${step.stepIndex}:system`,
        cat: "notices",
        title: step.contentTitle || "System message",
        estTokens: step.contentEstTokens,
        intervalIndex: requests.length,
        wire: "message.system_notice",
        role: "system",
        previewText: step.contentPreview,
        chars: step.contentChars,
      });
      pendingCalls = [];
      toolCursor = 0;
      continue;
    }

    if (step.type === "ERROR_MESSAGE") {
      const errorText = step.errorPreview || step.contentPreview;
      entries.push({
        id: `step:${step.stepIndex}:error`,
        cat: "notices",
        title: firstLinePreview(errorText) || "Error",
        estTokens: step.errorEstTokens > 0 ? step.errorEstTokens : step.contentEstTokens,
        intervalIndex: requests.length,
        wire: "message.error",
        role: "system",
        previewText: errorText,
        chars: step.errorChars > 0 ? step.errorChars : step.contentChars,
      });
      pendingCalls = [];
      toolCursor = 0;
      continue;
    }

    if (step.type === "PLANNER_RESPONSE") {
      const hasPromptUsage =
        (typeof step.inputTokens === "number" && Number.isFinite(step.inputTokens)) ||
        (typeof step.cacheReadTokens === "number" && Number.isFinite(step.cacheReadTokens));
      if (!hasPromptUsage) continue;

      const newInput = Math.max(0, Math.round(step.inputTokens ?? 0));
      const cacheRead = Math.max(0, Math.round(step.cacheReadTokens ?? 0));
      const promptTokens = newInput + cacheRead;
      const outputTokens = Math.max(0, Math.round(step.outputTokens ?? 0));

      const visibleOutputs: Array<TranscriptOutputDescriptor> = [];
      if (step.thinkingChars > 0) {
        visibleOutputs.push({
          id: `step:${step.stepIndex}:thinking`,
          cat: "reasoning",
          title: "Thinking",
          estTokens: step.thinkingEstTokens,
          wire: "message.reasoning",
          role: "assistant",
          previewText: step.thinkingPreview,
          chars: step.thinkingChars,
        });
      }
      if (step.contentChars > 0) {
        visibleOutputs.push({
          id: `step:${step.stepIndex}:assistant`,
          cat: "chat",
          title: step.contentTitle || "Assistant message",
          estTokens: step.contentEstTokens,
          wire: "message.assistant",
          role: "assistant",
          previewText: step.contentPreview,
          chars: step.contentChars,
        });
      }

      const nextPending: Array<{ readonly inputId: string; readonly call: ParsedToolCall }> = [];
      for (const [callIdx, call] of step.toolCalls.entries()) {
        const inputId = `step:${step.stepIndex}:tool:${callIdx}:in`;
        visibleOutputs.push({
          id: inputId,
          cat: call.cat,
          title: call.title,
          estTokens: call.estTokens,
          wire: `tool.${call.name}`,
          role: "tool",
          previewText: call.argsPreview,
          chars: call.chars,
          toolName: call.name,
          isToolInput: true,
        });
        nextPending.push({ inputId, call });
      }

      requests.push({
        id: `step:${step.stepIndex}`,
        promptTokens,
        outputTokens,
        endsTurn: step.toolCalls.length === 0,
        newInputTokens: newInput,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: 0,
        ...(step.model === undefined ? {} : { model: step.model }),
        ...(step.createdAt === undefined ? {} : { timestamp: step.createdAt }),
        visibleOutputs,
      });
      pendingCalls = nextPending;
      toolCursor = 0;
      continue;
    }

    // Tool result (`GENERIC` or other non-boundary step) paired 1-to-1 with prior planner calls.
    const paired = pendingCalls[toolCursor];
    toolCursor += 1;
    const failed = isStepFailure(step);
    const resultText = failed
      ? step.errorPreview || step.contentPreview
      : step.contentPreview || step.errorPreview;
    entries.push({
      id: `step:${step.stepIndex}:out`,
      cat: paired?.call.cat ?? "codemode",
      title: paired?.call.title ?? (step.contentTitle || "Tool output"),
      estTokens: step.contentEstTokens > 0 ? step.contentEstTokens : step.errorEstTokens,
      intervalIndex: requests.length,
      wire: paired ? `tool.${paired.call.name}` : "tool.generic",
      role: "tool",
      previewText: resultText,
      chars: step.contentChars > 0 ? step.contentChars : step.errorChars,
      isError: failed,
      ...(step.exitCode === undefined ? {} : { exitCode: step.exitCode }),
      ...(paired === undefined
        ? {}
        : { pairedToolInputId: paired.inputId, toolName: paired.call.name }),
    });
  }

  return buildMeasuredTranscriptContext({
    fingerprint,
    entries,
    requests,
    hiddenOutputRetention: "full",
  });
}

/**
 * Resolves and stats an Antigravity session's `transcript_full.jsonl` strictly read-only without
 * following symlinks. Returns `undefined` when absent or outside the canonical profile root.
 */
export const statAntigravityContextTranscript = Effect.fn("statAntigravityContextTranscript")(
  function* (input: {
    readonly profileDirectory: string;
    readonly sessionId: string;
  }): Effect.fn.Return<MeasuredTranscriptFingerprint | undefined> {
    if (!ANTIGRAVITY_NATIVE_ID.test(input.sessionId)) return undefined;
    const resolve = async (): Promise<MeasuredTranscriptFingerprint | undefined> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return undefined;
      const managed = await antigravityManagedPath(
        profileRoot,
        [
          "antigravity-acp",
          "brain",
          input.sessionId,
          ".system_generated",
          "logs",
          "transcript_full.jsonl",
        ],
        "file",
      );
      if (managed === undefined || managed.info.size === 0) return undefined;
      return {
        path: managed.path,
        size: managed.info.size,
        mtimeMs: managed.info.mtimeMs,
        ino: managed.info.ino,
      };
    };
    return yield* Effect.tryPromise({
      try: resolve,
      catch: (cause) => new ContextTranscriptReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => undefined));
  },
);

interface AntigravityContextTranscriptReader {
  readonly read: (
    input: { readonly profileDirectory: string; readonly sessionId: string },
    preResolvedFingerprint?: MeasuredTranscriptFingerprint,
  ) => Effect.Effect<MeasuredTranscriptContext | undefined>;
}

export function makeAntigravityContextTranscriptReader(): AntigravityContextTranscriptReader {
  const jsonlCache = makeIncrementalJsonlCache({ parseLine: parseAntigravityLine });

  const read = Effect.fn("AntigravityContextTranscriptReader.read")(function* (
    input: { readonly profileDirectory: string; readonly sessionId: string },
    preResolvedFingerprint?: MeasuredTranscriptFingerprint,
  ): Effect.fn.Return<MeasuredTranscriptContext | undefined> {
    const fingerprint = preResolvedFingerprint ?? (yield* statAntigravityContextTranscript(input));
    if (fingerprint === undefined) return undefined;

    return yield* Effect.tryPromise({
      try: async () => {
        const result = await jsonlCache.read(fingerprint);
        if (result === undefined) return undefined;
        return buildMeasuredContextFromSteps(result.records, result.fingerprint);
      },
      catch: (cause) => new ContextTranscriptReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => undefined));
  });

  return { read };
}
