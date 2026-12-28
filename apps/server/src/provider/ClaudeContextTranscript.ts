// oxlint-disable effecttsgo/node-builtin-import -- bounded directory lookup under canonical projects root requires node:fs/promises.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  ContextInsightCategoryId,
  ContextInsightRawSlot,
} from "@t3tools/contracts/contextInsight";
import { estimateContextTokens } from "@t3tools/shared/contextInsight";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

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

const SHELL_TOOLS = new Set(["bash", "killshell", "bashoutput"]);
const FILE_TOOLS = new Set([
  "read",
  "edit",
  "write",
  "multiedit",
  "glob",
  "grep",
  "ls",
  "notebookedit",
]);
const AGENT_TOOLS = new Set([
  "agent",
  "task",
  "taskoutput",
  "taskstop",
  "sendmessage",
  "teamcreate",
  "teamdelete",
]);
const NOTICE_TOOLS = new Set([
  "todowrite",
  "taskcreate",
  "taskupdate",
  "tasklist",
  "taskget",
  "askuserquestion",
  "enterplanmode",
  "exitplanmode",
]);

// Internal diagnostic/metadata snapshots written to Claude transcripts that are not injected as new prompt entries.
const IGNORED_ATTACHMENT_TYPES = new Set([
  "credential_org",
  "model",
  "auto_mode",
  "command_permissions",
]);
const SYSTEM_PROMPT_DYNAMIC_BOUNDARY = "__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__";
const BASELINE_ATTACHMENT_TYPES = new Set([
  "deferred_tools_delta",
  "deferred_tools_record",
  "agent_listing_delta",
]);

interface ParsedClaudeToolUse {
  readonly toolUseId: string;
  readonly name: string;
  readonly cat: ContextInsightCategoryId;
  readonly title: string;
  readonly argsPreview: string;
  readonly chars: number;
  readonly estTokens: number;
}

interface ParsedClaudeToolResult {
  readonly toolUseId: string;
  readonly isError: boolean;
  readonly textPreview: string;
  readonly chars: number;
  readonly estTokens: number;
  readonly images: ReadonlyArray<ParsedTranscriptImage>;
}

interface ParsedClaudeInstructionFile {
  readonly filePath: string | null;
  readonly textPreview: string;
  readonly chars: number;
  readonly estTokens: number;
}

interface ParsedClaudePromptSegment {
  readonly textPreview: string;
  readonly chars: number;
  readonly estTokens: number;
}

interface RecordChainLinks {
  readonly uuid?: string;
  readonly parentUuid?: string;
  readonly logicalParentUuid?: string;
}

type ParsedClaudeRecord = RecordChainLinks &
  (
    | { readonly kind: "link" }
    | {
        readonly kind: "prompt_snapshot";
        readonly builtin?: ParsedClaudePromptSegment;
        readonly t3?: ParsedClaudePromptSegment;
      }
    | {
        readonly kind: "compaction";
        readonly timestamp?: string;
        readonly preTokens?: number;
        readonly postTokens?: number;
      }
    | {
        readonly kind: "assistant";
        readonly messageId: string;
        readonly model?: string;
        readonly isSyntheticOrError: boolean;
        readonly timestamp?: string;
        readonly inputTokens: number;
        readonly cacheWriteTokens: number;
        readonly cacheReadTokens: number;
        readonly outputTokens: number;
        readonly thinkingPreview: string;
        readonly thinkingChars: number;
        readonly thinkingEstTokens: number;
        readonly textPreview: string;
        readonly textChars: number;
        readonly textEstTokens: number;
        readonly textTitle: string;
        readonly toolUses: ReadonlyArray<ParsedClaudeToolUse>;
      }
    | {
        readonly kind: "user";
        readonly timestamp?: string;
        readonly isCompactSummary: boolean;
        readonly isMeta: boolean;
        readonly textPreview: string;
        readonly textChars: number;
        readonly textEstTokens: number;
        readonly textTitle: string;
        readonly images: ReadonlyArray<ParsedTranscriptImage>;
        readonly toolResults: ReadonlyArray<ParsedClaudeToolResult>;
      }
    | {
        readonly kind: "attachment";
        readonly timestamp?: string;
        readonly attachmentType: string;
        readonly title: string;
        readonly textPreview: string;
        readonly chars: number;
        readonly estTokens: number;
        readonly instructionFiles?: ReadonlyArray<ParsedClaudeInstructionFile>;
      }
  );

export function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/gu, "-");
}

export function classifyClaudeToolCategory(name: string): ContextInsightCategoryId {
  const lower = name.trim().toLowerCase();
  if (SHELL_TOOLS.has(lower)) return "shell";
  if (FILE_TOOLS.has(lower)) return "files";
  if (AGENT_TOOLS.has(lower)) return "agents";
  if (NOTICE_TOOLS.has(lower)) return "notices";
  return "codemode";
}

function formatClaudeToolTitle(name: string, input: unknown): string {
  const trimmed = name.trim() || "Tool call";
  const lower = trimmed.toLowerCase();
  const record = Predicate.isObject(input) ? (input as Record<string, unknown>) : null;
  if (record === null) return trimmed;

  if (SHELL_TOOLS.has(lower)) {
    const command = pickStringArg(record, ["command", "description"]);
    if (command !== null) return firstLinePreview(command, 80);
  }
  if (FILE_TOOLS.has(lower)) {
    const filePath = pickStringArg(record, ["file_path", "path", "pattern", "notebook_path"]);
    if (filePath !== null) return `${trimmed} ${shortFileLabel(filePath)}`;
  }
  if (AGENT_TOOLS.has(lower)) {
    const desc = pickStringArg(record, ["description", "name", "subagent_type"]);
    if (desc !== null) return `${trimmed} ${firstLinePreview(desc, 60)}`;
  }
  return trimmed;
}

function extractImageBlock(block: Record<string, unknown>): ParsedTranscriptImage | null {
  if (block.type !== "image") return null;
  const source = asRecord(block.source);
  if (source !== null && source.type === "base64" && typeof source.data === "string") {
    const mimeType = typeof source.media_type === "string" ? source.media_type : "image/png";
    const sizeBytes = estimateBase64DecodedBytes(source.data);
    return { mimeType, sizeBytes, estTokens: estimateImageTokens(sizeBytes) };
  }
  if (typeof block.data === "string") {
    const mimeType = typeof block.mimeType === "string" ? block.mimeType : "image/png";
    const sizeBytes = estimateBase64DecodedBytes(block.data);
    return { mimeType, sizeBytes, estTokens: estimateImageTokens(sizeBytes) };
  }
  return { mimeType: "image/png", sizeBytes: 0, estTokens: estimateImageTokens(0) };
}

function extractAttachmentText(att: Record<string, unknown>, type: string): string {
  if (type === "hook_success") {
    return [att.content, att.stdout, att.stderr]
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .join("\n");
  }
  if (type === "async_hook_response") {
    const response =
      typeof att.response === "string"
        ? att.response
        : att.response !== undefined
          ? stringifyArgs(att.response)
          : "";
    return [att.stdout, att.stderr, response]
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .join("\n");
  }
  if (type === "queued_command") {
    return typeof att.prompt === "string" ? att.prompt : stringifyArgs(att.prompt);
  }
  if (type === "deferred_tools_delta" || type === "agent_listing_delta") {
    if (Array.isArray(att.addedLines)) {
      return att.addedLines
        .filter((entry): entry is string => typeof entry === "string")
        .join("\n");
    }
  }
  if (type === "mcp_instructions_delta" && att.addedBlocks !== undefined) {
    return stringifyArgs(att.addedBlocks);
  }
  if (type === "skill_listing" && typeof att.content === "string") {
    return att.content;
  }
  if (type === "instructions" && att.files !== undefined) {
    return stringifyArgs(att.files);
  }
  if (type === "edited_text_file" && typeof att.snippet === "string") {
    return att.snippet;
  }
  if (typeof att.content === "string" && att.content.length > 0) {
    return att.content;
  }
  return stringifyArgs(att);
}

function extractInstructionFiles(att: Record<string, unknown>): Array<ParsedClaudeInstructionFile> {
  if (!Array.isArray(att.files)) return [];
  const files: Array<ParsedClaudeInstructionFile> = [];
  for (const rawFile of att.files) {
    const file = asRecord(rawFile);
    if (file === null) continue;
    const filePath = pickStringArg(file, ["path", "filePath", "name"]);
    const content = typeof file.content === "string" ? file.content : stringifyArgs(file);
    if (content.length === 0) continue;
    files.push({
      filePath,
      textPreview: retainPreviewText(content),
      chars: content.length,
      estTokens: estimateContextTokens(content),
    });
  }
  return files;
}

function isInsideDir(candidate: string, dir: string): boolean {
  const rel = NodePath.relative(NodePath.resolve(dir), NodePath.resolve(candidate));
  return (
    rel.length === 0 ||
    (rel !== ".." && !rel.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(rel))
  );
}

function classifyInstructionFileCat(
  filePath: string | null,
  configDir: string,
  cwd: string | null,
): "agents_local" | "agents_global" {
  if (filePath === null) return "agents_local";
  if (
    isInsideDir(filePath, configDir) ||
    filePath.includes(`${NodePath.sep}.claude${NodePath.sep}`)
  ) {
    return "agents_global";
  }
  if (cwd !== null && cwd.length > 0) {
    const dir = NodePath.dirname(filePath);
    if (isInsideDir(filePath, cwd) || isInsideDir(cwd, dir)) return "agents_local";
  }
  return "agents_local";
}

function classifyAttachmentMapping(type: string): {
  readonly cat: ContextInsightCategoryId;
  readonly slot: ContextInsightRawSlot;
  readonly wire: string;
} {
  if (type === "skill_listing") {
    return { cat: "skills", slot: "system", wire: "system.skill" };
  }
  if (type === "mcp_instructions_delta") {
    return { cat: "mcp", slot: "system", wire: "system.mcp_server" };
  }
  if (BASELINE_ATTACHMENT_TYPES.has(type)) {
    return { cat: "baseline", slot: "system", wire: "system.baseline" };
  }
  return { cat: "notices", slot: "messages", wire: "message.system_notice" };
}

function parseClaudeLine(lineText: string): ParsedClaudeRecord | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(lineText);
  } catch {
    return undefined;
  }
  const obj = asRecord(raw);
  if (obj === null || obj.isSidechain === true) return undefined;

  const type = typeof obj.type === "string" ? obj.type : "";
  const timestamp = typeof obj.timestamp === "string" ? obj.timestamp : undefined;
  const links: RecordChainLinks = {
    ...(typeof obj.uuid === "string" && obj.uuid.length > 0 ? { uuid: obj.uuid } : {}),
    ...(typeof obj.parentUuid === "string" && obj.parentUuid.length > 0
      ? { parentUuid: obj.parentUuid }
      : {}),
    ...(typeof obj.logicalParentUuid === "string" && obj.logicalParentUuid.length > 0
      ? { logicalParentUuid: obj.logicalParentUuid }
      : {}),
  };

  const linkFallback = (): ParsedClaudeRecord | undefined =>
    links.uuid !== undefined ? { ...links, kind: "link" } : undefined;

  if (type === "system" && obj.subtype === "compact_boundary") {
    const meta = asRecord(obj.compactMetadata);
    const preTokens =
      meta !== null && typeof meta.preTokens === "number" && Number.isFinite(meta.preTokens)
        ? Math.max(0, Math.round(meta.preTokens))
        : undefined;
    const postTokens =
      meta !== null && typeof meta.postTokens === "number" && Number.isFinite(meta.postTokens)
        ? Math.max(0, Math.round(meta.postTokens))
        : undefined;
    return {
      ...links,
      kind: "compaction",
      ...(timestamp === undefined ? {} : { timestamp }),
      ...(preTokens === undefined ? {} : { preTokens }),
      ...(postTokens === undefined ? {} : { postTokens }),
    };
  }

  if (type === "assistant") {
    const message = asRecord(obj.message);
    if (message === null) return undefined;
    const messageId = typeof message.id === "string" ? message.id : "";
    if (messageId.length === 0) return undefined;
    const model = typeof message.model === "string" ? message.model : undefined;
    const usage = asRecord(message.usage);
    const inputTokens = usage !== null ? numberOrZero(usage.input_tokens) : 0;
    const cacheWriteTokens = usage !== null ? numberOrZero(usage.cache_creation_input_tokens) : 0;
    const cacheReadTokens = usage !== null ? numberOrZero(usage.cache_read_input_tokens) : 0;
    const outputTokens = usage !== null ? numberOrZero(usage.output_tokens) : 0;
    const isSyntheticOrError =
      obj.isApiErrorMessage === true ||
      model === "<synthetic>" ||
      inputTokens + cacheWriteTokens + cacheReadTokens === 0;

    const thinkingParts: Array<string> = [];
    const textParts: Array<string> = [];
    const toolUses: Array<ParsedClaudeToolUse> = [];
    const content = message.content;

    if (typeof content === "string" && content.length > 0) {
      textParts.push(content);
    } else if (Array.isArray(content)) {
      for (const rawBlock of content) {
        const block = asRecord(rawBlock);
        if (block === null) continue;
        if (block.type === "thinking" && typeof block.thinking === "string") {
          if (block.thinking.length > 0) thinkingParts.push(block.thinking);
        } else if (block.type === "text" && typeof block.text === "string") {
          if (block.text.length > 0) textParts.push(block.text);
        } else if (block.type === "tool_use" && typeof block.name === "string") {
          const toolUseId = typeof block.id === "string" ? block.id : "";
          const argsText = stringifyArgs(block.input);
          const fullText = argsText.length > 0 ? `${block.name}\n${argsText}` : block.name;
          toolUses.push({
            toolUseId,
            name: block.name,
            cat: classifyClaudeToolCategory(block.name),
            title: formatClaudeToolTitle(block.name, block.input),
            argsPreview: retainPreviewText(argsText),
            chars: argsText.length,
            estTokens: estimateContextTokens(fullText),
          });
        }
      }
    }

    const thinkingJoined = thinkingParts.join("\n\n");
    const textJoined = textParts.join("\n\n");
    return {
      ...links,
      kind: "assistant",
      messageId,
      ...(model === undefined ? {} : { model }),
      isSyntheticOrError,
      ...(timestamp === undefined ? {} : { timestamp }),
      inputTokens,
      cacheWriteTokens,
      cacheReadTokens,
      outputTokens,
      thinkingPreview: retainPreviewText(thinkingJoined),
      thinkingChars: thinkingJoined.length,
      thinkingEstTokens: estimateContextTokens(thinkingJoined),
      textPreview: retainPreviewText(textJoined),
      textChars: textJoined.length,
      textEstTokens: estimateContextTokens(textJoined),
      textTitle: firstLinePreview(textJoined),
      toolUses,
    };
  }

  if (type === "user") {
    const message = asRecord(obj.message);
    if (message === null) return undefined;
    const isCompactSummary = obj.isCompactSummary === true;
    const isMeta = obj.isMeta === true;
    const content = message.content;

    const textParts: Array<string> = [];
    const images: Array<ParsedTranscriptImage> = [];
    const toolResults: Array<ParsedClaudeToolResult> = [];

    if (typeof content === "string") {
      if (content.length > 0) textParts.push(content);
    } else if (Array.isArray(content)) {
      for (const rawBlock of content) {
        const block = asRecord(rawBlock);
        if (block === null) continue;
        if (block.type === "text" && typeof block.text === "string") {
          if (block.text.length > 0) textParts.push(block.text);
        } else if (block.type === "image") {
          const img = extractImageBlock(block);
          if (img !== null) images.push(img);
        } else if (block.type === "tool_result") {
          const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
          const isError = block.is_error === true;
          const resTexts: Array<string> = [];
          const resImages: Array<ParsedTranscriptImage> = [];
          if (typeof block.content === "string") {
            resTexts.push(block.content);
          } else if (Array.isArray(block.content)) {
            for (const rawSub of block.content) {
              const sub = asRecord(rawSub);
              if (sub === null) continue;
              if (sub.type === "text" && typeof sub.text === "string") {
                resTexts.push(sub.text);
              } else if (sub.type === "image") {
                const img = extractImageBlock(sub);
                if (img !== null) resImages.push(img);
              } else if (sub.type === "tool_reference" && typeof sub.tool_name === "string") {
                resTexts.push(sub.tool_name);
              } else {
                resTexts.push(stringifyArgs(sub));
              }
            }
          }
          const joined = resTexts.join("\n");
          toolResults.push({
            toolUseId,
            isError,
            textPreview: retainPreviewText(joined),
            chars: joined.length,
            estTokens: estimateContextTokens(joined),
            images: resImages,
          });
        }
      }
    }

    const textJoined = textParts.join("\n\n");
    if (textJoined.length === 0 && images.length === 0 && toolResults.length === 0) {
      return linkFallback();
    }
    return {
      ...links,
      kind: "user",
      ...(timestamp === undefined ? {} : { timestamp }),
      isCompactSummary,
      isMeta,
      textPreview: retainPreviewText(textJoined),
      textChars: textJoined.length,
      textEstTokens: estimateContextTokens(textJoined),
      textTitle: firstLinePreview(textJoined),
      images,
      toolResults,
    };
  }

  if (type === "attachment") {
    const att = asRecord(obj.attachment);
    if (att === null) return linkFallback();
    const attachmentType = typeof att.type === "string" ? att.type : "";
    if (attachmentType.length === 0 || IGNORED_ATTACHMENT_TYPES.has(attachmentType)) {
      return linkFallback();
    }
    if (attachmentType === "prompt_snapshot") {
      if (!Array.isArray(att.systemPrompt)) return linkFallback();
      const builtinSegments: Array<string> = [];
      const t3Segments: Array<string> = [];
      for (const rawSeg of att.systemPrompt) {
        if (typeof rawSeg !== "string") continue;
        const trimmed = rawSeg.trim();
        if (trimmed.length === 0 || trimmed === SYSTEM_PROMPT_DYNAMIC_BOUNDARY) continue;
        if (rawSeg.includes("<runtime_info>") || rawSeg.includes("## T3 Code")) {
          t3Segments.push(rawSeg);
        } else {
          builtinSegments.push(rawSeg);
        }
      }
      const builtinText = builtinSegments.join("\n\n");
      const t3Text = t3Segments.join("\n\n");
      if (builtinText.length === 0 && t3Text.length === 0) return linkFallback();
      return {
        ...links,
        kind: "prompt_snapshot",
        ...(builtinText.length === 0
          ? {}
          : {
              builtin: {
                textPreview: retainPreviewText(builtinText),
                chars: builtinText.length,
                estTokens: estimateContextTokens(builtinText),
              },
            }),
        ...(t3Text.length === 0
          ? {}
          : {
              t3: {
                textPreview: retainPreviewText(t3Text),
                chars: t3Text.length,
                estTokens: estimateContextTokens(t3Text),
              },
            }),
      };
    }
    const instructionFiles =
      attachmentType === "instructions" ? extractInstructionFiles(att) : undefined;
    const text = extractAttachmentText(att, attachmentType);
    if (
      text.trim().length === 0 &&
      (instructionFiles === undefined || instructionFiles.length === 0)
    ) {
      return linkFallback();
    }
    return {
      ...links,
      kind: "attachment",
      ...(timestamp === undefined ? {} : { timestamp }),
      attachmentType,
      title: firstLinePreview(text) || attachmentType,
      textPreview: retainPreviewText(text),
      chars: text.length,
      estTokens: estimateContextTokens(text),
      ...(instructionFiles !== undefined && instructionFiles.length > 0
        ? { instructionFiles }
        : {}),
    };
  }

  return linkFallback();
}

/**
 * Keeps only records on the active `parentUuid` chain from the latest turn leaf so abandoned
 * rewind/resume branches are never double-counted. Passes records through untouched when the
 * transcript carries no `uuid` links.
 */
function filterActiveClaudeBranch(
  records: ReadonlyArray<ParsedClaudeRecord>,
): ReadonlyArray<ParsedClaudeRecord> {
  const byUuid = new Map<string, ParsedClaudeRecord>();
  let latestLeafUuid: string | undefined;
  for (const rec of records) {
    if (rec.uuid === undefined) continue;
    byUuid.set(rec.uuid, rec);
    if (rec.kind === "assistant" || rec.kind === "user" || rec.kind === "compaction") {
      latestLeafUuid = rec.uuid;
    }
  }
  if (latestLeafUuid === undefined) return records;

  const activeUuids = new Set<string>();
  let cursor: string | undefined = latestLeafUuid;
  while (cursor !== undefined && !activeUuids.has(cursor)) {
    activeUuids.add(cursor);
    const node = byUuid.get(cursor);
    if (node === undefined) break;
    cursor = node.parentUuid ?? node.logicalParentUuid;
  }

  // Keep sibling rows sharing an active assistant message.id (parallel tool_use blocks).
  const activeMessageIds = new Set<string>();
  for (const rec of records) {
    if (rec.kind === "assistant" && rec.uuid !== undefined && activeUuids.has(rec.uuid)) {
      activeMessageIds.add(rec.messageId);
    }
  }

  return records.filter(
    (rec) =>
      rec.uuid === undefined ||
      activeUuids.has(rec.uuid) ||
      (rec.kind === "assistant" && activeMessageIds.has(rec.messageId)),
  );
}

interface MergedClaudeAssistant {
  readonly messageId: string;
  readonly model?: string;
  readonly timestamp?: string;
  readonly inputTokens: number;
  readonly cacheWriteTokens: number;
  readonly cacheReadTokens: number;
  readonly outputTokens: number;
  readonly thinkingTexts: Array<string>;
  thinkingChars: number;
  thinkingEstTokens: number;
  readonly textParts: Array<string>;
  textChars: number;
  textEstTokens: number;
  textTitle: string;
  readonly toolUses: Array<ParsedClaudeToolUse>;
}

function buildMeasuredContextFromClaudeRecords(
  rawRecords: ReadonlyArray<ParsedClaudeRecord>,
  fingerprint: MeasuredTranscriptFingerprint,
  target: ClaudeContextTranscriptTarget,
): MeasuredTranscriptContext | undefined {
  if (rawRecords.length === 0) return undefined;
  const records = filterActiveClaudeBranch(rawRecords);

  // Deduplicate assistant rows by `message.id`, anchored at each message's FIRST occurrence so
  // parallel tool_use rows interleaved with tool_result user rows keep all results after the request.
  const assistantById = new Map<string, MergedClaudeAssistant>();
  const firstIndexToMessageId = new Map<number, string>();
  for (let idx = 0; idx < records.length; idx += 1) {
    const rec = records[idx]!;
    if (rec.kind === "link") continue;
    if (rec.kind !== "assistant" || rec.isSyntheticOrError) continue;
    let merged = assistantById.get(rec.messageId);
    if (merged === undefined) {
      merged = {
        messageId: rec.messageId,
        ...(rec.model === undefined ? {} : { model: rec.model }),
        ...(rec.timestamp === undefined ? {} : { timestamp: rec.timestamp }),
        inputTokens: rec.inputTokens,
        cacheWriteTokens: rec.cacheWriteTokens,
        cacheReadTokens: rec.cacheReadTokens,
        outputTokens: rec.outputTokens,
        thinkingTexts: [],
        thinkingChars: 0,
        thinkingEstTokens: 0,
        textParts: [],
        textChars: 0,
        textEstTokens: 0,
        textTitle: "",
        toolUses: [],
      };
      assistantById.set(rec.messageId, merged);
      firstIndexToMessageId.set(idx, rec.messageId);
    }
    if (rec.thinkingChars > 0) {
      merged.thinkingTexts.push(rec.thinkingPreview);
      merged.thinkingChars += rec.thinkingChars;
      merged.thinkingEstTokens += rec.thinkingEstTokens;
    }
    if (rec.textChars > 0) {
      merged.textParts.push(rec.textPreview);
      merged.textChars += rec.textChars;
      merged.textEstTokens += rec.textEstTokens;
      if (merged.textTitle.length === 0) merged.textTitle = rec.textTitle;
    }
    for (const toolUse of rec.toolUses) {
      merged.toolUses.push(toolUse);
    }
  }

  if (assistantById.size === 0) return undefined;

  const entries: Array<TranscriptEntryDescriptor> = [];
  const requests: Array<TranscriptRequestDescriptor> = [];
  const toolInputByUseId = new Map<
    string,
    { readonly inputId: string; readonly toolUse: ParsedClaudeToolUse }
  >();
  let pendingCompactionEntryIndex: number | null = null;
  let latestPromptSnapshot:
    | Extract<ParsedClaudeRecord, { readonly kind: "prompt_snapshot" }>
    | undefined;

  for (let idx = 0; idx < records.length; idx += 1) {
    const rec = records[idx]!;
    if (rec.kind === "link") continue;

    if (rec.kind === "prompt_snapshot") {
      latestPromptSnapshot = rec;
      continue;
    }

    if (rec.kind === "compaction") {
      entries.push({
        id: `claude:${idx}:compaction`,
        cat: "compaction",
        title: "Context compacted",
        estTokens: 0,
        intervalIndex: requests.length,
        isCompaction: true,
        wire: "message.compaction",
        role: "system",
        previewText: "",
        chars: 0,
        ...(rec.preTokens === undefined ? {} : { compactionPreTokens: rec.preTokens }),
        ...(rec.postTokens === undefined ? {} : { compactionPostTokens: rec.postTokens }),
      });
      pendingCompactionEntryIndex = entries.length - 1;
      continue;
    }

    if (rec.kind === "assistant") {
      const messageId = firstIndexToMessageId.get(idx);
      if (messageId === undefined) continue;
      const merged = assistantById.get(messageId)!;
      pendingCompactionEntryIndex = null;

      const promptTokens = merged.inputTokens + merged.cacheWriteTokens + merged.cacheReadTokens;
      const visibleOutputs: Array<TranscriptOutputDescriptor> = [];

      if (merged.thinkingChars > 0) {
        visibleOutputs.push({
          id: `claude:${merged.messageId}:thinking`,
          cat: "reasoning",
          title: "Thinking",
          estTokens: merged.thinkingEstTokens,
          wire: "message.reasoning",
          role: "assistant",
          previewText: retainPreviewText(merged.thinkingTexts.join("\n\n")),
          chars: merged.thinkingChars,
        });
      }
      if (merged.textChars > 0) {
        visibleOutputs.push({
          id: `claude:${merged.messageId}:assistant`,
          cat: "chat",
          title: merged.textTitle || "Assistant message",
          estTokens: merged.textEstTokens,
          wire: "message.assistant",
          role: "assistant",
          previewText: retainPreviewText(merged.textParts.join("\n\n")),
          chars: merged.textChars,
        });
      }
      for (const [callIdx, toolUse] of merged.toolUses.entries()) {
        const inputId = `claude:${merged.messageId}:tool:${callIdx}:in`;
        visibleOutputs.push({
          id: inputId,
          cat: toolUse.cat,
          title: toolUse.title,
          estTokens: toolUse.estTokens,
          wire: `tool.${toolUse.name}`,
          role: "tool",
          previewText: toolUse.argsPreview,
          chars: toolUse.chars,
          toolName: toolUse.name,
          isToolInput: true,
        });
        if (toolUse.toolUseId.length > 0) {
          toolInputByUseId.set(toolUse.toolUseId, { inputId, toolUse });
        }
      }

      requests.push({
        id: `claude:${merged.messageId}`,
        promptTokens,
        outputTokens: merged.outputTokens,
        endsTurn: merged.toolUses.length === 0,
        newInputTokens: merged.inputTokens,
        cacheReadTokens: merged.cacheReadTokens,
        cacheWriteTokens: merged.cacheWriteTokens,
        ...(merged.model === undefined ? {} : { model: merged.model }),
        ...(merged.timestamp === undefined ? {} : { timestamp: merged.timestamp }),
        visibleOutputs,
      });
      continue;
    }

    if (rec.kind === "attachment") {
      if (rec.attachmentType === "instructions" && rec.instructionFiles !== undefined) {
        for (const [fileIdx, file] of rec.instructionFiles.entries()) {
          const cat = classifyInstructionFileCat(file.filePath, target.configDir, target.cwd);
          entries.push({
            id: `claude:${idx}:instr:${fileIdx}`,
            cat,
            slot: "system",
            wire: "system.instruction_source",
            role: "system",
            title: file.filePath !== null ? shortFileLabel(file.filePath) : "Instructions",
            estTokens: file.estTokens,
            intervalIndex: requests.length,
            previewText: file.textPreview,
            chars: file.chars,
            ...(file.filePath === null ? {} : { meta: file.filePath }),
          });
        }
        continue;
      }

      const mapped = classifyAttachmentMapping(rec.attachmentType);
      entries.push({
        id: `claude:${idx}:att`,
        cat: mapped.cat,
        slot: mapped.slot,
        wire: mapped.wire,
        role: "system",
        title: rec.title,
        estTokens: rec.estTokens,
        intervalIndex: requests.length,
        previewText: rec.textPreview,
        chars: rec.chars,
      });
      continue;
    }

    if (rec.isCompactSummary) {
      if (pendingCompactionEntryIndex !== null) {
        const existing = entries[pendingCompactionEntryIndex]!;
        entries[pendingCompactionEntryIndex] = {
          ...existing,
          estTokens: rec.textEstTokens,
          previewText: rec.textPreview,
          chars: rec.textChars,
        };
        pendingCompactionEntryIndex = null;
      } else {
        entries.push({
          id: `claude:${idx}:compaction`,
          cat: "compaction",
          title: "Context compacted",
          estTokens: rec.textEstTokens,
          intervalIndex: requests.length,
          isCompaction: true,
          wire: "message.compaction",
          role: "system",
          previewText: rec.textPreview,
          chars: rec.textChars,
        });
      }
      continue;
    }

    if (rec.textChars > 0) {
      entries.push({
        id: `claude:${idx}:user`,
        cat: rec.isMeta ? "notices" : "chat",
        title: rec.textTitle || (rec.isMeta ? "System notice" : "User message"),
        estTokens: rec.textEstTokens,
        intervalIndex: requests.length,
        wire: rec.isMeta ? "message.system_notice" : "message.user",
        role: rec.isMeta ? "system" : "user",
        previewText: rec.textPreview,
        chars: rec.textChars,
      });
    }

    for (const [imgIdx, img] of rec.images.entries()) {
      const title = `Image (${img.mimeType})`;
      entries.push({
        id: `claude:${idx}:img:${imgIdx}`,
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

    for (const [resIdx, res] of rec.toolResults.entries()) {
      const paired = res.toolUseId.length > 0 ? toolInputByUseId.get(res.toolUseId) : undefined;
      if (res.chars > 0 || res.images.length === 0) {
        entries.push({
          id: `claude:${idx}:tr:${resIdx}`,
          cat: paired?.toolUse.cat ?? "codemode",
          title: paired?.toolUse.title ?? (firstLinePreview(res.textPreview) || "Tool output"),
          estTokens: res.estTokens,
          intervalIndex: requests.length,
          wire: paired ? `tool.${paired.toolUse.name}` : "tool.result",
          role: "tool",
          previewText: res.textPreview,
          chars: res.chars,
          isError: res.isError,
          ...(paired === undefined
            ? {}
            : { pairedToolInputId: paired.inputId, toolName: paired.toolUse.name }),
        });
      }

      for (const [imgIdx, img] of res.images.entries()) {
        const label = paired?.toolUse.title ?? "Tool image";
        entries.push({
          id: `claude:${idx}:tr:${resIdx}:img:${imgIdx}`,
          cat: "media",
          title: label,
          estTokens: img.estTokens,
          intervalIndex: requests.length,
          wire: paired ? `tool.${paired.toolUse.name}.image` : "tool.image",
          role: "tool",
          previewText: `${label} (${img.mimeType}, ${formatBytes(img.sizeBytes)})`,
          chars: 0,
          image: img,
        });
      }
    }
  }

  const baselineSetupParts: Array<MeasuredTranscriptPart> = [];
  if (latestPromptSnapshot !== undefined) {
    const { builtin, t3 } = latestPromptSnapshot;
    if (builtin !== undefined && t3 !== undefined) {
      baselineSetupParts.push(
        {
          partId: "claude:system_prompt",
          slot: "system",
          wire: "system.base_instructions",
          role: "system",
          cat: "baseline",
          title: "Claude system prompt",
          text: builtin.textPreview,
          chars: builtin.chars,
          estTokens: builtin.estTokens,
          meta: "prompt_snapshot",
        },
        {
          partId: "claude:t3_instructions",
          slot: "system",
          wire: "system.prompt",
          role: "system",
          cat: "baseline",
          title: "T3 Code system instructions",
          text: t3.textPreview,
          chars: t3.chars,
          estTokens: t3.estTokens,
          meta: "prompt_snapshot",
        },
      );
    } else if (builtin !== undefined) {
      baselineSetupParts.push({
        partId: "claude:system_prompt",
        slot: "system",
        wire: "system.prompt",
        role: "system",
        cat: "baseline",
        title: "Claude system prompt",
        text: builtin.textPreview,
        chars: builtin.chars,
        estTokens: builtin.estTokens,
        meta: "prompt_snapshot",
      });
    } else if (t3 !== undefined) {
      baselineSetupParts.push({
        partId: "claude:t3_instructions",
        slot: "system",
        wire: "system.prompt",
        role: "system",
        cat: "baseline",
        title: "T3 Code system instructions",
        text: t3.textPreview,
        chars: t3.chars,
        estTokens: t3.estTokens,
        meta: "prompt_snapshot",
      });
    }
  }

  return buildMeasuredTranscriptContext({
    fingerprint,
    entries,
    requests,
    hiddenOutputRetention: "full",
    ...(baselineSetupParts.length > 0 ? { baselineSetupParts } : {}),
  });
}

export interface ClaudeContextTranscriptTarget {
  readonly configDir: string;
  readonly sessionId: string;
  readonly cwd: string | null;
}

interface ClaudeContextTranscriptReader {
  readonly stat: (
    target: ClaudeContextTranscriptTarget,
  ) => Effect.Effect<MeasuredTranscriptFingerprint | undefined>;
  readonly read: (
    target: ClaudeContextTranscriptTarget,
    preResolvedFingerprint?: MeasuredTranscriptFingerprint,
  ) => Effect.Effect<MeasuredTranscriptContext | undefined>;
}

/**
 * Creates a read-only, incrementally cached reader for Claude Code JSONL transcripts under
 * `<configDir>/projects/<cwd-slug>/<sessionId>.jsonl`.
 */
export function makeClaudeContextTranscriptReader(): ClaudeContextTranscriptReader {
  const jsonlCache = makeIncrementalJsonlCache({ parseLine: parseClaudeLine });
  const slugCache = makeLruCache<string, string>(32);

  const resolveFingerprint = async (
    target: ClaudeContextTranscriptTarget,
  ): Promise<MeasuredTranscriptFingerprint | undefined> => {
    if (!isSafePathSegment(target.sessionId)) return undefined;
    const projectsRoot = await resolveCanonicalRoot(NodePath.join(target.configDir, "projects"));
    if (projectsRoot === undefined) return undefined;
    const fileName = `${target.sessionId}.jsonl`;
    const cacheKey = `${projectsRoot}\0${target.sessionId}`;

    const cachedSlug = slugCache.get(cacheKey);
    if (cachedSlug !== undefined) {
      const hit = await statSafeTranscriptFile(projectsRoot, [cachedSlug, fileName]);
      if (hit !== undefined) return hit;
      slugCache.delete(cacheKey);
    }

    if (target.cwd !== null && target.cwd.length > 0) {
      const candidateSlugs = new Set<string>([claudeProjectSlug(target.cwd)]);
      const canonicalCwd = await resolveCanonicalRoot(target.cwd);
      if (canonicalCwd !== undefined) {
        candidateSlugs.add(claudeProjectSlug(canonicalCwd));
      }
      for (const slug of candidateSlugs) {
        const direct = await statSafeTranscriptFile(projectsRoot, [slug, fileName]);
        if (direct !== undefined) {
          slugCache.set(cacheKey, slug);
          return direct;
        }
      }
    }

    // Fallback scan of immediate project directories when cwd changed or is unavailable.
    const dirEntries = await NodeFSP.readdir(projectsRoot).catch(() => [] as Array<string>);
    let newest: { readonly slug: string; readonly fp: MeasuredTranscriptFingerprint } | undefined;
    for (const dirName of dirEntries) {
      const candidate = await statSafeTranscriptFile(projectsRoot, [dirName, fileName]);
      if (candidate === undefined) continue;
      if (newest === undefined || candidate.mtimeMs > newest.fp.mtimeMs) {
        newest = { slug: dirName, fp: candidate };
      }
    }
    if (newest !== undefined) {
      slugCache.set(cacheKey, newest.slug);
      return newest.fp;
    }
    return undefined;
  };

  const stat = Effect.fn("ClaudeContextTranscriptReader.stat")(function* (
    target: ClaudeContextTranscriptTarget,
  ): Effect.fn.Return<MeasuredTranscriptFingerprint | undefined> {
    return yield* Effect.tryPromise({
      try: () => resolveFingerprint(target),
      catch: (cause) => new ContextTranscriptReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => undefined));
  });

  const read = Effect.fn("ClaudeContextTranscriptReader.read")(function* (
    target: ClaudeContextTranscriptTarget,
    preResolvedFingerprint?: MeasuredTranscriptFingerprint,
  ): Effect.fn.Return<MeasuredTranscriptContext | undefined> {
    const fingerprint = preResolvedFingerprint ?? (yield* stat(target));
    if (fingerprint === undefined) return undefined;

    return yield* Effect.tryPromise({
      try: async () => {
        const result = await jsonlCache.read(fingerprint);
        if (result === undefined) return undefined;
        return buildMeasuredContextFromClaudeRecords(result.records, result.fingerprint, target);
      },
      catch: (cause) => new ContextTranscriptReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => undefined));
  });

  return { stat, read };
}
