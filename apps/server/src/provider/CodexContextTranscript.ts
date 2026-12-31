// oxlint-disable effecttsgo/node-builtin-import -- bounded sessions/YYYY/MM/DD lookup under canonical CODEX_HOME requires node:fs/promises.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  ContextInsightCategoryId,
  ContextInsightRawSlot,
} from "@t3tools/contracts/contextInsight";
import {
  estimateContextTokens,
  type MeasuredContextHiddenOutputRetention,
} from "@t3tools/shared/contextInsight";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  asRecord,
  buildMeasuredTranscriptContext,
  ContextTranscriptReadError,
  estimateBase64DecodedBytes,
  estimateImageTokens,
  firstLinePreview,
  isSafePathSegment,
  makeIncrementalJsonlCache,
  makeLruCache,
  type MeasuredTranscriptContext,
  type MeasuredTranscriptFingerprint,
  type MeasuredTranscriptPart,
  numberOrZero,
  type ParsedTranscriptImage,
  pickStringArg,
  resolveCanonicalRoot,
  retainPreviewText,
  shortFileLabel,
  statSafeTranscriptFile,
  stringifyArgs,
  type TranscriptEntryDescriptor,
  type TranscriptOutputDescriptor,
  type TranscriptRequestDescriptor,
} from "./ContextTranscriptShared.ts";

const SHELL_TOOLS = new Set([
  "exec",
  "exec_command",
  "shell",
  "shell_command",
  "write_stdin",
  "wait",
]);
const FILE_TOOLS = new Set([
  "apply_patch",
  "read_file",
  "view_file",
  "edit_file",
  "list_dir",
  "grep_files",
]);
const AGENT_TOOLS = new Set([
  "spawn_agent",
  "send_input",
  "wait_agent",
  "close_agent",
  "resume_agent",
]);
const NOTICE_TOOLS = new Set(["update_plan", "request_user_input"]);

const DATA_IMAGE_URI_PATTERN = /data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]{64,})/gu;
const MAX_FALLBACK_DIR_READS = 400;
const LEGACY_TOOL_LOOP_MODEL_PATTERN = /^gpt-5\.[0-5](?:$|[-.])/iu;

interface ParsedCodexUsage {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningOutputTokens: number;
}

interface ParsedCodexReplacementItem {
  readonly kind: "setup" | "compaction";
  readonly cat: ContextInsightCategoryId;
  readonly slot: ContextInsightRawSlot;
  readonly wire: string;
  readonly title: string;
  readonly textPreview: string;
  readonly chars: number;
  readonly estTokens: number;
}

type ParsedCodexRecord =
  | {
      readonly kind: "session_meta";
      readonly textPreview: string;
      readonly chars: number;
      readonly estTokens: number;
    }
  | {
      readonly kind: "compacted";
      readonly timestamp?: string;
      readonly summaryPreview: string;
      readonly summaryChars: number;
      readonly summaryEstTokens: number;
      readonly setupItems: ReadonlyArray<ParsedCodexReplacementItem>;
    }
  | {
      readonly kind: "turn_context";
      readonly model?: string;
    }
  | {
      readonly kind: "usage_record";
      readonly timestamp?: string;
      readonly responseId?: string;
      readonly usage: ParsedCodexUsage;
    }
  | {
      readonly kind: "token_count";
      readonly timestamp?: string;
      readonly totalSignature: string;
      readonly usage: ParsedCodexUsage;
    }
  | {
      readonly kind: "message";
      readonly role: "user" | "assistant" | "developer" | "system";
      readonly textPreview: string;
      readonly chars: number;
      readonly estTokens: number;
      readonly title: string;
      readonly images: ReadonlyArray<ParsedTranscriptImage>;
    }
  | {
      readonly kind: "reasoning";
      readonly summaryPreview: string;
      readonly summaryChars: number;
      readonly summaryEstTokens: number;
    }
  | {
      readonly kind: "tool_call";
      readonly callId: string;
      readonly name: string;
      readonly cat: ContextInsightCategoryId;
      readonly title: string;
      readonly argsPreview: string;
      readonly chars: number;
      readonly estTokens: number;
    }
  | {
      readonly kind: "tool_output";
      readonly callId: string;
      readonly textPreview: string;
      readonly chars: number;
      readonly estTokens: number;
      readonly images: ReadonlyArray<ParsedTranscriptImage>;
    }
  | {
      readonly kind: "web_search";
      readonly title: string;
      readonly textPreview: string;
      readonly chars: number;
      readonly estTokens: number;
    };

export function classifyCodexToolCategory(name: string): ContextInsightCategoryId {
  const lower = name.trim().toLowerCase();
  if (SHELL_TOOLS.has(lower)) return "shell";
  if (FILE_TOOLS.has(lower)) return "files";
  if (AGENT_TOOLS.has(lower)) return "agents";
  if (NOTICE_TOOLS.has(lower)) return "notices";
  return "codemode";
}

function classifyCodexMessage(
  role: "user" | "developer" | "system",
  text: string,
  isFirstDeveloper: boolean,
): {
  readonly cat: ContextInsightCategoryId;
  readonly slot: ContextInsightRawSlot;
  readonly wire: string;
  readonly role: string;
  readonly defaultTitle: string;
} {
  const trimmed = text.trimStart();
  if (text.includes("<skills_instructions>")) {
    return {
      cat: "skills",
      slot: "system",
      wire: "system.skill",
      role: "system",
      defaultTitle: "Skills",
    };
  }
  if (trimmed.startsWith("# AGENTS.md instructions")) {
    return {
      cat: "agents_local",
      slot: "system",
      wire: "system.instruction_source",
      role: "system",
      defaultTitle: "AGENTS.md",
    };
  }
  if (role === "developer") {
    const isSetupBlock =
      isFirstDeveloper ||
      trimmed.startsWith("<t3_code_") ||
      trimmed.startsWith("<permissions instructions>") ||
      trimmed.startsWith("<multi_agent_") ||
      trimmed.startsWith("You are ChatGPT") ||
      trimmed.startsWith("You are Codex");
    if (isSetupBlock) {
      return {
        cat: "baseline",
        slot: "system",
        wire: "system.prompt",
        role: "system",
        defaultTitle: "System instructions",
      };
    }
    return {
      cat: "notices",
      slot: "messages",
      wire: "message.system_notice",
      role: "system",
      defaultTitle: "Developer notice",
    };
  }
  if (role === "system") {
    return {
      cat: "notices",
      slot: "messages",
      wire: "message.system_notice",
      role: "system",
      defaultTitle: "System notice",
    };
  }
  return {
    cat: "chat",
    slot: "messages",
    wire: "message.user",
    role: "user",
    defaultTitle: "User message",
  };
}

function formatCodexToolTitle(name: string, rawArgs: string): string {
  const trimmed = name.trim() || "Tool call";
  const lower = trimmed.toLowerCase();
  let parsed: Record<string, unknown> | null = null;
  if (rawArgs.trim().startsWith("{")) {
    try {
      parsed = asRecord(JSON.parse(rawArgs));
    } catch {
      parsed = null;
    }
  }
  if (SHELL_TOOLS.has(lower)) {
    const cmd = parsed !== null ? pickStringArg(parsed, ["cmd", "command", "script"]) : null;
    if (cmd !== null) return firstLinePreview(cmd, 80);
    if (rawArgs.trim().length > 0 && parsed === null) return firstLinePreview(rawArgs, 80);
  }
  if (FILE_TOOLS.has(lower)) {
    const filePath =
      parsed !== null ? pickStringArg(parsed, ["file_path", "path", "target_file"]) : null;
    if (filePath !== null) return `${trimmed} ${shortFileLabel(filePath)}`;
    if (lower === "apply_patch") {
      const patchMatch = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/mu.exec(rawArgs);
      if (patchMatch?.[1]) return `${trimmed} ${shortFileLabel(patchMatch[1].trim())}`;
    }
  }
  if (AGENT_TOOLS.has(lower) && parsed !== null) {
    const label = pickStringArg(parsed, ["agent_type", "role", "name"]);
    if (label !== null) return `${trimmed} ${label}`;
  }
  return trimmed;
}

function extractImageFromDataUriOrBlock(
  value: unknown,
  images: Array<ParsedTranscriptImage>,
  depth = 0,
): string {
  if (depth > 6 || value === null || value === undefined) return "";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("[") || trimmed.startsWith("{")) &&
      (trimmed.includes("base64") || trimmed.includes("input_image") || trimmed.includes("image/"))
    ) {
      try {
        return extractImageFromDataUriOrBlock(JSON.parse(value), images, depth + 1);
      } catch {
        // Fall through to plain string / data URI scan.
      }
    }
    if (!value.includes("data:image/")) return value;
    return value.replace(DATA_IMAGE_URI_PATTERN, (_match, mimeType: string, payload: string) => {
      const sizeBytes = estimateBase64DecodedBytes(payload);
      images.push({ mimeType, sizeBytes, estTokens: estimateImageTokens(sizeBytes) });
      return `[image: ${mimeType}, ${formatBytes(sizeBytes)}]`;
    });
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => extractImageFromDataUriOrBlock(entry, images, depth + 1))
      .filter((entry) => entry.length > 0)
      .join("\n");
  }
  const record = asRecord(value);
  if (record !== null) {
    if (record.type === "input_image" || record.type === "image") {
      const source = asRecord(record.source);
      const urlOrData =
        typeof record.image_url === "string"
          ? record.image_url
          : typeof record.data === "string"
            ? record.data
            : source !== null && typeof source.data === "string"
              ? source.data
              : "";
      let mimeType =
        typeof record.mimeType === "string"
          ? record.mimeType
          : source !== null && typeof source.media_type === "string"
            ? source.media_type
            : "image/png";
      let b64 = urlOrData;
      const uriMatch = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/u.exec(urlOrData);
      if (uriMatch !== null) {
        mimeType = uriMatch[1]!;
        b64 = uriMatch[2]!;
      }
      const sizeBytes = estimateBase64DecodedBytes(b64);
      images.push({ mimeType, sizeBytes, estTokens: estimateImageTokens(sizeBytes) });
      return "";
    }
    if (
      typeof record.text === "string" &&
      (record.type === "input_text" || record.type === "output_text" || record.type === "text")
    ) {
      return extractImageFromDataUriOrBlock(record.text, images, depth + 1);
    }
    return extractImageFromDataUriOrBlock(stringifyArgs(record), images, depth + 1);
  }
  return String(value);
}

function decodeCodexUsage(raw: Record<string, unknown>): ParsedCodexUsage | null {
  const inputTokens = numberOrZero(raw.input_tokens);
  const outputTokens = numberOrZero(raw.output_tokens);
  if (inputTokens === 0 && outputTokens === 0) return null;
  const cachedInputTokens = Math.min(numberOrZero(raw.cached_input_tokens), inputTokens);
  const cacheWriteTokens = Math.min(
    numberOrZero(raw.cache_write_input_tokens),
    Math.max(0, inputTokens - cachedInputTokens),
  );
  const reasoningOutputTokens = Math.min(numberOrZero(raw.reasoning_output_tokens), outputTokens);
  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningOutputTokens,
  };
}

function parseCompactedReplacementHistory(
  rawHistory: unknown,
  fallbackMessage: string,
): {
  readonly summaryPreview: string;
  readonly summaryChars: number;
  readonly summaryEstTokens: number;
  readonly setupItems: ReadonlyArray<ParsedCodexReplacementItem>;
} {
  if (!Array.isArray(rawHistory) || rawHistory.length === 0) {
    return {
      summaryPreview: retainPreviewText(fallbackMessage),
      summaryChars: fallbackMessage.length,
      summaryEstTokens: estimateContextTokens(fallbackMessage),
      setupItems: [],
    };
  }

  const compactionTexts: Array<string> = fallbackMessage.length > 0 ? [fallbackMessage] : [];
  let compactionChars = fallbackMessage.length;
  let compactionEstTokens = estimateContextTokens(fallbackMessage);
  const setupItems: Array<ParsedCodexReplacementItem> = [];
  let sawDeveloper = false;

  for (const rawItem of rawHistory) {
    const item = asRecord(rawItem);
    if (item === null) continue;
    const itemType = typeof item.type === "string" ? item.type : "";

    if (itemType === "compaction") {
      if (typeof item.encrypted_content === "string" && item.encrypted_content.length > 0) {
        const decodedBytes = estimateBase64DecodedBytes(item.encrypted_content);
        compactionEstTokens += Math.max(1, Math.round(decodedBytes / 3.8));
        compactionTexts.push(`[Encrypted compaction summary, ${formatBytes(decodedBytes)}]`);
      } else if (typeof item.summary === "string" && item.summary.length > 0) {
        compactionChars += item.summary.length;
        compactionEstTokens += estimateContextTokens(item.summary);
        compactionTexts.push(item.summary);
      }
      continue;
    }

    if (itemType !== "message") continue;
    const rawRole = typeof item.role === "string" ? item.role : "";
    const role =
      rawRole === "user" || rawRole === "developer" || rawRole === "system" ? rawRole : null;
    if (role === null) continue;

    const images: Array<ParsedTranscriptImage> = [];
    const text = extractImageFromDataUriOrBlock(item.content, images);
    const estTokens =
      estimateContextTokens(text) + images.reduce((sum, img) => sum + img.estTokens, 0);
    if (estTokens === 0) continue;

    if (
      role === "developer" ||
      role === "system" ||
      text.trimStart().startsWith("# AGENTS.md instructions") ||
      text.includes("<skills_instructions>")
    ) {
      const mapped = classifyCodexMessage(role, text, role === "developer" && !sawDeveloper);
      if (role === "developer") sawDeveloper = true;
      setupItems.push({
        kind: "setup",
        cat: mapped.cat,
        slot: mapped.slot,
        wire: mapped.wire,
        title: firstLinePreview(text) || mapped.defaultTitle,
        textPreview: retainPreviewText(text),
        chars: text.length,
        estTokens,
      });
    } else if (fallbackMessage.length === 0) {
      // Retained user messages carried across compaction when `payload.message` is empty.
      compactionChars += text.length;
      compactionEstTokens += estTokens;
      if (compactionTexts.length < 20) compactionTexts.push(text);
    }
  }

  const joined = compactionTexts.join("\n\n");
  return {
    summaryPreview: retainPreviewText(joined),
    summaryChars: compactionChars,
    summaryEstTokens: compactionEstTokens,
    setupItems,
  };
}

function parseCodexLine(lineText: string): ParsedCodexRecord | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(lineText);
  } catch {
    return undefined;
  }
  const obj = asRecord(raw);
  if (obj === null) return undefined;
  const type = typeof obj.type === "string" ? obj.type : "";
  const timestamp = typeof obj.timestamp === "string" ? obj.timestamp : undefined;
  const payload = asRecord(obj.payload);

  if (type === "session_meta" && payload !== null) {
    const rawBase = payload.base_instructions;
    const rawBaseRecord = asRecord(rawBase);
    const text =
      typeof rawBase === "string"
        ? rawBase
        : rawBaseRecord !== null && typeof rawBaseRecord.text === "string"
          ? rawBaseRecord.text
          : "";
    if (text.trim().length === 0) return undefined;
    return {
      kind: "session_meta",
      textPreview: retainPreviewText(text),
      chars: text.length,
      estTokens: estimateContextTokens(text),
    };
  }

  if (type === "compacted") {
    const message = payload !== null && typeof payload.message === "string" ? payload.message : "";
    const parsed = parseCompactedReplacementHistory(payload?.replacement_history, message);
    return {
      kind: "compacted",
      ...(timestamp === undefined ? {} : { timestamp }),
      ...parsed,
    };
  }

  if (type === "turn_context") {
    const model = payload !== null && typeof payload.model === "string" ? payload.model : undefined;
    return model === undefined ? undefined : { kind: "turn_context", model };
  }

  if (type === "token_usage_record" && payload !== null) {
    const usageObj = asRecord(payload.usage);
    if (usageObj === null) return undefined;
    const usage = decodeCodexUsage(usageObj);
    if (usage === null) return undefined;
    const responseId = typeof payload.response_id === "string" ? payload.response_id : undefined;
    return {
      kind: "usage_record",
      ...(timestamp === undefined ? {} : { timestamp }),
      ...(responseId === undefined ? {} : { responseId }),
      usage,
    };
  }

  if (type === "event_msg" && payload !== null && payload.type === "token_count") {
    const info = asRecord(payload.info);
    if (info === null) return undefined;
    const lastUsageObj = asRecord(info.last_token_usage);
    if (lastUsageObj === null) return undefined;
    const usage = decodeCodexUsage(lastUsageObj);
    if (usage === null) return undefined;
    const totalObj = asRecord(info.total_token_usage);
    const totalSignature =
      totalObj !== null
        ? `${numberOrZero(totalObj.input_tokens)}:${numberOrZero(totalObj.output_tokens)}:${numberOrZero(totalObj.cached_input_tokens)}:${numberOrZero(totalObj.reasoning_output_tokens)}`
        : `${usage.inputTokens}:${usage.outputTokens}:${timestamp ?? ""}`;
    return {
      kind: "token_count",
      ...(timestamp === undefined ? {} : { timestamp }),
      totalSignature,
      usage,
    };
  }

  if (type === "response_item" && payload !== null) {
    const itemType = typeof payload.type === "string" ? payload.type : "";

    if (itemType === "message") {
      const rawRole = typeof payload.role === "string" ? payload.role : "";
      const role =
        rawRole === "assistant" ||
        rawRole === "user" ||
        rawRole === "developer" ||
        rawRole === "system"
          ? rawRole
          : null;
      if (role === null) return undefined;
      const images: Array<ParsedTranscriptImage> = [];
      const text = extractImageFromDataUriOrBlock(payload.content, images);
      if (text.length === 0 && images.length === 0) return undefined;
      return {
        kind: "message",
        role,
        textPreview: retainPreviewText(text),
        chars: text.length,
        estTokens: estimateContextTokens(text),
        title: firstLinePreview(text),
        images,
      };
    }

    if (itemType === "reasoning") {
      const summaryParts: Array<string> = [];
      if (Array.isArray(payload.summary)) {
        for (const item of payload.summary) {
          const rec = asRecord(item);
          if (rec !== null && typeof rec.text === "string" && rec.text.length > 0) {
            summaryParts.push(rec.text);
          }
        }
      }
      const joined = summaryParts.join("\n\n");
      if (joined.length === 0) return undefined;
      return {
        kind: "reasoning",
        summaryPreview: retainPreviewText(joined),
        summaryChars: joined.length,
        summaryEstTokens: estimateContextTokens(joined),
      };
    }

    if (itemType === "function_call" || itemType === "custom_tool_call") {
      const name = typeof payload.name === "string" ? payload.name : "tool_call";
      const callId = typeof payload.call_id === "string" ? payload.call_id : "";
      const rawArgs =
        typeof payload.arguments === "string"
          ? payload.arguments
          : typeof payload.input === "string"
            ? payload.input
            : stringifyArgs(payload.arguments ?? payload.input);
      const fullText = rawArgs.length > 0 ? `${name}\n${rawArgs}` : name;
      return {
        kind: "tool_call",
        callId,
        name,
        cat: classifyCodexToolCategory(name),
        title: formatCodexToolTitle(name, rawArgs),
        argsPreview: retainPreviewText(rawArgs),
        chars: rawArgs.length,
        estTokens: estimateContextTokens(fullText),
      };
    }

    if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
      const callId = typeof payload.call_id === "string" ? payload.call_id : "";
      const images: Array<ParsedTranscriptImage> = [];
      const text = extractImageFromDataUriOrBlock(payload.output, images);
      return {
        kind: "tool_output",
        callId,
        textPreview: retainPreviewText(text),
        chars: text.length,
        estTokens: estimateContextTokens(text),
        images,
      };
    }

    if (itemType === "web_search_call") {
      const action = asRecord(payload.action);
      const query =
        action !== null ? pickStringArg(action, ["query", "url", "pattern", "type"]) : null;
      const text = stringifyArgs(payload.action ?? payload);
      return {
        kind: "web_search",
        title: query !== null ? `Web search: ${firstLinePreview(query, 64)}` : "Web search",
        textPreview: retainPreviewText(text),
        chars: text.length,
        estTokens: estimateContextTokens(text),
      };
    }
  }

  return undefined;
}

function buildMeasuredContextFromCodexRecords(
  records: ReadonlyArray<ParsedCodexRecord>,
  fingerprint: MeasuredTranscriptFingerprint,
): MeasuredTranscriptContext | undefined {
  if (records.length === 0) return undefined;

  // Newer Codex rollouts emit `token_usage_record` immediately at API response end (before tool
  // outputs) while `event_msg:token_count` arrives asynchronously after tool outputs.
  const hasUsageRecords = records.some((rec) => rec.kind === "usage_record");

  const entries: Array<TranscriptEntryDescriptor> = [];
  const requests: Array<TranscriptRequestDescriptor> = [];
  const toolInputByCallId = new Map<
    string,
    {
      readonly inputId: string;
      readonly name: string;
      readonly cat: ContextInsightCategoryId;
      readonly title: string;
    }
  >();

  let currentModel: string | undefined;
  let lastTokenCountSignature = "";
  let pendingVisibleOutputs: Array<TranscriptOutputDescriptor> = [];
  let pendingToolCallsCount = 0;
  let sawDeveloperMessage = false;
  let latestBaseInstructions:
    | {
        readonly textPreview: string;
        readonly chars: number;
        readonly estTokens: number;
      }
    | undefined;

  for (let idx = 0; idx < records.length; idx += 1) {
    const rec = records[idx]!;

    if (rec.kind === "session_meta") {
      if (rec.chars > 0 && rec.estTokens > 0) {
        latestBaseInstructions = rec;
      }
      continue;
    }

    if (rec.kind === "turn_context") {
      if (rec.model !== undefined) currentModel = rec.model;
      continue;
    }

    if (rec.kind === "compacted") {
      entries.push({
        id: `codex:${idx}:compaction`,
        cat: "compaction",
        title: "Context compacted",
        estTokens: rec.summaryEstTokens,
        intervalIndex: requests.length,
        isCompaction: true,
        wire: "message.compaction",
        role: "system",
        previewText: rec.summaryPreview,
        chars: rec.summaryChars,
      });
      for (const [setupIdx, setup] of rec.setupItems.entries()) {
        entries.push({
          id: `codex:${idx}:rh:${setupIdx}`,
          cat: setup.cat,
          slot: setup.slot,
          wire: setup.wire,
          role: "system",
          title: setup.title,
          estTokens: setup.estTokens,
          intervalIndex: requests.length,
          previewText: setup.textPreview,
          chars: setup.chars,
        });
      }
      pendingVisibleOutputs = [];
      pendingToolCallsCount = 0;
      sawDeveloperMessage = rec.setupItems.some((item) => item.cat === "baseline");
      continue;
    }

    if (rec.kind === "message") {
      if (rec.role === "assistant") {
        if (rec.chars > 0) {
          pendingVisibleOutputs.push({
            id: `codex:${idx}:assistant`,
            cat: "chat",
            title: rec.title || "Assistant message",
            estTokens: rec.estTokens,
            wire: "message.assistant",
            role: "assistant",
            previewText: rec.textPreview,
            chars: rec.chars,
          });
        }
        continue;
      }

      if (rec.chars > 0) {
        const mapped = classifyCodexMessage(
          rec.role,
          rec.textPreview,
          rec.role === "developer" && !sawDeveloperMessage,
        );
        if (rec.role === "developer") sawDeveloperMessage = true;
        entries.push({
          id: `codex:${idx}:${rec.role}`,
          cat: mapped.cat,
          slot: mapped.slot,
          wire: mapped.wire,
          role: mapped.role,
          title: rec.title || mapped.defaultTitle,
          estTokens: rec.estTokens,
          intervalIndex: requests.length,
          previewText: rec.textPreview,
          chars: rec.chars,
        });
      }

      for (const [imgIdx, img] of rec.images.entries()) {
        const title = `Image (${img.mimeType})`;
        entries.push({
          id: `codex:${idx}:img:${imgIdx}`,
          cat: "media",
          title,
          estTokens: img.estTokens,
          intervalIndex: requests.length,
          wire: "message.media",
          role: "user",
          previewText: `${title}, ${formatBytes(img.sizeBytes)}`,
          chars: 0,
          image: img,
        });
      }
      continue;
    }

    if (rec.kind === "reasoning") {
      pendingVisibleOutputs.push({
        id: `codex:${idx}:thinking`,
        cat: "reasoning",
        title: "Thinking",
        estTokens: rec.summaryEstTokens,
        wire: "message.reasoning",
        role: "assistant",
        previewText: rec.summaryPreview,
        chars: rec.summaryChars,
      });
      continue;
    }

    if (rec.kind === "tool_call") {
      const inputId = `codex:${idx}:tool:in`;
      pendingVisibleOutputs.push({
        id: inputId,
        cat: rec.cat,
        title: rec.title,
        estTokens: rec.estTokens,
        wire: `tool.${rec.name}`,
        role: "tool",
        previewText: rec.argsPreview,
        chars: rec.chars,
        toolName: rec.name,
        isToolInput: true,
      });
      if (rec.callId.length > 0) {
        toolInputByCallId.set(rec.callId, {
          inputId,
          name: rec.name,
          cat: rec.cat,
          title: rec.title,
        });
      }
      pendingToolCallsCount += 1;
      continue;
    }

    if (rec.kind === "web_search") {
      pendingVisibleOutputs.push({
        id: `codex:${idx}:web_search`,
        cat: "codemode",
        title: rec.title,
        estTokens: rec.estTokens,
        wire: "tool.web_search",
        role: "tool",
        previewText: rec.textPreview,
        chars: rec.chars,
      });
      continue;
    }

    if (rec.kind === "tool_output") {
      const paired = rec.callId.length > 0 ? toolInputByCallId.get(rec.callId) : undefined;
      if (rec.chars > 0 || rec.images.length === 0) {
        entries.push({
          id: `codex:${idx}:tool:out`,
          cat: paired?.cat ?? "codemode",
          title: paired?.title ?? (firstLinePreview(rec.textPreview) || "Tool output"),
          estTokens: rec.estTokens,
          intervalIndex: requests.length,
          wire: paired ? `tool.${paired.name}` : "tool.output",
          role: "tool",
          previewText: rec.textPreview,
          chars: rec.chars,
          ...(paired === undefined
            ? {}
            : { pairedToolInputId: paired.inputId, toolName: paired.name }),
        });
      }

      for (const [imgIdx, img] of rec.images.entries()) {
        const label = paired?.title ?? "Tool image";
        entries.push({
          id: `codex:${idx}:tool:img:${imgIdx}`,
          cat: "media",
          title: label,
          estTokens: img.estTokens,
          intervalIndex: requests.length,
          wire: paired ? `tool.${paired.name}.image` : "tool.image",
          role: "tool",
          previewText: `${label} (${img.mimeType}, ${formatBytes(img.sizeBytes)})`,
          chars: 0,
          image: img,
        });
      }
      continue;
    }

    let usage: ParsedCodexUsage | null = null;
    let requestTimestamp: string | undefined;
    let requestId: string | undefined;

    if (hasUsageRecords) {
      if (rec.kind !== "usage_record") continue;
      usage = rec.usage;
      requestTimestamp = rec.timestamp;
      requestId = rec.responseId ?? `codex:${idx}`;
    } else {
      if (rec.kind !== "token_count") continue;
      if (rec.totalSignature === lastTokenCountSignature) continue;
      lastTokenCountSignature = rec.totalSignature;
      usage = rec.usage;
      requestTimestamp = rec.timestamp;
      requestId = `codex:${idx}`;
    }

    const newInputTokens = Math.max(
      0,
      usage.inputTokens - usage.cachedInputTokens - usage.cacheWriteTokens,
    );
    requests.push({
      id: requestId,
      promptTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      endsTurn: pendingToolCallsCount === 0,
      newInputTokens,
      cacheReadTokens: usage.cachedInputTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      ...(currentModel === undefined ? {} : { model: currentModel }),
      ...(requestTimestamp === undefined ? {} : { timestamp: requestTimestamp }),
      visibleOutputs: pendingVisibleOutputs,
    });
    pendingVisibleOutputs = [];
    pendingToolCallsCount = 0;
  }

  const retention: MeasuredContextHiddenOutputRetention =
    !hasUsageRecords &&
    currentModel !== undefined &&
    LEGACY_TOOL_LOOP_MODEL_PATTERN.test(currentModel)
      ? "tool_loop"
      : "full";

  const hasBaseInstructionsInActiveWindow =
    latestBaseInstructions !== undefined &&
    hasMatchingBaseInstructionsInActiveWindow(entries, latestBaseInstructions);

  const baselineSetupParts: ReadonlyArray<MeasuredTranscriptPart> =
    latestBaseInstructions === undefined || hasBaseInstructionsInActiveWindow
      ? []
      : [
          {
            partId: "codex:base_instructions",
            slot: "system",
            wire: "system.base_instructions",
            role: "system",
            cat: "baseline",
            title: "Codex base instructions",
            text: latestBaseInstructions.textPreview,
            chars: latestBaseInstructions.chars,
            estTokens: latestBaseInstructions.estTokens,
            meta: "session_meta",
          },
        ];

  return buildMeasuredTranscriptContext({
    fingerprint,
    entries,
    requests,
    hiddenOutputRetention: retention,
    ...(baselineSetupParts.length > 0 ? { baselineSetupParts } : {}),
  });
}

function hasMatchingBaseInstructionsInActiveWindow(
  entries: ReadonlyArray<TranscriptEntryDescriptor>,
  baseInstructions: {
    readonly textPreview: string;
    readonly chars: number;
  },
): boolean {
  let windowStart = 0;
  for (let idx = entries.length - 1; idx >= 0; idx -= 1) {
    if (entries[idx]?.isCompaction === true) {
      windowStart = idx + 1;
      break;
    }
  }
  for (let idx = windowStart; idx < entries.length; idx += 1) {
    const entry = entries[idx]!;
    if (
      entry.wire === "system.prompt" &&
      entry.chars === baseInstructions.chars &&
      entry.previewText === baseInstructions.textPreview
    ) {
      return true;
    }
  }
  return false;
}

function matchesCodexRolloutFile(fileName: string, threadId: string): boolean {
  if (!fileName.startsWith("rollout-") || !fileName.endsWith(".jsonl")) return false;
  return fileName.endsWith(`-${threadId}.jsonl`) || fileName.includes(`-${threadId}_`);
}

function buildHintDateBuckets(
  createdAtMs: number | undefined,
): ReadonlyArray<readonly [string, string, string]> {
  if (createdAtMs === undefined || !Number.isFinite(createdAtMs)) return [];
  const seen = new Set<string>();
  const buckets: Array<readonly [string, string, string]> = [];
  // Checking UTC day ±1 covers every local timezone offset (-12h..+14h) without constructing global Date.
  for (const offsetMs of [0, -86_400_000, 86_400_000]) {
    const parts = DateTime.toPartsUtc(DateTime.makeUnsafe(createdAtMs + offsetMs));
    const tuple: readonly [string, string, string] = [
      String(parts.year),
      String(parts.month).padStart(2, "0"),
      String(parts.day).padStart(2, "0"),
    ];
    const key = tuple.join("/");
    if (!seen.has(key)) {
      seen.add(key);
      buckets.push(tuple);
    }
  }
  return buckets;
}

export interface CodexContextTranscriptTarget {
  readonly codexHome: string;
  readonly threadId: string;
  readonly createdAtMs?: number;
}

interface CodexContextTranscriptReader {
  readonly stat: (
    target: CodexContextTranscriptTarget,
  ) => Effect.Effect<MeasuredTranscriptFingerprint | undefined>;
  readonly read: (
    target: CodexContextTranscriptTarget,
    preResolvedFingerprint?: MeasuredTranscriptFingerprint,
  ) => Effect.Effect<MeasuredTranscriptContext | undefined>;
}

/**
 * Creates a read-only, incrementally cached reader for Codex rollout JSONL files under
 * `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*-<threadId>.jsonl`.
 */
export function makeCodexContextTranscriptReader(): CodexContextTranscriptReader {
  const jsonlCache = makeIncrementalJsonlCache({ parseLine: parseCodexLine });
  const pathCache = makeLruCache<string, ReadonlyArray<string>>(32);

  const findInDir = async (
    codexRoot: string,
    dirSegments: ReadonlyArray<string>,
    threadId: string,
  ): Promise<
    | { readonly segments: ReadonlyArray<string>; readonly fp: MeasuredTranscriptFingerprint }
    | undefined
  > => {
    const dirPath = NodePath.join(codexRoot, ...dirSegments);
    const dirEntries = await NodeFSP.readdir(dirPath).catch(() => [] as Array<string>);
    let newest:
      | { readonly segments: ReadonlyArray<string>; readonly fp: MeasuredTranscriptFingerprint }
      | undefined;
    for (const entry of dirEntries) {
      if (!matchesCodexRolloutFile(entry, threadId)) continue;
      const segments = [...dirSegments, entry];
      const fp = await statSafeTranscriptFile(codexRoot, segments);
      if (fp === undefined) continue;
      if (newest === undefined || fp.mtimeMs > newest.fp.mtimeMs) {
        newest = { segments, fp };
      }
    }
    return newest;
  };

  const resolveFingerprint = async (
    target: CodexContextTranscriptTarget,
  ): Promise<MeasuredTranscriptFingerprint | undefined> => {
    if (!isSafePathSegment(target.threadId)) return undefined;
    const codexRoot = await resolveCanonicalRoot(target.codexHome);
    if (codexRoot === undefined) return undefined;
    const cacheKey = `${codexRoot}\0${target.threadId}`;

    const cachedSegments = pathCache.get(cacheKey);
    if (cachedSegments !== undefined) {
      const hit = await statSafeTranscriptFile(codexRoot, cachedSegments);
      if (hit !== undefined) return hit;
      pathCache.delete(cacheKey);
    }

    for (const [year, month, day] of buildHintDateBuckets(target.createdAtMs)) {
      const found = await findInDir(codexRoot, ["sessions", year, month, day], target.threadId);
      if (found !== undefined) {
        pathCache.set(cacheKey, found.segments);
        return found.fp;
      }
    }

    let dirReads = 0;
    const sessionsDir = NodePath.join(codexRoot, "sessions");
    const years = (await NodeFSP.readdir(sessionsDir).catch(() => [] as Array<string>))
      .filter((entry) => /^\d{4}$/u.test(entry))
      .toSorted()
      .toReversed();
    for (const year of years) {
      if (dirReads >= MAX_FALLBACK_DIR_READS) break;
      dirReads += 1;
      const months = (
        await NodeFSP.readdir(NodePath.join(sessionsDir, year)).catch(() => [] as Array<string>)
      )
        .filter((entry) => /^\d{2}$/u.test(entry))
        .toSorted()
        .toReversed();
      for (const month of months) {
        if (dirReads >= MAX_FALLBACK_DIR_READS) break;
        dirReads += 1;
        const days = (
          await NodeFSP.readdir(NodePath.join(sessionsDir, year, month)).catch(
            () => [] as Array<string>,
          )
        )
          .filter((entry) => /^\d{2}$/u.test(entry))
          .toSorted()
          .toReversed();
        for (const day of days) {
          if (dirReads >= MAX_FALLBACK_DIR_READS) break;
          dirReads += 1;
          const found = await findInDir(codexRoot, ["sessions", year, month, day], target.threadId);
          if (found !== undefined) {
            pathCache.set(cacheKey, found.segments);
            return found.fp;
          }
        }
      }
    }

    const archived = await findInDir(codexRoot, ["archived_sessions"], target.threadId);
    if (archived !== undefined) {
      pathCache.set(cacheKey, archived.segments);
      return archived.fp;
    }
    return undefined;
  };

  const stat = Effect.fn("CodexContextTranscriptReader.stat")(function* (
    target: CodexContextTranscriptTarget,
  ): Effect.fn.Return<MeasuredTranscriptFingerprint | undefined> {
    return yield* Effect.tryPromise({
      try: () => resolveFingerprint(target),
      catch: (cause) => new ContextTranscriptReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => undefined));
  });

  const read = Effect.fn("CodexContextTranscriptReader.read")(function* (
    target: CodexContextTranscriptTarget,
    preResolvedFingerprint?: MeasuredTranscriptFingerprint,
  ): Effect.fn.Return<MeasuredTranscriptContext | undefined> {
    const fingerprint = preResolvedFingerprint ?? (yield* stat(target));
    if (fingerprint === undefined) return undefined;

    return yield* Effect.tryPromise({
      try: async () => {
        const result = await jsonlCache.read(fingerprint);
        if (result === undefined) return undefined;
        return buildMeasuredContextFromCodexRecords(result.records, result.fingerprint);
      },
      catch: (cause) => new ContextTranscriptReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => undefined));
  });

  return { stat, read };
}
