import { mcpServerTransportSummary } from "@t3tools/contracts/agentTools";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  type ContextInsightBucket,
  type ContextInsightBucketItem,
  type ContextInsightCategoryId,
  type ContextInsightFidelity,
  type ContextInsightMediaSummary,
  type ContextInsightPartMedia,
  type ContextInsightPartPayload,
  type ContextInsightPartSection,
  type ContextInsightRawIndexItem,
  type ContextInsightRawSectionTokens,
  type ContextInsightRawSlot,
  type ContextInsightStep,
  type ContextInsightWindow,
  OrchestrationV2ContextInsightError,
  type OrchestrationV2GetThreadContextInsightInput,
  type OrchestrationV2GetThreadContextPartInput,
  type ThreadContextInsightSnapshot,
} from "@t3tools/contracts/contextInsight";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { t3AcpPromptWithInstructions } from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  buildRuntimeInstructions,
  buildWorkspaceInstructions,
  PULL_REQUEST_LINKING_INSTRUCTIONS,
} from "@t3tools/provider-core/server/runtimeInstructions";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import {
  computeReconcile,
  CONTEXT_CATEGORY_GROUP,
  distributeIntegerTokens,
  estimateContextTokens,
} from "@t3tools/shared/contextInsight";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import { listExposedT3McpToolsForThread } from "../mcp/t3McpToolCatalog.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { readAntigravityProfileMcpNames } from "../provider/acp/AntigravityAcpSupport.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import { buildCodexAdditionalContext } from "../provider/CodexDeveloperInstructions.ts";
import { makeNativeContextTranscriptReader } from "../provider/NativeContextTranscript.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { makeClaudeQueryOptions } from "./Adapters/ClaudeAdapter.ts";
import { contextBoundaryOrdinal, isScheduledFreshRun } from "./contextBoundary.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const SUPPORTED_DRIVERS = new Set<string>(["claudeAgent", "codex", "antigravity"]);
const BUCKET_TOP_ITEMS_LIMIT = 20;
const MAX_PART_TEXT_CHARS = 120_000;
const MAX_PART_PAYLOAD_BYTES = 256 * 1024;
const MAX_INSTRUCTION_SOURCE_BYTES = 512 * 1024;
const MAX_IMAGE_PREVIEW_BYTES = 4 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 32;
const TRUNCATION_SUFFIX = "\n… (truncated)";
const MEASURED_BASELINE_PART_ID = "measured:baseline";
const RESIDUAL_BASELINE_TITLE = "Provider baseline";
const RESIDUAL_BASELINE_TEXT =
  "Remaining measured provider baseline (built-in system prompt, undeclared rules, and built-in/MCP tool schemas).";

interface InternalPartSection {
  readonly id: "input" | "output" | "error";
  readonly label: string;
  readonly text: string;
  readonly estTokens: number;
}

interface InternalPart {
  readonly partId: string;
  readonly slot: ContextInsightRawSlot;
  readonly wire: string;
  readonly role: string;
  readonly cat: ContextInsightCategoryId;
  readonly title: string;
  readonly text: string | null;
  readonly chars: number;
  readonly estTokens: number;
  readonly meta?: string;
  readonly sections?: ReadonlyArray<InternalPartSection>;
  readonly media?: ReadonlyArray<ContextInsightPartMedia>;
  readonly providerTurnId?: string | null;
  readonly runId?: string | null;
}

interface CachedInsightEntry {
  readonly cacheKey: string;
  readonly snapshot: ThreadContextInsightSnapshot;
  readonly partsById: ReadonlyMap<
    string,
    { readonly part: InternalPart; readonly offsetTokens: number }
  >;
}

export class ThreadContextInsightService extends Context.Service<
  ThreadContextInsightService,
  {
    readonly getThreadContextInsight: (
      input: OrchestrationV2GetThreadContextInsightInput,
    ) => Effect.Effect<ThreadContextInsightSnapshot, OrchestrationV2ContextInsightError>;
    readonly getThreadContextPart: (
      input: OrchestrationV2GetThreadContextPartInput,
    ) => Effect.Effect<ContextInsightPartPayload, OrchestrationV2ContextInsightError>;
  }
>()("t3/orchestration-v2/ThreadContextInsightService") {}

function positiveIntOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

function roundPct(value: number): number {
  return Math.round(value * 100) / 100;
}

function firstLinePreview(text: string, maxLen = 80): string {
  const line =
    text
      .split(/\r?\n/u)
      .map((entry) => entry.trim())
      .find((entry) => entry.length > 0) ?? "";
  if (line.length <= maxLen) return line;
  return `${line.slice(0, maxLen - 1)}…`;
}

function stringifyUnknown(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

interface ExtractedToolImage {
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly name: string;
}

const DATA_IMAGE_URI_PATTERN = /data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]{64,})/gu;

function estimateBase64DecodedBytes(base64: string): number {
  const compact = base64.replace(/\s+/gu, "");
  if (compact.length === 0) return 0;
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeEmbeddedImageValue(
  value: unknown,
  fallbackName: string,
  images: Array<ExtractedToolImage>,
  depth: number,
): { readonly value: unknown; readonly mutated: boolean } {
  if (depth > 8 || value === null || value === undefined) {
    return { value, mutated: false };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("{") || trimmed.startsWith("[")) &&
      (trimmed.includes("base64") || trimmed.includes('"image"') || trimmed.includes("image/"))
    ) {
      try {
        const parsed: unknown = JSON.parse(value);
        const sanitized = sanitizeEmbeddedImageValue(parsed, fallbackName, images, depth + 1);
        if (sanitized.mutated) {
          return { value: sanitized.value, mutated: true };
        }
      } catch {
        // Fall through to data-URI scan.
      }
    }
    if (!value.includes("data:image/")) {
      return { value, mutated: false };
    }
    let mutated = false;
    const replaced = value.replace(
      DATA_IMAGE_URI_PATTERN,
      (_match, mimeType: string, payload: string) => {
        mutated = true;
        const sizeBytes = estimateBase64DecodedBytes(payload);
        images.push({ mimeType, sizeBytes, name: fallbackName });
        return `[image: ${mimeType}, ${formatBytes(sizeBytes)}]`;
      },
    );
    return { value: replaced, mutated };
  }
  if (Array.isArray(value)) {
    let mutated = false;
    const next = value.map((entry) => {
      const sanitized = sanitizeEmbeddedImageValue(entry, fallbackName, images, depth + 1);
      if (sanitized.mutated) mutated = true;
      return sanitized.value;
    });
    return mutated ? { value: next, mutated: true } : { value, mutated: false };
  }
  if (isRecordObject(value)) {
    // MCP image content block: { type: "image", mimeType, data }
    if (value.type === "image" && typeof value.data === "string" && value.data.length >= 64) {
      const mimeType = typeof value.mimeType === "string" ? value.mimeType : "image/png";
      const sizeBytes = estimateBase64DecodedBytes(value.data);
      images.push({ mimeType, sizeBytes, name: fallbackName });
      return {
        value: {
          type: "image",
          mimeType,
          size: formatBytes(sizeBytes),
        },
        mutated: true,
      };
    }
    // Anthropic SDK image block: { type: "image", source: { type: "base64", media_type, data } }
    if (
      value.type === "image" &&
      isRecordObject(value.source) &&
      value.source.type === "base64" &&
      typeof value.source.data === "string" &&
      value.source.data.length >= 64
    ) {
      const mimeType =
        typeof value.source.media_type === "string" ? value.source.media_type : "image/png";
      const sizeBytes = estimateBase64DecodedBytes(value.source.data);
      images.push({ mimeType, sizeBytes, name: fallbackName });
      return {
        value: {
          type: "image",
          mimeType,
          size: formatBytes(sizeBytes),
        },
        mutated: true,
      };
    }
    let mutated = false;
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const sanitized = sanitizeEmbeddedImageValue(entry, fallbackName, images, depth + 1);
      if (sanitized.mutated) mutated = true;
      next[key] = sanitized.value;
    }
    return mutated ? { value: next, mutated: true } : { value, mutated: false };
  }
  return { value, mutated: false };
}

function sanitizeToolValueAndExtractImages(
  value: unknown,
  fallbackName: string,
): { readonly text: string; readonly images: ReadonlyArray<ExtractedToolImage> } {
  const images: Array<ExtractedToolImage> = [];
  const sanitized = sanitizeEmbeddedImageValue(value, fallbackName, images, 0);
  return {
    text: stringifyUnknown(sanitized.mutated ? sanitized.value : value),
    images,
  };
}

function estimateImageTokens(sizeBytes: number): number {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return 85;
  return Math.max(85, Math.min(4_000, Math.round(sizeBytes / 750)));
}

function isImageAttachment(attachment: ChatAttachment): boolean {
  return attachment.type === "image" || attachment.mimeType.toLowerCase().startsWith("image/");
}

function safeSliceEnd(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return Math.max(0, Math.min(text.length, end));
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

function truncateChars(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const budget = safeSliceEnd(text, Math.max(0, maxChars - TRUNCATION_SUFFIX.length));
  return {
    text: `${text.slice(0, budget)}${TRUNCATION_SUFFIX}`,
    truncated: true,
  };
}

function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  const suffixBytes = Buffer.byteLength(TRUNCATION_SUFFIX, "utf8");
  if (maxBytes <= suffixBytes) return { text: "", truncated: true };
  const targetBytes = maxBytes - suffixBytes;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= targetBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  const safeEnd = safeSliceEnd(text, low);
  return {
    text: `${text.slice(0, safeEnd)}${TRUNCATION_SUFFIX}`,
    truncated: true,
  };
}

function buildPartPayload(part: InternalPart, offsetTokens: number): ContextInsightPartPayload {
  let truncated = false;
  let sections: Array<ContextInsightPartSection> | undefined;
  if (part.sections && part.sections.length > 0) {
    sections = part.sections.map((section) => {
      const charClamped = truncateChars(section.text, MAX_PART_TEXT_CHARS);
      truncated = truncated || charClamped.truncated;
      return {
        id: section.id,
        label: section.label,
        text: charClamped.text,
        estTokens: section.estTokens,
        truncated: charClamped.truncated,
      };
    });
  }

  let text: string | null = sections && sections.length > 0 ? null : part.text;
  if (text !== null) {
    const charClamped = truncateChars(text, MAX_PART_TEXT_CHARS);
    text = charClamped.text;
    truncated = truncated || charClamped.truncated;
  }

  let title = part.title;
  let meta = part.meta;
  let media = part.media;

  const makePayload = (
    nextText: string | null,
    nextSections: ReadonlyArray<ContextInsightPartSection> | undefined,
    isTruncated: boolean,
  ): ContextInsightPartPayload => ({
    partId: part.partId,
    slot: part.slot,
    wire: part.wire,
    role: part.role,
    cat: part.cat,
    title,
    chars: part.chars,
    estTokens: part.estTokens,
    offsetTokens,
    ...(meta === undefined ? {} : { meta }),
    text: nextText,
    truncated: isTruncated,
    ...(nextSections === undefined || nextSections.length === 0 ? {} : { sections: nextSections }),
    ...(media === undefined || media.length === 0 ? {} : { media }),
  });

  let payload = makePayload(text, sections, truncated);
  const serializedBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
  if (serializedBytes <= MAX_PART_PAYLOAD_BYTES) {
    return payload;
  }

  // Fit within 256 KiB payload budget while preserving section structure and metadata.
  const emptyShellBytes = Buffer.byteLength(
    JSON.stringify(
      makePayload(
        text === null ? null : "",
        sections?.map((section) => ({ ...section, text: "", truncated: true })),
        true,
      ),
    ),
    "utf8",
  );
  // Leave headroom for JSON escaping (newlines, quotes, backslashes).
  const availableTextBytes = Math.max(
    0,
    Math.floor((MAX_PART_PAYLOAD_BYTES - emptyShellBytes) * 0.72),
  );

  if (sections && sections.length > 0) {
    const totalSectionBytes = sections.reduce(
      (sum, section) => sum + Math.max(1, Buffer.byteLength(section.text, "utf8")),
      0,
    );
    const trimmedSections = sections.map((section) => {
      const sectionBytes = Math.max(1, Buffer.byteLength(section.text, "utf8"));
      const share = Math.floor((sectionBytes / totalSectionBytes) * availableTextBytes);
      const clamped = truncateUtf8Bytes(section.text, share);
      return {
        ...section,
        text: clamped.text,
        truncated: section.truncated || clamped.truncated,
      };
    });
    payload = makePayload(null, trimmedSections, true);
  } else if (text !== null) {
    const clamped = truncateUtf8Bytes(text, availableTextBytes);
    payload = makePayload(clamped.text, undefined, true);
  }

  // Bounded guard in case heavy JSON escaping or oversized metadata still exceeds 256 KiB.
  let prevBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
  for (let attempt = 0; attempt < 16 && prevBytes > MAX_PART_PAYLOAD_BYTES; attempt += 1) {
    if (payload.sections && payload.sections.length > 0) {
      const hasBody = payload.sections.some((section) => section.text.length > 0);
      if (hasBody) {
        const nextSections = payload.sections.map((section) => {
          const currentBytes = Buffer.byteLength(section.text, "utf8");
          const nextMax = currentBytes <= 64 ? 0 : Math.floor(currentBytes * 0.6);
          const clamped = truncateUtf8Bytes(section.text, nextMax);
          return { ...section, text: clamped.text, truncated: true };
        });
        payload = makePayload(null, nextSections, true);
      } else {
        title = truncateUtf8Bytes(title, 256).text;
        meta = meta === undefined ? undefined : truncateUtf8Bytes(meta, 256).text;
        media = undefined;
        payload = makePayload(null, payload.sections, true);
      }
    } else if (payload.text !== null && payload.text.length > 0) {
      const currentBytes = Buffer.byteLength(payload.text, "utf8");
      const nextMax = currentBytes <= 64 ? 0 : Math.floor(currentBytes * 0.6);
      payload = makePayload(truncateUtf8Bytes(payload.text, nextMax).text, undefined, true);
    } else {
      title = truncateUtf8Bytes(title, 256).text;
      meta = meta === undefined ? undefined : truncateUtf8Bytes(meta, 256).text;
      media = undefined;
      payload = makePayload(payload.text, undefined, true);
    }
    const nextBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
    if (nextBytes >= prevBytes) break;
    prevBytes = nextBytes;
  }

  return payload;
}

function resolveThreadDriver(
  thread: OrchestrationV2AppThread,
  activeProviderThread: OrchestrationV2ProviderThread | null,
  providers: ReadonlyArray<ServerProvider>,
): ProviderDriverKind | null {
  if (activeProviderThread !== null) return activeProviderThread.driver;
  const fromSelection = providers.find(
    (provider) => provider.instanceId === thread.modelSelection.instanceId,
  );
  if (fromSelection !== undefined) return fromSelection.driver;
  const fromThreadInstance = providers.find(
    (provider) => provider.instanceId === thread.providerInstanceId,
  );
  return fromThreadInstance?.driver ?? null;
}

function emptyWindow(hasCompactionBoundary = false): ContextInsightWindow {
  return {
    measuredTokens: 0,
    maxTokens: null,
    compactionTrigger: null,
    overLimit: false,
    inputTokens: 0,
    cacheRead: 0,
    cacheWrite: 0,
    lastCachePct: null,
    sessionCachePct: null,
    cacheStepCount: 0,
    cacheMissCount: 0,
    hasCacheMetrics: false,
    hasCompactionBoundary,
  };
}

function buildBaselineInstructionText(input: {
  readonly driver: ProviderDriverKind;
  readonly thread: OrchestrationV2AppThread;
  readonly modelSelection: OrchestrationV2AppThread["modelSelection"];
  readonly activeProviderThread: OrchestrationV2ProviderThread | null;
  readonly settings: ServerSettings;
  readonly cwd: string | null;
  readonly mode: "measured" | "reconstructed";
}): string {
  const agentFeedback = input.settings.agentFeedback.mode;
  const hasBrowserTools = input.settings.enableAgentBrowserAccess;
  const hasDeviceTools = input.settings.enableAgentDeviceAccess;

  if (input.driver === "claudeAgent") {
    const { systemPrompt } = makeClaudeQueryOptions({
      modelSelection: input.modelSelection,
      nativeThreadId: input.activeProviderThread?.nativeThreadRef?.nativeId ?? "context-insight",
      resume: false,
      cwd: input.cwd,
      mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
      agentFeedback,
      browserToolsAvailable: hasBrowserTools,
      deviceToolsAvailable: hasDeviceTools,
    });
    return typeof systemPrompt === "object" && "append" in systemPrompt
      ? (systemPrompt.append ?? "")
      : "";
  }

  if (input.driver === "codex") {
    const reasoningEffort = getModelSelectionStringOptionValue(
      input.modelSelection,
      "reasoningEffort",
    );
    const additional = buildCodexAdditionalContext(
      {
        model: input.modelSelection.model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        agentFeedback,
      },
      {
        browser: hasBrowserTools,
        device: hasDeviceTools,
        nativeSubagents: true,
      },
    );
    const workspaceInstructions = buildWorkspaceInstructions({ cwd: input.cwd });
    return [
      ...Object.values(additional).map((entry) => entry.value),
      ...(workspaceInstructions.length > 0 ? [workspaceInstructions] : []),
    ]
      .filter((section) => section.length > 0)
      .join("\n\n");
  }

  if (input.driver === "antigravity") {
    // Antigravity's transcript USER_INPUT already includes <t3_code_instructions> and <runtime_info>;
    // only sessionSystemPromptAppend injects PULL_REQUEST_LINKING_INSTRUCTIONS outside the transcript.
    if (input.mode === "measured") {
      return PULL_REQUEST_LINKING_INSTRUCTIONS;
    }
    const wrapped = t3AcpPromptWithInstructions({
      prompt: "",
      state: {
        interactionMode: input.thread.interactionMode,
        hasT3Mcp: true,
        hasBrowserTools,
        hasDeviceTools,
        toolExposure: "deferred-proxy",
      },
    });
    const instructionsBlock = wrapped.replace(/\n\n<user_request>\n[\s\S]*<\/user_request>$/u, "");
    const runtimeInstructions = buildRuntimeInstructions({
      harness: "Antigravity",
      agentFeedback,
      runtimePolicy: { cwd: input.cwd },
    });
    return [PULL_REQUEST_LINKING_INSTRUCTIONS, instructionsBlock, runtimeInstructions]
      .filter((section) => section.length > 0)
      .join("\n\n");
  }

  return "";
}

function withEstimatedMeta(meta: string | undefined): string {
  return meta !== undefined && meta.length > 0 ? `${meta} · estimated` : "estimated";
}

function extractInstructionSourceMetaPath(meta: string | undefined): string | null {
  if (meta === undefined) return null;
  const stripped = meta.replace(/(?:^|\s*·\s*)estimated$/u, "").trim();
  return stripped.length > 0 ? stripped : null;
}

function normalizeComparisonPath(rawPath: string): string {
  const unified = rawPath.trim().replaceAll("\\", "/");
  if (unified.length === 0) return "";
  const driveMatch = /^([a-zA-Z]):(\/.*)?$/u.exec(unified);
  const drivePrefix = driveMatch !== null ? `${driveMatch[1]!.toLowerCase()}:` : "";
  const body = driveMatch !== null ? (driveMatch[2] ?? "") : unified;
  const isAbsolute = body.startsWith("/");
  const segments = body.split("/");
  const resolved: Array<string> = [];
  for (const segment of segments) {
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== "..") {
        resolved.pop();
      } else if (!isAbsolute) {
        resolved.push("..");
      }
    } else {
      resolved.push(segment);
    }
  }
  return `${drivePrefix}${isAbsolute ? "/" : ""}${resolved.join("/")}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function textMentionsIdentifier(text: string, identifier: string): boolean {
  if (identifier.length === 0 || text.length === 0) return false;
  const pattern = new RegExp(
    `(?:^|[^a-zA-Z0-9_-])${escapeRegExp(identifier)}(?:$|[^a-zA-Z0-9_-])`,
    "iu",
  );
  return pattern.test(text);
}

function carveMeasuredBaselineParts(input: {
  readonly measuredParts: ReadonlyArray<InternalPart>;
  readonly nativeBaselineParts?: ReadonlyArray<InternalPart>;
  readonly systemParts: ReadonlyArray<InternalPart>;
  readonly toolParts: ReadonlyArray<InternalPart>;
}): ReadonlyArray<InternalPart> {
  const { measuredParts } = input;
  const baselineIdx = measuredParts.findIndex((part) => part.partId === MEASURED_BASELINE_PART_ID);
  if (baselineIdx === -1) return measuredParts;
  const baselinePart = measuredParts[baselineIdx]!;
  if (baselinePart.estTokens <= 0) return measuredParts;

  const nativeBaselineParts = (input.nativeBaselineParts ?? []).filter(
    (part) => part.estTokens > 0,
  );

  let hasNativeSystemPrompt = false;
  let hasOpaqueInstructionSource = false;
  let hasNativeSkill = false;
  const existingInstructionPaths = new Set<string>();
  const existingInstructionTitles = new Set<string>();
  const existingMcpTitles = new Set<string>();
  const existingMcpTexts: Array<string> = [];
  const existingToolSchemas = new Set<string>();

  for (const part of [...measuredParts, ...nativeBaselineParts]) {
    if (part.wire === "system.prompt") {
      hasNativeSystemPrompt = true;
    } else if (part.wire === "system.instruction_source") {
      const metaPath = extractInstructionSourceMetaPath(part.meta);
      if (metaPath === null) {
        hasOpaqueInstructionSource = true;
      } else {
        existingInstructionPaths.add(normalizeComparisonPath(metaPath));
      }
      const lowerTitle = part.title.trim().toLowerCase();
      if (lowerTitle.length > 0) existingInstructionTitles.add(lowerTitle);
    } else if (part.wire === "system.skill") {
      hasNativeSkill = true;
    } else if (part.wire === "system.mcp_server") {
      const lowerTitle = part.title.trim().toLowerCase();
      if (lowerTitle.length > 0) existingMcpTitles.add(lowerTitle);
      if (part.text !== null && part.text.length > 0) existingMcpTexts.push(part.text);
    } else if (part.wire === "tool.schema") {
      const lowerTitle = part.title.trim().toLowerCase();
      if (lowerTitle.length > 0) existingToolSchemas.add(lowerTitle);
    }
  }

  const isDuplicateCandidate = (candidate: InternalPart): boolean => {
    switch (candidate.wire) {
      case "system.prompt":
        return hasNativeSystemPrompt;
      case "system.instruction_source": {
        if (hasOpaqueInstructionSource) return true;
        const candPath = extractInstructionSourceMetaPath(candidate.meta);
        if (candPath !== null) {
          return existingInstructionPaths.has(normalizeComparisonPath(candPath));
        }
        return existingInstructionTitles.has(candidate.title.trim().toLowerCase());
      }
      case "system.skill":
        return hasNativeSkill;
      case "system.mcp_server": {
        const name = candidate.title.trim();
        if (existingMcpTitles.has(name.toLowerCase())) return true;
        return existingMcpTexts.some((text) => textMentionsIdentifier(text, name));
      }
      case "tool.schema":
        return existingToolSchemas.has(candidate.title.trim().toLowerCase());
      default:
        return false;
    }
  };

  const dedupedSystem = input.systemParts.filter(
    (part) => part.estTokens > 0 && !isDuplicateCandidate(part),
  );
  const allSystemCandidates = [...nativeBaselineParts, ...dedupedSystem];
  const dedupedTools = input.toolParts.filter(
    (part) => part.estTokens > 0 && !isDuplicateCandidate(part),
  );
  const candidates = [...allSystemCandidates, ...dedupedTools];
  if (candidates.length === 0) return measuredParts;

  const baselineBudget = baselinePart.estTokens;
  const candidateSum = candidates.reduce((sum, part) => sum + part.estTokens, 0);
  const carvedSystemParts: Array<InternalPart> = [];
  const carvedToolParts: Array<InternalPart> = [];
  let residualBaseline: InternalPart | null = null;

  if (candidateSum <= baselineBudget) {
    for (const part of allSystemCandidates) {
      carvedSystemParts.push({ ...part, meta: withEstimatedMeta(part.meta) });
    }
    for (const part of dedupedTools) {
      carvedToolParts.push({ ...part, meta: withEstimatedMeta(part.meta) });
    }
    const residual = baselineBudget - candidateSum;
    if (residual > 0) {
      residualBaseline = {
        ...baselinePart,
        title: RESIDUAL_BASELINE_TITLE,
        text: RESIDUAL_BASELINE_TEXT,
        estTokens: residual,
        meta: "measured",
      };
    }
  } else {
    const allocations = distributeIntegerTokens(
      baselineBudget,
      candidates.map((part) => part.estTokens),
    );
    for (let i = 0; i < candidates.length; i += 1) {
      const allocated = allocations[i]!;
      if (allocated <= 0) continue;
      const part = candidates[i]!;
      const carved: InternalPart = {
        ...part,
        estTokens: allocated,
        meta: withEstimatedMeta(part.meta),
      };
      if (i < allSystemCandidates.length) {
        carvedSystemParts.push(carved);
      } else {
        carvedToolParts.push(carved);
      }
    }
  }

  const remainingNative = measuredParts.filter((_, idx) => idx !== baselineIdx);
  const firstNonSystemIdx = remainingNative.findIndex((part) => part.slot !== "system");
  const leadingNativeSystem =
    firstNonSystemIdx === -1 ? remainingNative : remainingNative.slice(0, firstNonSystemIdx);
  const restNative = firstNonSystemIdx === -1 ? [] : remainingNative.slice(firstNonSystemIdx);

  return [
    ...carvedSystemParts,
    ...(residualBaseline === null ? [] : [residualBaseline]),
    ...leadingNativeSystem,
    ...carvedToolParts,
    ...restNative,
  ];
}

function findGitRepoRoot(
  fileSystem: FileSystem.FileSystem,
  pathApi: Path.Path,
  startDir: string | null,
): Effect.Effect<string | null> {
  if (startDir === null || startDir.length === 0) return Effect.succeed(null);
  return Effect.gen(function* () {
    let current = pathApi.resolve(startDir);
    for (let depth = 0; depth < 16; depth += 1) {
      const hasGit = yield* fileSystem
        .exists(pathApi.join(current, ".git"))
        .pipe(Effect.orElseSucceed(() => false));
      if (hasGit) {
        return yield* fileSystem.realPath(current).pipe(Effect.orElseSucceed(() => current));
      }
      const parent = pathApi.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    return null;
  });
}

function isPathInsideRoot(pathApi: Path.Path, candidate: string, root: string | null): boolean {
  if (root === null || root.length === 0) return false;
  const resolvedRoot = pathApi.resolve(root);
  const resolvedCandidate = pathApi.resolve(candidate);
  const relative = pathApi.relative(resolvedRoot, resolvedCandidate);
  return (
    relative.length === 0 ||
    (relative !== ".." && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative))
  );
}

function makeSectionsPart(input: {
  readonly partId: string;
  readonly slot: ContextInsightRawSlot;
  readonly wire: string;
  readonly role: string;
  readonly cat: ContextInsightCategoryId;
  readonly title: string;
  readonly meta?: string;
  readonly sections: ReadonlyArray<{
    readonly id: "input" | "output" | "error";
    readonly label: string;
    readonly text: string;
  }>;
  readonly providerTurnId?: string | null;
  readonly runId?: string | null;
}): InternalPart {
  const builtSections: Array<InternalPartSection> = [];
  let totalChars = 0;
  let totalTokens = 0;
  for (const section of input.sections) {
    if (section.text.length === 0) continue;
    const estTokens = estimateContextTokens(section.text);
    builtSections.push({
      id: section.id,
      label: section.label,
      text: section.text,
      estTokens,
    });
    totalChars += section.text.length;
    totalTokens += estTokens;
  }
  return {
    partId: input.partId,
    slot: input.slot,
    wire: input.wire,
    role: input.role,
    cat: input.cat,
    title: input.title,
    text: builtSections.length > 0 ? null : "",
    chars: totalChars,
    estTokens: totalTokens,
    ...(input.meta === undefined ? {} : { meta: input.meta }),
    ...(builtSections.length > 0 ? { sections: builtSections } : {}),
    ...(input.providerTurnId === undefined ? {} : { providerTurnId: input.providerTurnId }),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
  };
}

function makeTextPart(input: {
  readonly partId: string;
  readonly slot: ContextInsightRawSlot;
  readonly wire: string;
  readonly role: string;
  readonly cat: ContextInsightCategoryId;
  readonly title: string;
  readonly text: string;
  readonly estTokens?: number;
  readonly meta?: string;
  readonly media?: ReadonlyArray<ContextInsightPartMedia>;
  readonly providerTurnId?: string | null;
  readonly runId?: string | null;
}): InternalPart {
  return {
    partId: input.partId,
    slot: input.slot,
    wire: input.wire,
    role: input.role,
    cat: input.cat,
    title: input.title,
    text: input.text,
    chars: input.text.length,
    estTokens: input.estTokens ?? estimateContextTokens(input.text),
    ...(input.meta === undefined ? {} : { meta: input.meta }),
    ...(input.media === undefined || input.media.length === 0 ? {} : { media: input.media }),
    ...(input.providerTurnId === undefined ? {} : { providerTurnId: input.providerTurnId }),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
  };
}

function buildMessageParts(input: {
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly messagesById: ReadonlyMap<string, OrchestrationV2ConversationMessage>;
}): {
  readonly parts: ReadonlyArray<InternalPart>;
  readonly codemodeInputTokens: number;
  readonly codemodeTotalTokens: number;
  readonly mediaTotalBytes: number;
  readonly mediaImageCount: number;
} {
  const parts: Array<InternalPart> = [];
  let codemodeInputTokens = 0;
  let codemodeTotalTokens = 0;
  let mediaTotalBytes = 0;
  let mediaImageCount = 0;

  for (const item of input.turnItems) {
    switch (item.type) {
      case "compaction": {
        const metaParts = [
          item.beforeTokenCount !== undefined ? `before ${item.beforeTokenCount}` : null,
          item.afterTokenCount !== undefined ? `after ${item.afterTokenCount}` : null,
        ].filter((entry): entry is string => entry !== null);
        const text = item.summary ?? "";
        const estTokens =
          text.length > 0 ? estimateContextTokens(text) : (item.afterTokenCount ?? 0);
        parts.push(
          makeTextPart({
            partId: `item:${item.id}`,
            slot: "messages",
            wire: "message.compaction",
            role: "system",
            cat: "compaction",
            title: item.title ?? "Context compacted",
            text,
            estTokens,
            ...(metaParts.length > 0 ? { meta: metaParts.join(" · ") } : {}),
            providerTurnId: item.providerTurnId,
            runId: item.runId,
          }),
        );
        break;
      }

      case "command_execution": {
        const isFailure =
          item.outputIndicatesFailure === true ||
          item.status === "failed" ||
          (item.exitCode !== undefined && item.exitCode !== 0);
        const output = item.output ?? "";
        const meta = item.exitCode !== undefined ? `exit ${item.exitCode}` : undefined;
        parts.push(
          makeSectionsPart({
            partId: `item:${item.id}`,
            slot: "messages",
            wire: "tool.command_execution",
            role: "tool",
            cat: "shell",
            title: item.title ?? (firstLinePreview(item.input) || "Shell command"),
            ...(meta === undefined ? {} : { meta }),
            sections: [
              { id: "input", label: "Input", text: item.input },
              ...(isFailure
                ? [{ id: "error" as const, label: "Error", text: output }]
                : [{ id: "output" as const, label: "Output", text: output }]),
            ],
            providerTurnId: item.providerTurnId,
            runId: item.runId,
          }),
        );
        break;
      }

      case "file_change": {
        const changesSummary =
          item.changes && item.changes.length > 0
            ? item.changes
                .map((change) =>
                  change.oldPath
                    ? `${change.operation} ${change.oldPath} -> ${change.path}`
                    : `${change.operation} ${change.path}`,
                )
                .join("\n")
            : item.fileName;
        const output =
          item.diffStr ??
          (item.oldStr !== undefined || item.newStr !== undefined
            ? [
                item.oldStr !== undefined ? `--- old\n${item.oldStr}` : "",
                item.newStr !== undefined ? `+++ new\n${item.newStr}` : "",
              ]
                .filter(Boolean)
                .join("\n\n")
            : "");
        const meta =
          item.additions !== undefined || item.deletions !== undefined
            ? `+${item.additions ?? 0} -${item.deletions ?? 0}`
            : undefined;
        parts.push(
          makeSectionsPart({
            partId: `item:${item.id}`,
            slot: "messages",
            wire: "tool.file_change",
            role: "tool",
            cat: "files",
            title: item.title ?? item.fileName,
            ...(meta === undefined ? {} : { meta }),
            sections: [
              { id: "input", label: "Input", text: changesSummary },
              { id: "output", label: "Output", text: output },
            ],
            providerTurnId: item.providerTurnId,
            runId: item.runId,
          }),
        );
        break;
      }

      case "file_search": {
        const output = (item.results ?? [])
          .map((result) => {
            const loc =
              result.line !== undefined ? `${result.fileName}:${result.line}` : result.fileName;
            return result.preview ? `${loc} ${result.preview}` : loc;
          })
          .join("\n");
        parts.push(
          makeSectionsPart({
            partId: `item:${item.id}`,
            slot: "messages",
            wire: "tool.file_search",
            role: "tool",
            cat: "files",
            title: item.title ?? (item.pattern ? `Search: ${item.pattern}` : "File search"),
            sections: [
              { id: "input", label: "Input", text: item.pattern ?? "" },
              { id: "output", label: "Output", text: output },
            ],
            providerTurnId: item.providerTurnId,
            runId: item.runId,
          }),
        );
        break;
      }

      case "dynamic_tool": {
        const toolLabel = item.title ?? item.toolName ?? "Tool call";
        const sanitizedInput = sanitizeToolValueAndExtractImages(item.input, `${toolLabel} input`);
        const sanitizedOutput = sanitizeToolValueAndExtractImages(item.output, toolLabel);
        const inputText = sanitizedInput.text;
        const outputText = sanitizedOutput.text;
        const isFailure = item.status === "failed";
        const part = makeSectionsPart({
          partId: `item:${item.id}`,
          slot: "messages",
          wire: item.toolName ? `tool.${item.toolName}` : "tool.dynamic_tool",
          role: "tool",
          cat: "codemode",
          title: toolLabel,
          sections: [
            { id: "input", label: "Input", text: inputText },
            ...(isFailure
              ? [{ id: "error" as const, label: "Error", text: outputText }]
              : [{ id: "output" as const, label: "Output", text: outputText }]),
          ],
          providerTurnId: item.providerTurnId,
          runId: item.runId,
        });
        codemodeInputTokens += estimateContextTokens(inputText);
        codemodeTotalTokens += part.estTokens;
        parts.push(part);

        const extractedImages = [...sanitizedInput.images, ...sanitizedOutput.images];
        for (const [imgIdx, img] of extractedImages.entries()) {
          mediaImageCount += 1;
          mediaTotalBytes += img.sizeBytes;
          const previewSkippedReason =
            img.sizeBytes > MAX_IMAGE_PREVIEW_BYTES ? "Preview skipped (over 4 MB)" : undefined;
          const imageMeta = formatBytes(img.sizeBytes);
          const imageName = extractedImages.length > 1 ? `${img.name} #${imgIdx + 1}` : img.name;
          parts.push(
            makeTextPart({
              partId: `media:${item.id}:${imgIdx}`,
              slot: "messages",
              wire: item.toolName ? `tool.${item.toolName}.image` : "tool.dynamic_tool.image",
              role: "tool",
              cat: "media",
              title: imageName,
              text: `${imageName} (${img.mimeType}, ${imageMeta})`,
              estTokens: estimateImageTokens(img.sizeBytes),
              meta: imageMeta,
              media: [
                {
                  name: imageName,
                  mimeType: img.mimeType,
                  sizeBytes: img.sizeBytes,
                  assetUrl: null,
                  isImage: true,
                  ...(previewSkippedReason === undefined ? {} : { previewSkippedReason }),
                },
              ],
              providerTurnId: item.providerTurnId,
              runId: item.runId,
            }),
          );
        }
        break;
      }

      case "web_search": {
        const inputText = (item.patterns ?? []).join("\n");
        const outputText = (item.results ?? [])
          .map((result) =>
            [result.title, result.url, result.snippet]
              .filter((field): field is string => typeof field === "string" && field.length > 0)
              .join("\n"),
          )
          .join("\n\n");
        const part = makeSectionsPart({
          partId: `item:${item.id}`,
          slot: "messages",
          wire: "tool.web_search",
          role: "tool",
          cat: "codemode",
          title: item.title ?? item.patterns?.[0] ?? "Web search",
          sections: [
            { id: "input", label: "Input", text: inputText },
            { id: "output", label: "Output", text: outputText },
          ],
          providerTurnId: item.providerTurnId,
          runId: item.runId,
        });
        codemodeInputTokens += estimateContextTokens(inputText);
        codemodeTotalTokens += part.estTokens;
        parts.push(part);
        break;
      }

      case "subagent": {
        const outputText = item.result ?? item.progress ?? "";
        const isFailure = item.status === "failed";
        parts.push(
          makeSectionsPart({
            partId: `item:${item.id}`,
            slot: "messages",
            wire: "tool.subagent",
            role: "tool",
            cat: "agents",
            title: item.title ?? "Subagent",
            meta: item.origin,
            sections: [
              // app_owned subagent prompts are already counted in delegate_task dynamic_tool input.
              ...(item.origin === "app_owned"
                ? []
                : [{ id: "input" as const, label: "Input", text: item.prompt }]),
              ...(isFailure
                ? [{ id: "error" as const, label: "Error", text: outputText }]
                : [{ id: "output" as const, label: "Output", text: outputText }]),
            ],
            providerTurnId: item.providerTurnId,
            runId: item.runId,
          }),
        );
        break;
      }

      case "reasoning": {
        parts.push(
          makeTextPart({
            partId: `item:${item.id}`,
            slot: "messages",
            wire: "message.reasoning",
            role: "assistant",
            cat: "reasoning",
            title: item.title ?? "Thinking",
            text: item.text,
            providerTurnId: item.providerTurnId,
            runId: item.runId,
          }),
        );
        break;
      }

      case "user_message":
      case "assistant_message": {
        const messageRecord = input.messagesById.get(item.messageId);
        const text = item.text.length > 0 ? item.text : (messageRecord?.text ?? "");
        const attachments =
          (item.attachments && item.attachments.length > 0
            ? item.attachments
            : messageRecord?.attachments) ?? [];
        const nonImageMedia: Array<ContextInsightPartMedia> = [];
        for (const [attIdx, attachment] of attachments.entries()) {
          if (isImageAttachment(attachment)) {
            mediaImageCount += 1;
            mediaTotalBytes += attachment.sizeBytes;
            const previewSkippedReason =
              attachment.sizeBytes > MAX_IMAGE_PREVIEW_BYTES
                ? "Preview skipped (over 4 MB)"
                : undefined;
            const imageMeta = formatBytes(attachment.sizeBytes);
            parts.push(
              makeTextPart({
                partId: `media:${item.id}:${attIdx}`,
                slot: "messages",
                wire: "message.media",
                role: item.type === "user_message" ? "user" : "assistant",
                cat: "media",
                title: attachment.name,
                text: `${attachment.name} (${attachment.mimeType}, ${imageMeta})`,
                estTokens: estimateImageTokens(attachment.sizeBytes),
                meta: imageMeta,
                media: [
                  {
                    name: attachment.name,
                    mimeType: attachment.mimeType,
                    sizeBytes: attachment.sizeBytes,
                    assetUrl: null,
                    isImage: true,
                    ...(previewSkippedReason === undefined ? {} : { previewSkippedReason }),
                  },
                ],
                providerTurnId: item.providerTurnId,
                runId: item.runId,
              }),
            );
          } else {
            nonImageMedia.push({
              name: attachment.name,
              mimeType: attachment.mimeType,
              sizeBytes: attachment.sizeBytes,
              assetUrl: null,
              isImage: false,
            });
          }
        }
        if (text.length > 0 || nonImageMedia.length > 0) {
          const isUser = item.type === "user_message";
          parts.push(
            makeTextPart({
              partId: `item:${item.id}`,
              slot: "messages",
              wire: isUser ? "message.user" : "message.assistant",
              role: isUser ? "user" : "assistant",
              cat: "chat",
              title: firstLinePreview(text) || (isUser ? "User message" : "Assistant message"),
              text,
              media: nonImageMedia,
              providerTurnId: item.providerTurnId,
              runId: item.runId,
            }),
          );
        }
        break;
      }

      case "proposed_plan": {
        parts.push(
          makeTextPart({
            partId: `item:${item.id}`,
            slot: "messages",
            wire: "message.proposed_plan",
            role: "assistant",
            cat: "chat",
            title: item.title ?? "Proposed plan",
            text: item.markdown,
            providerTurnId: item.providerTurnId,
            runId: item.runId,
          }),
        );
        break;
      }

      case "todo_list": {
        const lines = [
          ...(item.explanation ? [item.explanation] : []),
          ...item.steps.map((step) => `[${step.status}] ${step.text}`),
        ].join("\n");
        parts.push(
          makeTextPart({
            partId: `item:${item.id}`,
            slot: "messages",
            wire: "message.todo_list",
            role: "assistant",
            cat: "notices",
            title: item.title ?? "Task list",
            text: lines,
            providerTurnId: item.providerTurnId,
            runId: item.runId,
          }),
        );
        break;
      }

      case "system_notice": {
        parts.push(
          makeTextPart({
            partId: `item:${item.id}`,
            slot: "messages",
            wire: "message.system_notice",
            role: "system",
            cat: "notices",
            title: item.title ?? (firstLinePreview(item.message) || "System notice"),
            text: item.message,
            ...(item.level === undefined ? {} : { meta: item.level }),
            providerTurnId: item.providerTurnId,
            runId: item.runId,
          }),
        );
        break;
      }

      case "notification": {
        const text = [item.summary, item.detail].filter(Boolean).join("\n\n");
        parts.push(
          makeTextPart({
            partId: `item:${item.id}`,
            slot: "messages",
            wire: "message.notification",
            role: "system",
            cat: "notices",
            title: item.title ?? (firstLinePreview(item.summary) || "Notification"),
            text,
            providerTurnId: item.providerTurnId,
            runId: item.runId,
          }),
        );
        break;
      }

      case "handoff": {
        const text = item.summary ?? "";
        if (text.length > 0) {
          parts.push(
            makeTextPart({
              partId: `item:${item.id}`,
              slot: "messages",
              wire: "message.handoff",
              role: "system",
              cat: "notices",
              title: item.title ?? "Context handoff",
              text,
              meta: item.strategy,
              providerTurnId: item.providerTurnId,
              runId: item.runId,
            }),
          );
        }
        break;
      }

      case "error": {
        parts.push(
          makeTextPart({
            partId: `item:${item.id}`,
            slot: "messages",
            wire: "message.error",
            role: "system",
            cat: "notices",
            title: item.title ?? `Error (${item.failure.class})`,
            text: item.failure.message,
            meta: item.failure.class,
            providerTurnId: item.providerTurnId,
            runId: item.runId,
          }),
        );
        break;
      }

      case "user_input_request": {
        const text = [
          ...item.questions.map((question) => `${question.header}: ${question.question}`),
          ...(item.questionAnswer ? [stringifyUnknown(item.questionAnswer)] : []),
        ].join("\n\n");
        parts.push(
          makeTextPart({
            partId: `item:${item.id}`,
            slot: "messages",
            wire: "message.user_input_request",
            role: "system",
            cat: "notices",
            title: item.title ?? "User input",
            text,
            providerTurnId: item.providerTurnId,
            runId: item.runId,
          }),
        );
        break;
      }

      case "approval_request": {
        const text = [item.prompt, item.reason].filter(Boolean).join("\n\n");
        if (text.length > 0) {
          parts.push(
            makeTextPart({
              partId: `item:${item.id}`,
              slot: "messages",
              wire: "message.approval_request",
              role: "system",
              cat: "notices",
              title: item.title ?? `Approval (${item.requestKind})`,
              text,
              providerTurnId: item.providerTurnId,
              runId: item.runId,
            }),
          );
        }
        break;
      }

      default:
        break;
    }
  }

  return {
    parts,
    codemodeInputTokens,
    codemodeTotalTokens,
    mediaTotalBytes,
    mediaImageCount,
  };
}

function resolveTurnCacheSample(turn: OrchestrationV2ProviderTurn): {
  readonly totalInput: number;
  readonly newInput: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly hasCacheMetrics: boolean;
  readonly cachePct: number | null;
} {
  const turnUsage = turn.turnTokenUsage;
  const hasTurnUsage =
    turnUsage !== undefined &&
    turnUsage.usageStatus !== "unavailable" &&
    turnUsage.inputTokens !== undefined;
  const rawInput = hasTurnUsage ? turnUsage.inputTokens! : (turn.tokenUsage?.inputTokens ?? 0);
  const rawCacheRead = hasTurnUsage
    ? (turnUsage.cachedInputTokens ?? 0)
    : (turn.tokenUsage?.cachedInputTokens ?? 0);
  const rawCacheWrite = hasTurnUsage ? (turnUsage.cacheCreationTokens ?? 0) : 0;
  const totalInput = Math.max(0, Math.round(rawInput));
  const cacheRead = Math.min(Math.max(0, Math.round(rawCacheRead)), totalInput);
  const cacheWrite = Math.min(Math.max(0, Math.round(rawCacheWrite)), totalInput - cacheRead);
  const newInput = Math.max(0, totalInput - cacheRead - cacheWrite);
  const hasCacheMetrics =
    totalInput > 0 &&
    (hasTurnUsage
      ? turnUsage.cachedInputTokens !== undefined || turnUsage.cacheCreationTokens !== undefined
      : turn.tokenUsage?.cachedInputTokens !== undefined);
  const cachePct = hasCacheMetrics ? roundPct((cacheRead / totalInput) * 100) : null;
  return { totalInput, newInput, cacheRead, cacheWrite, hasCacheMetrics, cachePct };
}

function buildStepsAndWindow(input: {
  readonly activeProviderThread: OrchestrationV2ProviderThread | null;
  readonly activeTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
  readonly messageParts: ReadonlyArray<InternalPart>;
  readonly latestCompaction: Extract<OrchestrationV2TurnItem, { type: "compaction" }> | undefined;
  readonly hasCompactionBoundary: boolean;
}): {
  readonly window: ContextInsightWindow;
  readonly steps: ReadonlyArray<ContextInsightStep>;
  readonly latestUsageTimestamp: string | null;
} {
  const attemptRunById = new Map(input.attempts.map((attempt) => [attempt.id, attempt.runId]));

  // Map message parts by providerTurnId and by runId so each step knows which categories grew.
  const partsByTurnId = new Map<string, Array<InternalPart>>();
  const partsByRunId = new Map<string, Array<InternalPart>>();
  for (const part of input.messageParts) {
    if (part.providerTurnId) {
      const list = partsByTurnId.get(part.providerTurnId) ?? [];
      list.push(part);
      partsByTurnId.set(part.providerTurnId, list);
    } else if (part.runId) {
      const list = partsByRunId.get(part.runId) ?? [];
      list.push(part);
      partsByRunId.set(part.runId, list);
    }
  }

  let sumNewInput = 0;
  let sumCacheRead = 0;
  let sumCacheWrite = 0;
  let cacheStepCount = 0;
  let cacheMissCount = 0;
  let hasCacheMetrics = false;
  let lastStepCachePct: number | null = null;
  let latestLiveUsage: OrchestrationV2ProviderTurn["tokenUsage"] | null = null;
  let prevPromptTokens = 0;
  let prevModel: string | undefined;

  const steps: Array<ContextInsightStep> = [];
  for (const turn of input.activeTurns) {
    if (
      turn.tokenUsage !== undefined &&
      (latestLiveUsage === null ||
        Date.parse(turn.tokenUsage.updatedAt) >= Date.parse(latestLiveUsage.updatedAt))
    ) {
      latestLiveUsage = turn.tokenUsage;
    }

    const cache = resolveTurnCacheSample(turn);
    if (turn.tokenUsage === undefined && !cache.hasCacheMetrics) {
      continue;
    }

    const stepIdx = steps.length;
    const promptTokens = turn.tokenUsage?.usedTokens ?? prevPromptTokens;
    const deltaTokens =
      stepIdx === 0
        ? promptTokens
        : turn.tokenUsage === undefined
          ? 0
          : Math.max(0, promptTokens - prevPromptTokens);
    if (turn.tokenUsage !== undefined) {
      prevPromptTokens = promptTokens;
    }

    sumNewInput += cache.newInput;
    sumCacheRead += cache.cacheRead;
    sumCacheWrite += cache.cacheWrite;
    if (cache.hasCacheMetrics) {
      hasCacheMetrics = true;
      cacheStepCount += 1;
      lastStepCachePct = cache.cachePct;
      if (stepIdx > 0 && cache.cachePct !== null && cache.cachePct < 50) {
        cacheMissCount += 1;
      }
    }

    const turnParts: Array<InternalPart> = [...(partsByTurnId.get(turn.id) ?? [])];
    const runId = turn.runAttemptId ? attemptRunById.get(turn.runAttemptId) : undefined;
    if (runId !== undefined) {
      turnParts.push(...(partsByRunId.get(runId) ?? []));
    }

    const tokensByCat = new Map<ContextInsightCategoryId, number>();
    for (const part of turnParts) {
      tokensByCat.set(part.cat, (tokensByCat.get(part.cat) ?? 0) + part.estTokens);
    }
    let primaryCat: ContextInsightCategoryId =
      stepIdx === 0 && tokensByCat.size === 0 ? "baseline" : "chat";
    let bestTokens = -1;
    for (const [cat, tokens] of tokensByCat) {
      if (tokens > bestTokens) {
        bestTokens = tokens;
        primaryCat = cat;
      }
    }
    const cats: Array<ContextInsightCategoryId> =
      tokensByCat.size === 0 ? [primaryCat] : [...tokensByCat.keys()];

    const currModel = turn.model ?? turn.turnTokenUsage?.models?.[0];
    const modelSwitched =
      stepIdx > 0 && currModel !== undefined && prevModel !== undefined && currModel !== prevModel;
    if (currModel !== undefined) prevModel = currModel;

    steps.push({
      index: stepIdx + 1,
      promptTokens,
      deltaTokens,
      cacheInputTokens: cache.totalInput,
      cacheReadTokens: cache.cacheRead,
      cachePct: cache.cachePct,
      primaryCat,
      cats,
      afterCompaction: input.hasCompactionBoundary && stepIdx === 0,
      modelSwitched,
      label: `#${stepIdx + 1}`,
    });
  }

  const providerUsage = input.activeProviderThread?.contextUsage ?? null;
  const providerUsageUpdatedAt =
    providerUsage !== null && input.activeProviderThread !== null
      ? DateTime.formatIso(input.activeProviderThread.updatedAt)
      : null;
  const usageUpdatedAt = latestLiveUsage?.updatedAt ?? providerUsageUpdatedAt;

  let measuredTokens = latestLiveUsage?.usedTokens ?? providerUsage?.usedTokens ?? 0;
  let maxTokens = positiveIntOrNull(latestLiveUsage?.maxTokens ?? providerUsage?.maxTokens);
  const compactionTrigger = positiveIntOrNull(
    latestLiveUsage?.autoCompactThreshold ?? providerUsage?.autoCompactThreshold,
  );

  if (
    input.latestCompaction !== undefined &&
    input.latestCompaction.afterTokenCount !== undefined
  ) {
    const compactedAt = DateTime.formatIso(
      input.latestCompaction.completedAt ?? input.latestCompaction.updatedAt,
    );
    if (usageUpdatedAt === null || Date.parse(compactedAt) > Date.parse(usageUpdatedAt)) {
      measuredTokens = Math.max(0, input.latestCompaction.afterTokenCount);
      maxTokens = positiveIntOrNull(latestLiveUsage?.maxTokens ?? providerUsage?.maxTokens);
    }
  }

  // Fallback cache metrics from providerThread.contextUsage when no per-turn breakdown was recorded.
  if (
    !hasCacheMetrics &&
    providerUsage !== null &&
    providerUsage.inputTokens !== undefined &&
    providerUsage.inputTokens > 0 &&
    providerUsage.cachedInputTokens !== undefined
  ) {
    const totalInput = Math.round(providerUsage.inputTokens);
    const cacheRead = Math.min(Math.round(providerUsage.cachedInputTokens), totalInput);
    sumNewInput = Math.max(0, totalInput - cacheRead);
    sumCacheRead = cacheRead;
    sumCacheWrite = 0;
    hasCacheMetrics = true;
    cacheStepCount = Math.max(1, cacheStepCount);
    lastStepCachePct = roundPct((cacheRead / totalInput) * 100);
  }

  // Last-step cache rate prefers the latest tokenUsage snapshot (single-request accuracy on Claude/Codex).
  let lastCachePct = lastStepCachePct;
  if (
    latestLiveUsage?.inputTokens !== undefined &&
    latestLiveUsage.inputTokens > 0 &&
    latestLiveUsage.cachedInputTokens !== undefined
  ) {
    const clamped = Math.min(latestLiveUsage.cachedInputTokens, latestLiveUsage.inputTokens);
    lastCachePct = roundPct((clamped / latestLiveUsage.inputTokens) * 100);
  }

  const totalCacheDenom = sumNewInput + sumCacheRead + sumCacheWrite;
  const sessionCachePct =
    hasCacheMetrics && totalCacheDenom > 0
      ? roundPct((sumCacheRead / totalCacheDenom) * 100)
      : null;

  return {
    window: {
      measuredTokens: Math.max(0, Math.round(measuredTokens)),
      maxTokens,
      compactionTrigger,
      overLimit: maxTokens !== null && measuredTokens > maxTokens,
      inputTokens: sumNewInput,
      cacheRead: sumCacheRead,
      cacheWrite: sumCacheWrite,
      lastCachePct,
      sessionCachePct,
      cacheStepCount,
      cacheMissCount,
      hasCacheMetrics,
      hasCompactionBoundary: input.hasCompactionBoundary,
    },
    steps,
    latestUsageTimestamp: usageUpdatedAt,
  };
}

function resolveWindowLimits(
  activeProviderThread: OrchestrationV2ProviderThread | null,
  activeTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
): {
  readonly maxTokens: number | null;
  readonly compactionTrigger: number | null;
  readonly latestUsageTimestamp: string | null;
} {
  let latestLiveUsage: OrchestrationV2ProviderTurn["tokenUsage"] | null = null;
  for (const turn of activeTurns) {
    if (
      turn.tokenUsage !== undefined &&
      (latestLiveUsage === null ||
        Date.parse(turn.tokenUsage.updatedAt) >= Date.parse(latestLiveUsage.updatedAt))
    ) {
      latestLiveUsage = turn.tokenUsage;
    }
  }
  const providerUsage = activeProviderThread?.contextUsage ?? null;
  const providerUsageUpdatedAt =
    providerUsage !== null && activeProviderThread !== null
      ? DateTime.formatIso(activeProviderThread.updatedAt)
      : null;
  return {
    maxTokens: positiveIntOrNull(latestLiveUsage?.maxTokens ?? providerUsage?.maxTokens),
    compactionTrigger: positiveIntOrNull(
      latestLiveUsage?.autoCompactThreshold ?? providerUsage?.autoCompactThreshold,
    ),
    latestUsageTimestamp: latestLiveUsage?.updatedAt ?? providerUsageUpdatedAt,
  };
}

function finalizeInsightSnapshot(input: {
  readonly threadId: OrchestrationV2GetThreadContextInsightInput["threadId"];
  readonly cacheKey: string;
  readonly fidelity: ContextInsightFidelity;
  readonly updatedAt: string;
  readonly window: ContextInsightWindow;
  readonly steps: ReadonlyArray<ContextInsightStep>;
  readonly allParts: ReadonlyArray<InternalPart>;
  readonly codemodeInputTokens: number;
  readonly codemodeTotalTokens: number;
  readonly mediaTotalBytes: number;
  readonly mediaImageCount: number;
}): CachedInsightEntry {
  const estTotal = input.allParts.reduce((sum, part) => sum + part.estTokens, 0);
  const reconcile = computeReconcile(input.window.measuredTokens, estTotal);

  const rawIndex: Array<ContextInsightRawIndexItem> = [];
  const partsById = new Map<
    string,
    { readonly part: InternalPart; readonly offsetTokens: number }
  >();
  let offsetTokens = 0;
  for (const [idx, part] of input.allParts.entries()) {
    let sectionTokens: ContextInsightRawSectionTokens | undefined;
    if (part.sections && part.sections.length > 0) {
      const inputSec = part.sections.find((s) => s.id === "input");
      const outputSec = part.sections.find((s) => s.id === "output");
      const errorSec = part.sections.find((s) => s.id === "error");
      sectionTokens = {
        ...(inputSec === undefined ? {} : { input: inputSec.estTokens }),
        ...(outputSec === undefined ? {} : { output: outputSec.estTokens }),
        ...(errorSec === undefined ? {} : { error: errorSec.estTokens }),
      };
    }
    rawIndex.push({
      idx,
      partId: part.partId,
      slot: part.slot,
      wire: part.wire,
      role: part.role,
      cat: part.cat,
      title: part.title,
      chars: part.chars,
      estTokens: part.estTokens,
      offsetTokens,
      ...(part.meta === undefined ? {} : { meta: part.meta }),
      hasSections: part.sections !== undefined && part.sections.length > 0,
      ...(sectionTokens === undefined ? {} : { sectionTokens }),
    });
    partsById.set(part.partId, { part, offsetTokens });
    offsetTokens += part.estTokens;
  }

  const grouped = new Map<ContextInsightCategoryId, Array<InternalPart>>();
  for (const part of input.allParts) {
    const list = grouped.get(part.cat) ?? [];
    list.push(part);
    grouped.set(part.cat, list);
  }

  const buckets: Array<ContextInsightBucket> = [];
  for (const [cat, catParts] of grouped) {
    const catEstTokens = catParts.reduce((sum, part) => sum + part.estTokens, 0);
    const displayTokens = Math.round(catEstTokens * reconcile.scale);
    const topItems: Array<ContextInsightBucketItem> = catParts
      .toSorted((left, right) => right.estTokens - left.estTokens)
      .slice(0, BUCKET_TOP_ITEMS_LIMIT)
      .map((part) => ({
        partId: part.partId,
        title: part.title,
        estTokens: part.estTokens,
        displayTokens: Math.round(part.estTokens * reconcile.scale),
        ...(part.meta === undefined ? {} : { meta: part.meta }),
      }));
    const meta =
      cat === "codemode"
        ? {
            inputPct:
              input.codemodeTotalTokens > 0
                ? Math.round((input.codemodeInputTokens / input.codemodeTotalTokens) * 100)
                : 0,
          }
        : cat === "media"
          ? {
              totalBytes: input.mediaTotalBytes,
              imageCount: input.mediaImageCount,
            }
          : undefined;
    buckets.push({
      id: cat,
      group: CONTEXT_CATEGORY_GROUP[cat],
      estTokens: catEstTokens,
      displayTokens,
      count: catParts.length,
      items: topItems,
      ...(meta === undefined ? {} : { meta }),
    });
  }
  buckets.sort((left, right) => right.displayTokens - left.displayTokens);

  const mediaSummary: ContextInsightMediaSummary | undefined =
    input.mediaImageCount > 0
      ? {
          count: input.mediaImageCount,
          totalBytes: input.mediaTotalBytes,
        }
      : undefined;

  const snapshot: ThreadContextInsightSnapshot = {
    threadId: input.threadId,
    supported: true,
    fidelity: input.fidelity,
    updatedAt: input.updatedAt,
    window: input.window,
    reconcile,
    buckets,
    ...(mediaSummary === undefined ? {} : { mediaSummary }),
    steps: input.steps,
    rawIndex,
  };

  return { cacheKey: input.cacheKey, snapshot, partsById };
}

function buildCacheKey(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly modelSelection: OrchestrationV2AppThread["modelSelection"];
  readonly activeProviderThread: OrchestrationV2ProviderThread | null;
  readonly activeTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly activeTurnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly latestCompactionId: string | null;
  readonly threadCwd: string | null;
  readonly settingsFingerprint: string;
  readonly skillsFingerprint: string;
  readonly instructionSourcesFingerprint: string;
  readonly nativeTranscriptFingerprint: string;
  readonly hasForge: boolean;
}): string {
  const latestTurnStamp = input.activeTurns.reduce((latest, turn) => {
    const stamp =
      turn.tokenUsage?.updatedAt ?? (turn.completedAt ? DateTime.formatIso(turn.completedAt) : "");
    return stamp > latest ? stamp : latest;
  }, "");
  const latestItemStamp = input.activeTurnItems.reduce((latest, item) => {
    const stamp = DateTime.formatIso(item.updatedAt);
    return stamp > latest ? stamp : latest;
  }, "");
  const nativeMetaDigest = JSON.stringify({
    instructionSources: input.activeProviderThread?.nativeMetadata?.instructionSources ?? null,
    setupSummary: input.activeProviderThread?.nativeMetadata?.setupSummary ?? null,
    contextUsage: input.activeProviderThread?.contextUsage ?? null,
  });
  return [
    input.thread.id,
    input.activeProviderThread?.id ?? "",
    input.activeProviderThread ? DateTime.formatIso(input.activeProviderThread.updatedAt) : "",
    JSON.stringify(input.modelSelection),
    input.thread.interactionMode,
    input.threadCwd ?? "",
    latestTurnStamp,
    String(input.activeTurns.length),
    String(input.activeTurnItems.length),
    latestItemStamp,
    input.latestCompactionId ?? "",
    nativeMetaDigest,
    input.settingsFingerprint,
    input.skillsFingerprint,
    input.instructionSourcesFingerprint,
    input.nativeTranscriptFingerprint,
    String(input.hasForge),
  ].join("|");
}

function sliceActiveWindow(input: {
  readonly activeProviderThread: OrchestrationV2ProviderThread | null;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): {
  readonly activeTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly activeTurnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly latestCompaction: Extract<OrchestrationV2TurnItem, { type: "compaction" }> | undefined;
  readonly hasCompactionBoundary: boolean;
} {
  const boundary = contextBoundaryOrdinal({ runs: input.runs, turnItems: input.turnItems });
  const excludedRunIds = new Set(
    input.runs
      .filter(
        (run) =>
          run.status === "rolled_back" ||
          (boundary > 0 && run.ordinal < boundary) ||
          isScheduledFreshRun(run, input.turnItems),
      )
      .map((run) => run.id),
  );
  const keptRunIds = new Set(
    input.runs.filter((run) => !excludedRunIds.has(run.id)).map((run) => run.id),
  );
  const excludedAttemptIds = new Set(
    input.attempts
      .filter((attempt) => excludedRunIds.has(attempt.runId))
      .map((attempt) => attempt.id),
  );

  const keptTurns = input.providerTurns
    .filter(
      (turn) =>
        (input.activeProviderThread === null ||
          turn.providerThreadId === input.activeProviderThread.id) &&
        (turn.runAttemptId === null || !excludedAttemptIds.has(turn.runAttemptId)) &&
        turn.promptDropped !== true,
    )
    .toSorted((left, right) => left.ordinal - right.ordinal);

  const keptItems = input.turnItems
    .filter(
      (item) =>
        (boundary > 0
          ? item.runId !== null && keptRunIds.has(item.runId)
          : item.runId === null || !excludedRunIds.has(item.runId)) &&
        (input.activeProviderThread === null ||
          item.providerThreadId === null ||
          item.providerThreadId === input.activeProviderThread.id),
    )
    .toSorted((left, right) => left.ordinal - right.ordinal);

  const latestCompaction = keptItems.findLast(
    (item): item is Extract<OrchestrationV2TurnItem, { type: "compaction" }> =>
      item.type === "compaction" && item.status === "completed",
  );

  if (latestCompaction === undefined) {
    return {
      activeTurns: keptTurns,
      activeTurnItems: keptItems,
      latestCompaction: undefined,
      hasCompactionBoundary: false,
    };
  }

  const activeTurnItems = keptItems.filter((item) => item.ordinal >= latestCompaction.ordinal);
  const compactedAtMs = Date.parse(
    DateTime.formatIso(latestCompaction.completedAt ?? latestCompaction.updatedAt),
  );
  const compactionTurn = latestCompaction.providerTurnId
    ? keptTurns.find((turn) => turn.id === latestCompaction.providerTurnId)
    : undefined;

  const activeTurns = keptTurns.filter((turn) => {
    if (compactionTurn !== undefined) {
      if (turn.ordinal > compactionTurn.ordinal) return true;
      if (turn.ordinal === compactionTurn.ordinal) {
        // Keep the compaction turn itself only if it carries post-compaction usage (mid-turn auto-compact).
        const turnUsageAt = turn.tokenUsage?.updatedAt;
        return turnUsageAt !== undefined && Date.parse(turnUsageAt) >= compactedAtMs;
      }
      return false;
    }
    const turnStamp =
      turn.tokenUsage?.updatedAt ??
      (turn.completedAt ? DateTime.formatIso(turn.completedAt) : null) ??
      (turn.startedAt ? DateTime.formatIso(turn.startedAt) : null);
    return turnStamp !== null && Date.parse(turnStamp) >= compactedAtMs;
  });

  return {
    activeTurns,
    activeTurnItems,
    latestCompaction,
    hasCompactionBoundary: true,
  };
}

const make = Effect.gen(function* () {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const projectService = yield* ProjectService.ProjectService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;

  const cache = new Map<string, CachedInsightEntry>();
  const nativeTranscriptReader = makeNativeContextTranscriptReader();

  const readCache = (threadId: string, cacheKey: string): CachedInsightEntry | undefined => {
    const existing = cache.get(threadId);
    if (existing === undefined || existing.cacheKey !== cacheKey) return undefined;
    cache.delete(threadId);
    cache.set(threadId, existing);
    return existing;
  };

  const writeCache = (threadId: string, entry: CachedInsightEntry): void => {
    cache.delete(threadId);
    cache.set(threadId, entry);
    while (cache.size > MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  };

  // Shared setup/tool part builder under the parent getThreadContext* span.
  const buildSetupAndToolParts = Effect.fnUntraced(function* (input: {
    readonly mode: "measured" | "reconstructed";
    readonly driver: ProviderDriverKind;
    readonly thread: OrchestrationV2AppThread;
    readonly modelSelection: OrchestrationV2AppThread["modelSelection"];
    readonly activeProviderThread: OrchestrationV2ProviderThread | null;
    readonly settings: ServerSettings;
    readonly resolvedTools: ReturnType<typeof resolveAgentTools>;
    readonly providerSkills: ReadonlyArray<{
      readonly name: string;
      readonly description?: string | null | undefined;
    }>;
    readonly instructionSourceStats: ReadonlyArray<{
      readonly sourceIdx: number;
      readonly sourcePath: string;
    }>;
    readonly profileMcpNames: ReadonlyArray<string>;
    readonly threadCwd: string | null;
    readonly projectRoot: string | null;
    readonly hasForge: boolean;
  }) {
    const systemParts: Array<InternalPart> = [];

    // 1. Baseline system instructions (deterministic T3 prompt reconstruction).
    const baselineText = buildBaselineInstructionText({
      driver: input.driver,
      thread: input.thread,
      modelSelection: input.modelSelection,
      activeProviderThread: input.activeProviderThread,
      settings: input.settings,
      cwd: input.threadCwd,
      mode: input.mode,
    });
    if (baselineText.length > 0) {
      systemParts.push(
        makeTextPart({
          partId: "sys:baseline:0",
          slot: "system",
          wire: "system.prompt",
          role: "system",
          cat: "baseline",
          title: "T3 Code system instructions",
          text: baselineText,
        }),
      );
    }

    // 2. Instruction sources explicitly reported by the provider (never scan undeclared files).
    if (input.instructionSourceStats.length > 0) {
      const { threadCwd, projectRoot } = input;
      const canonicalThreadCwd =
        threadCwd === null
          ? null
          : yield* fileSystem
              .realPath(threadCwd)
              .pipe(Effect.orElseSucceed(() => pathApi.resolve(threadCwd)));
      const canonicalProjectRoot =
        projectRoot === null
          ? null
          : yield* fileSystem
              .realPath(projectRoot)
              .pipe(Effect.orElseSucceed(() => pathApi.resolve(projectRoot)));
      const canonicalRepoRoot = yield* findGitRepoRoot(
        fileSystem,
        pathApi,
        canonicalThreadCwd ?? canonicalProjectRoot,
      );
      const homeDir = yield* HostProcess.HomeDirectory.pipe(Effect.orElseSucceed(() => ""));
      const shortenGlobalPath = (file: string): string => {
        if (
          homeDir.length > 0 &&
          (file === homeDir || file.startsWith(`${homeDir}${pathApi.sep}`))
        ) {
          return `~${file.slice(homeDir.length)}`;
        }
        return file;
      };
      for (const { sourceIdx, sourcePath } of input.instructionSourceStats) {
        const content = yield* fileSystem.readFileString(sourcePath).pipe(Effect.option);
        if (Option.isNone(content)) continue;
        const canonicalSourcePath = yield* fileSystem
          .realPath(sourcePath)
          .pipe(Effect.orElseSucceed(() => pathApi.resolve(sourcePath)));
        const inThreadCwd = isPathInsideRoot(pathApi, canonicalSourcePath, canonicalThreadCwd);
        const inProjectRoot = isPathInsideRoot(pathApi, canonicalSourcePath, canonicalProjectRoot);
        const inRepoRoot = isPathInsideRoot(pathApi, canonicalSourcePath, canonicalRepoRoot);
        const isLocal = inThreadCwd || inProjectRoot || inRepoRoot;
        const matchedRoot = inThreadCwd
          ? canonicalThreadCwd
          : inProjectRoot
            ? canonicalProjectRoot
            : inRepoRoot
              ? canonicalRepoRoot
              : null;
        const title =
          matchedRoot !== null
            ? pathApi.relative(matchedRoot, canonicalSourcePath) || pathApi.basename(sourcePath)
            : shortenGlobalPath(sourcePath);
        systemParts.push(
          makeTextPart({
            partId: `sys:instr:${sourceIdx}`,
            slot: "system",
            wire: "system.instruction_source",
            role: "system",
            cat: isLocal ? "agents_local" : "agents_global",
            title,
            text: content.value,
            meta: sourcePath,
          }),
        );
      }
    }

    // 3. Skills (cached ProviderRegistry skills minus disabledSkills + setupSummary.skills).
    const seenSkills = new Set<string>();
    let skillIdx = 0;
    for (const skill of input.providerSkills) {
      const key = skill.name.toLowerCase();
      if (seenSkills.has(key)) continue;
      seenSkills.add(key);
      const text = skill.description ? `${skill.name}: ${skill.description}` : skill.name;
      systemParts.push(
        makeTextPart({
          partId: `sys:skill:${skillIdx}`,
          slot: "system",
          wire: "system.skill",
          role: "system",
          cat: "skills",
          title: skill.name,
          text,
        }),
      );
      skillIdx += 1;
    }
    for (const skillName of input.activeProviderThread?.nativeMetadata?.setupSummary?.skills ??
      []) {
      const key = skillName.toLowerCase();
      if (seenSkills.has(key) || isSkillDisabled(input.resolvedTools.disabledSkills, skillName)) {
        continue;
      }
      seenSkills.add(key);
      systemParts.push(
        makeTextPart({
          partId: `sys:skill:${skillIdx}`,
          slot: "system",
          wire: "system.skill",
          role: "system",
          cat: "skills",
          title: skillName,
          text: skillName,
        }),
      );
      skillIdx += 1;
    }

    // 4. Enabled user / session MCP servers (metadata only; never fabricate unknown schemas).
    const seenMcp = new Set<string>(["t3-code", "t3-code-direct"]);
    let mcpIdx = 0;
    for (const server of input.resolvedTools.servers) {
      if (seenMcp.has(server.name)) continue;
      seenMcp.add(server.name);
      const summary = mcpServerTransportSummary(server.transport);
      systemParts.push(
        makeTextPart({
          partId: `sys:mcp:${mcpIdx}`,
          slot: "system",
          wire: "system.mcp_server",
          role: "system",
          cat: "mcp",
          title: server.name,
          text: `${server.name} (${summary})`,
          meta: summary,
        }),
      );
      mcpIdx += 1;
    }
    for (const server of input.activeProviderThread?.nativeMetadata?.setupSummary?.mcpServers ??
      []) {
      if (seenMcp.has(server.name)) continue;
      seenMcp.add(server.name);
      const status = server.status ?? "connected";
      systemParts.push(
        makeTextPart({
          partId: `sys:mcp:${mcpIdx}`,
          slot: "system",
          wire: "system.mcp_server",
          role: "system",
          cat: "mcp",
          title: server.name,
          text: `${server.name} (${status})`,
          meta: status,
        }),
      );
      mcpIdx += 1;
    }
    for (const name of input.profileMcpNames) {
      if (name.length === 0 || seenMcp.has(name)) continue;
      seenMcp.add(name);
      systemParts.push(
        makeTextPart({
          partId: `sys:mcp:${mcpIdx}`,
          slot: "system",
          wire: "system.mcp_server",
          role: "system",
          cat: "mcp",
          title: name,
          text: `${name} (profile)`,
          meta: "profile",
        }),
      );
      mcpIdx += 1;
    }

    // 5. Tool catalog (`cm_catalog`): directly exposed T3 MCP tool schemas.
    const isSubagent =
      input.thread.delegatedFrom !== undefined || input.thread.lineage.parentThreadId !== null;
    const exposedCatalog = listExposedT3McpToolsForThread({
      driver: input.driver,
      isSubagent,
      agentFeedback: input.settings.agentFeedback.mode,
      threadGroups: input.settings.threadGroupsEnabled,
      hasForge: input.hasForge,
    });
    const toolParts: Array<InternalPart> = exposedCatalog.directTools.map((tool) => {
      const schemaJson = JSON.stringify(
        {
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        },
        null,
        2,
      );
      return makeTextPart({
        partId: `tool:t3:${tool.name}`,
        slot: "tools",
        wire: "tool.schema",
        role: "tool",
        cat: "cm_catalog",
        title: tool.name,
        text: schemaJson,
        meta:
          exposedCatalog.deferredCount > 0
            ? `direct · ${exposedCatalog.deferredCount} deferred`
            : "t3-code",
      });
    });

    return { systemParts, toolParts } as const;
  });

  // Shared computation used by both snapshot and lazy part reads.
  const computeThreadInsight = Effect.fnUntraced(function* (
    threadId: OrchestrationV2GetThreadContextInsightInput["threadId"],
  ) {
    const records = yield* projectionStore
      .getThreadRecords(threadId, [
        "providerThreads",
        "providerTurns",
        "turnItems",
        "messages",
        "runs",
        "attempts",
      ])
      .pipe(
        Effect.catchTags({
          ProjectionStoreThreadNotFoundError: (cause) =>
            Effect.fail(
              new OrchestrationV2ContextInsightError({
                threadId,
                reason: "not-found",
                cause,
              }),
            ),
        }),
        Effect.mapError((cause) =>
          cause._tag === "OrchestrationV2ContextInsightError"
            ? cause
            : new OrchestrationV2ContextInsightError({
                threadId,
                reason: "read-failed",
                cause,
              }),
        ),
      );

    const providers = yield* providerRegistry.getProviders;
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS),
    );
    const projectShell = yield* projectService.getShell(records.thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );

    const activeProviderThread =
      records.providerThreads.find((pt) => pt.id === records.thread.activeProviderThreadId) ?? null;
    const driver = resolveThreadDriver(records.thread, activeProviderThread, providers);
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    if (driver === null || !SUPPORTED_DRIVERS.has(driver)) {
      const unsupportedSnapshot: ThreadContextInsightSnapshot = {
        threadId,
        supported: false,
        fidelity: "unsupported",
        updatedAt: nowIso,
        window: emptyWindow(false),
        reconcile: computeReconcile(0, 0),
        buckets: [],
        steps: [],
        rawIndex: [],
      };
      return {
        cacheKey: `${threadId}|unsupported`,
        snapshot: unsupportedSnapshot,
        partsById: new Map(),
      } satisfies CachedInsightEntry;
    }

    const projectRoot = projectShell?.workspaceRoot ?? null;
    const threadCwd = records.thread.worktreePath ?? projectRoot;
    const effectiveProviderInstanceId =
      activeProviderThread?.providerInstanceId ?? records.thread.modelSelection.instanceId;
    const effectiveModelSelection =
      activeProviderThread?.nativeMetadata?.modelSelection ?? records.thread.modelSelection;
    const antigravityProfileDir =
      driver === "antigravity"
        ? (yield* resolveAntigravityInstanceDirectories(stateDir, effectiveProviderInstanceId).pipe(
            Effect.provideService(Digest.Digest, digest),
            Effect.provideService(Path.Path, pathApi),
          )).profile
        : null;
    const antigravityProfileMcpNames: ReadonlyArray<string> =
      antigravityProfileDir === null
        ? []
        : yield* readAntigravityProfileMcpNames(antigravityProfileDir).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, pathApi),
          );
    const resolvedTools = resolveAgentTools(
      settings,
      records.thread.projectId,
      records.thread.toolOverrides,
    );
    const settingsFingerprint = [
      resolvedTools.fingerprint,
      settings.agentFeedback.mode,
      String(settings.enableAgentBrowserAccess),
      String(settings.enableAgentDeviceAccess),
      String(settings.threadGroupsEnabled),
      antigravityProfileMcpNames.join(","),
    ].join("|");

    const matchedProvider = providers.find(
      (provider) => provider.instanceId === effectiveProviderInstanceId,
    );
    const workspaceSnapshot =
      threadCwd === null
        ? undefined
        : matchedProvider?.workspaceSnapshots?.find((snapshot) => snapshot.cwd === threadCwd);
    const providerSkills = (workspaceSnapshot?.skills ?? matchedProvider?.skills ?? []).filter(
      (skill) => skill.enabled && !isSkillDisabled(resolvedTools.disabledSkills, skill.name),
    );
    const skillsFingerprint = providerSkills
      .map((skill) => `${skill.name}:${skill.description ?? ""}`)
      .join(",");

    const instructionSources = activeProviderThread?.nativeMetadata?.instructionSources ?? [];
    const seenInstructionPaths = new Set<string>();
    const instructionSourceStats: Array<{
      readonly sourceIdx: number;
      readonly sourcePath: string;
      readonly size: number;
      readonly mtimeMs: number;
    }> = [];
    for (const [sourceIdx, sourcePath] of instructionSources.entries()) {
      const info = yield* fileSystem.stat(sourcePath).pipe(Effect.option);
      if (Option.isNone(info)) continue;
      const size = Number(info.value.size);
      if (
        info.value.type !== "File" ||
        !Number.isFinite(size) ||
        size > MAX_INSTRUCTION_SOURCE_BYTES
      ) {
        continue;
      }
      const mtimeMs = Option.isSome(info.value.mtime) ? info.value.mtime.value.getTime() : 0;
      instructionSourceStats.push({ sourceIdx, sourcePath, size, mtimeMs });
      seenInstructionPaths.add(normalizeComparisonPath(sourcePath));
      const canonicalPath = yield* fileSystem
        .realPath(sourcePath)
        .pipe(Effect.orElseSucceed(() => pathApi.resolve(sourcePath)));
      seenInstructionPaths.add(normalizeComparisonPath(canonicalPath));
    }
    if (antigravityProfileDir !== null) {
      let nextSourceIdx = instructionSources.length;
      for (const fileName of ["GEMINI.md", "AGENTS.md"]) {
        const candidatePath = pathApi.join(antigravityProfileDir, fileName);
        const info = yield* fileSystem.stat(candidatePath).pipe(Effect.option);
        if (Option.isNone(info)) continue;
        const size = Number(info.value.size);
        if (
          info.value.type !== "File" ||
          !Number.isFinite(size) ||
          size <= 0 ||
          size > MAX_INSTRUCTION_SOURCE_BYTES
        ) {
          continue;
        }
        const realSourcePath = yield* fileSystem
          .realPath(candidatePath)
          .pipe(Effect.orElseSucceed(() => pathApi.resolve(candidatePath)));
        const normalizedReal = normalizeComparisonPath(realSourcePath);
        if (seenInstructionPaths.has(normalizedReal)) continue;
        seenInstructionPaths.add(normalizedReal);
        const mtimeMs = Option.isSome(info.value.mtime) ? info.value.mtime.value.getTime() : 0;
        instructionSourceStats.push({
          sourceIdx: nextSourceIdx,
          sourcePath: realSourcePath,
          size,
          mtimeMs,
        });
        nextSourceIdx += 1;
      }
    }
    const instructionSourcesFingerprint = instructionSourceStats
      .map((entry) => `${entry.sourcePath}:${entry.size}:${entry.mtimeMs}`)
      .join("|");
    const hasForge = projectShell?.repositoryIdentity !== undefined;

    const sliced = sliceActiveWindow({
      activeProviderThread,
      runs: records.runs,
      attempts: records.attempts,
      providerTurns: records.providerTurns,
      turnItems: records.turnItems,
    });

    const rawNativeSessionId = activeProviderThread?.nativeThreadRef?.nativeId;
    const nativeSessionId =
      typeof rawNativeSessionId === "string" && rawNativeSessionId.length > 0
        ? rawNativeSessionId
        : null;
    const nativeCreatedAtMs =
      activeProviderThread !== null
        ? DateTime.toEpochMillis(activeProviderThread.createdAt)
        : DateTime.toEpochMillis(records.thread.createdAt);
    const nativeTranscript =
      nativeSessionId === null
        ? undefined
        : yield* nativeTranscriptReader
            .resolve({
              driver,
              providerInstanceId: effectiveProviderInstanceId,
              sessionId: nativeSessionId,
              cwd: threadCwd,
              createdAtMs: nativeCreatedAtMs,
              settings,
              stateDir,
            })
            .pipe(
              Effect.provideService(Digest.Digest, digest),
              Effect.provideService(Path.Path, pathApi),
            );
    const nativeTranscriptFingerprint =
      nativeTranscript === undefined
        ? ""
        : `${nativeTranscript.fingerprint.path}:${nativeTranscript.fingerprint.size}:${nativeTranscript.fingerprint.mtimeMs}:${nativeTranscript.fingerprint.ino}`;

    const cacheKey = buildCacheKey({
      thread: records.thread,
      modelSelection: effectiveModelSelection,
      activeProviderThread,
      activeTurns: sliced.activeTurns,
      activeTurnItems: sliced.activeTurnItems,
      latestCompactionId: sliced.latestCompaction?.id ?? null,
      threadCwd,
      settingsFingerprint,
      skillsFingerprint,
      instructionSourcesFingerprint,
      nativeTranscriptFingerprint,
      hasForge,
    });
    const cached = readCache(threadId, cacheKey);
    if (cached !== undefined) return cached;

    if (nativeTranscript !== undefined) {
      const measured = yield* nativeTranscriptReader.read(nativeTranscript);
      if (measured !== undefined) {
        const hasCarvableBaseline = measured.parts.some(
          (part) => part.partId === MEASURED_BASELINE_PART_ID && part.estTokens > 0,
        );
        let allParts: ReadonlyArray<InternalPart> = measured.parts;
        if (hasCarvableBaseline) {
          const { systemParts, toolParts } = yield* buildSetupAndToolParts({
            mode: "measured",
            driver,
            thread: records.thread,
            modelSelection: effectiveModelSelection,
            activeProviderThread,
            settings,
            resolvedTools,
            providerSkills,
            instructionSourceStats,
            profileMcpNames: antigravityProfileMcpNames,
            threadCwd,
            projectRoot,
            hasForge,
          });
          allParts = carveMeasuredBaselineParts({
            measuredParts: measured.parts,
            nativeBaselineParts: measured.baselineSetupParts ?? [],
            systemParts,
            toolParts,
          });
        }
        const limits = resolveWindowLimits(activeProviderThread, sliced.activeTurns);
        const measuredWindow: ContextInsightWindow = {
          measuredTokens: measured.measuredTokens,
          maxTokens: limits.maxTokens,
          compactionTrigger: limits.compactionTrigger,
          overLimit: limits.maxTokens !== null && measured.measuredTokens > limits.maxTokens,
          inputTokens: measured.inputTokens,
          cacheRead: measured.cacheRead,
          cacheWrite: measured.cacheWrite,
          lastCachePct: measured.lastCachePct,
          sessionCachePct: measured.sessionCachePct,
          cacheStepCount: measured.cacheStepCount,
          cacheMissCount: measured.cacheMissCount,
          hasCacheMetrics: measured.hasCacheMetrics,
          hasCompactionBoundary: measured.hasCompactionBoundary,
        };
        const measuredEntry = finalizeInsightSnapshot({
          threadId,
          cacheKey,
          fidelity: "measured",
          updatedAt:
            measured.latestTimestamp ??
            limits.latestUsageTimestamp ??
            DateTime.formatIso(records.thread.updatedAt),
          window: measuredWindow,
          steps: measured.steps,
          allParts,
          codemodeInputTokens: measured.codemodeInputTokens,
          codemodeTotalTokens: measured.codemodeTotalTokens,
          mediaTotalBytes: measured.mediaTotalBytes,
          mediaImageCount: measured.mediaImageCount,
        });
        writeCache(threadId, measuredEntry);
        return measuredEntry;
      }
    }

    const { systemParts, toolParts } = yield* buildSetupAndToolParts({
      mode: "reconstructed",
      driver,
      thread: records.thread,
      modelSelection: effectiveModelSelection,
      activeProviderThread,
      settings,
      resolvedTools,
      providerSkills,
      instructionSourceStats,
      profileMcpNames: antigravityProfileMcpNames,
      threadCwd,
      projectRoot,
      hasForge,
    });

    // 6. Session messages and tool items in active window.
    const messagesById = new Map(records.messages.map((message) => [message.id, message]));
    const sessionData = buildMessageParts({
      turnItems: sliced.activeTurnItems,
      messagesById,
    });

    const allParts: ReadonlyArray<InternalPart> = [
      ...systemParts,
      ...toolParts,
      ...sessionData.parts,
    ];

    const { window, steps, latestUsageTimestamp } = buildStepsAndWindow({
      activeProviderThread,
      activeTurns: sliced.activeTurns,
      attempts: records.attempts,
      messageParts: sessionData.parts,
      latestCompaction: sliced.latestCompaction,
      hasCompactionBoundary: sliced.hasCompactionBoundary,
    });

    const entry = finalizeInsightSnapshot({
      threadId,
      cacheKey,
      fidelity: allParts.length > 0 ? "reconstructed" : "usage_only",
      updatedAt: latestUsageTimestamp ?? DateTime.formatIso(records.thread.updatedAt),
      window,
      steps,
      allParts,
      codemodeInputTokens: sessionData.codemodeInputTokens,
      codemodeTotalTokens: sessionData.codemodeTotalTokens,
      mediaTotalBytes: sessionData.mediaTotalBytes,
      mediaImageCount: sessionData.mediaImageCount,
    });
    writeCache(threadId, entry);
    return entry;
  });

  const getThreadContextInsight = Effect.fn("ThreadContextInsightService.getThreadContextInsight")(
    function* (input: OrchestrationV2GetThreadContextInsightInput) {
      const entry = yield* computeThreadInsight(input.threadId);
      return entry.snapshot;
    },
  );

  const getThreadContextPart = Effect.fn("ThreadContextInsightService.getThreadContextPart")(
    function* (input: OrchestrationV2GetThreadContextPartInput) {
      const entry = yield* computeThreadInsight(input.threadId);
      const found = entry.partsById.get(input.partId);
      if (found === undefined) {
        return yield* new OrchestrationV2ContextInsightError({
          threadId: input.threadId,
          partId: input.partId,
          reason: "part-not-found",
        });
      }
      return buildPartPayload(found.part, found.offsetTokens);
    },
  );

  return ThreadContextInsightService.of({
    getThreadContextInsight,
    getThreadContextPart,
  });
});

export const layer = Layer.effect(ThreadContextInsightService, make);
