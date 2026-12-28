// oxlint-disable effecttsgo/node-builtin-import -- O_NOFOLLOW, lstat symlink proofs, and positional chunked reads require node:fs/promises.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  ContextInsightCategoryId,
  ContextInsightPartMedia,
  ContextInsightRawSlot,
  ContextInsightStep,
} from "@t3tools/contracts/contextInsight";
import {
  attributeMeasuredContext,
  type MeasuredContextAttribution,
  type MeasuredContextEntry,
  type MeasuredContextHiddenOutputRetention,
  type MeasuredContextRequestSample,
} from "@t3tools/shared/contextInsight";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as Schema from "effect/Schema";

const MAX_TRANSCRIPT_CACHE_ENTRIES = 8;
const READ_CHUNK_BYTES = 8 * 1024 * 1024;
// Match ThreadContextInsightService's 120k char / 256 KiB single-part wire cap (+1 char so truncation still flags).
const MAX_RETAINED_TEXT_CHARS = 120_001;
const MAX_RETAINED_TEXT_BYTES = 256 * 1024;
const MAX_IMAGE_PREVIEW_BYTES = 4 * 1024 * 1024;
const NEWLINE_BYTE = 0x0a;
const SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9._-]+$/u;

export interface ParsedTranscriptImage {
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly estTokens: number;
}

export interface MeasuredTranscriptPartSection {
  readonly id: "input" | "output" | "error";
  readonly label: string;
  readonly text: string;
  readonly estTokens: number;
}

export interface MeasuredTranscriptPart {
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
  readonly sections?: ReadonlyArray<MeasuredTranscriptPartSection>;
  readonly media?: ReadonlyArray<ContextInsightPartMedia>;
}

export interface MeasuredTranscriptFingerprint {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ino: number;
}

export interface MeasuredTranscriptContext {
  readonly fingerprint: MeasuredTranscriptFingerprint;
  readonly measuredTokens: number;
  readonly hasCompactionBoundary: boolean;
  readonly parts: ReadonlyArray<MeasuredTranscriptPart>;
  readonly baselineSetupParts?: ReadonlyArray<MeasuredTranscriptPart>;
  readonly steps: ReadonlyArray<ContextInsightStep>;
  readonly inputTokens: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly lastCachePct: number | null;
  readonly sessionCachePct: number | null;
  readonly cacheStepCount: number;
  readonly cacheMissCount: number;
  readonly hasCacheMetrics: boolean;
  readonly codemodeInputTokens: number;
  readonly codemodeTotalTokens: number;
  readonly mediaTotalBytes: number;
  readonly mediaImageCount: number;
  readonly latestTimestamp: string | null;
}

export interface TranscriptEntryDescriptor extends MeasuredContextEntry {
  readonly slot?: ContextInsightRawSlot;
  readonly wire: string;
  readonly role: string;
  readonly previewText: string;
  readonly chars: number;
  readonly meta?: string;
  readonly isError?: boolean;
  readonly toolName?: string;
  readonly pairedToolInputId?: string;
  readonly exitCode?: number;
  readonly compactionPreTokens?: number;
  readonly compactionPostTokens?: number;
  readonly image?: ParsedTranscriptImage;
}

export interface TranscriptOutputDescriptor {
  readonly id: string;
  readonly cat: ContextInsightCategoryId;
  readonly title: string;
  readonly estTokens: number;
  readonly wire: string;
  readonly role: string;
  readonly previewText: string;
  readonly chars: number;
  readonly toolName?: string;
  readonly isToolInput?: boolean;
}

export interface TranscriptRequestDescriptor {
  readonly id: string;
  readonly promptTokens: number;
  readonly outputTokens: number;
  readonly endsTurn?: boolean;
  readonly newInputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly model?: string;
  readonly timestamp?: string;
  readonly visibleOutputs: ReadonlyArray<TranscriptOutputDescriptor>;
}

export class ContextTranscriptReadError extends Schema.TaggedError<ContextTranscriptReadError>()(
  "ContextTranscriptReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to read native context transcript.";
  }
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

export function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 && segment !== "." && segment !== ".." && SAFE_SEGMENT_PATTERN.test(segment)
  );
}

export function resolveCanonicalRoot(directory: string): Promise<string | undefined> {
  return NodeFSP.realpath(directory).catch(() => undefined);
}

/**
 * Verifies every path segment below `canonicalRoot` exists with the expected type and none is a
 * symlink, preventing directory traversal and symlink escape outside the provider's root.
 */
async function verifySafeSubpath(
  canonicalRoot: string,
  segments: ReadonlyArray<string>,
  kind: "file" | "directory",
): Promise<{ readonly path: string; readonly info: NodeFS.Stats } | undefined> {
  let current = canonicalRoot;
  let info: NodeFS.Stats | undefined;
  for (const [index, segment] of segments.entries()) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.includes("/") ||
      segment.includes("\\") ||
      segment.includes("\0")
    ) {
      return undefined;
    }
    current = NodePath.join(current, segment);
    info = await NodeFSP.lstat(current).catch(() => undefined);
    const expectFile = kind === "file" && index === segments.length - 1;
    if (
      info === undefined ||
      info.isSymbolicLink() ||
      (expectFile ? !info.isFile() : !info.isDirectory())
    ) {
      return undefined;
    }
  }
  if (info === undefined) return undefined;
  return (await NodeFSP.realpath(current).catch(() => undefined)) === current
    ? { path: current, info }
    : undefined;
}

export async function statSafeTranscriptFile(
  canonicalRoot: string,
  segments: ReadonlyArray<string>,
): Promise<MeasuredTranscriptFingerprint | undefined> {
  const verified = await verifySafeSubpath(canonicalRoot, segments, "file");
  if (verified === undefined || verified.info.size === 0) return undefined;
  return {
    path: verified.path,
    size: verified.info.size,
    mtimeMs: verified.info.mtimeMs,
    ino: verified.info.ino,
  };
}

export function makeLruCache<TKey, TValue>(
  maxEntries: number,
): {
  readonly get: (key: TKey) => TValue | undefined;
  readonly set: (key: TKey, value: TValue) => void;
  readonly delete: (key: TKey) => void;
} {
  const map = new Map<TKey, TValue>();
  return {
    get: (key) => {
      const value = map.get(key);
      if (value !== undefined) {
        map.delete(key);
        map.set(key, value);
      }
      return value;
    },
    set: (key, value) => {
      map.delete(key);
      map.set(key, value);
      while (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    },
    delete: (key) => {
      map.delete(key);
    },
  };
}

interface CachedJsonlFile<TRecord> {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ino: number;
  readonly parsedByteOffset: number;
  readonly committedRecords: ReadonlyArray<TRecord>;
  readonly tailRecord: TRecord | null;
}

interface IncrementalJsonlReadResult<TRecord> {
  readonly fingerprint: MeasuredTranscriptFingerprint;
  readonly records: ReadonlyArray<TRecord>;
}

/**
 * Reusable read-only, incrementally cached JSONL reader. Streams files in 8 MiB chunks via
 * positional `O_RDONLY | O_NOFOLLOW` I/O, caches parsed records in an 8-entry LRU keyed by path,
 * preserves partial trailing lines across reads, and resets cleanly on truncation or inode change.
 */
export function makeIncrementalJsonlCache<TRecord>(options: {
  readonly parseLine: (lineText: string) => TRecord | undefined;
  readonly maxEntries?: number;
}): {
  readonly read: (
    fingerprint: MeasuredTranscriptFingerprint,
  ) => Promise<IncrementalJsonlReadResult<TRecord> | undefined>;
} {
  const cache = makeLruCache<string, CachedJsonlFile<TRecord>>(
    options.maxEntries ?? MAX_TRANSCRIPT_CACHE_ENTRIES,
  );

  const read = async (
    fingerprint: MeasuredTranscriptFingerprint,
  ): Promise<IncrementalJsonlReadResult<TRecord> | undefined> => {
    const existing = cache.get(fingerprint.path);
    if (
      existing !== undefined &&
      existing.size === fingerprint.size &&
      existing.mtimeMs === fingerprint.mtimeMs &&
      existing.ino === fingerprint.ino
    ) {
      const records =
        existing.tailRecord !== null
          ? [...existing.committedRecords, existing.tailRecord]
          : existing.committedRecords;
      return { fingerprint, records };
    }

    const canAppend =
      existing !== undefined &&
      existing.ino === fingerprint.ino &&
      fingerprint.size > existing.size &&
      existing.parsedByteOffset <= fingerprint.size;

    const handle = await NodeFSP.open(
      fingerprint.path,
      NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size === 0) return undefined;
      const liveFingerprint: MeasuredTranscriptFingerprint = {
        path: fingerprint.path,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
      };

      const incremental =
        canAppend && stat.ino === existing.ino && stat.size >= existing.parsedByteOffset;
      const startOffset = incremental ? existing.parsedByteOffset : 0;
      const chunkBuf = Buffer.allocUnsafe(
        Math.min(READ_CHUNK_BYTES, Math.max(1, stat.size - startOffset)),
      );
      const newRecords: Array<TRecord> = [];
      let filePos = startOffset;
      let nextByteOffset = startOffset;
      let carryover: Buffer<ArrayBufferLike> = Buffer.alloc(0);

      while (filePos < stat.size) {
        const toRead = Math.min(chunkBuf.length, stat.size - filePos);
        const { bytesRead } = await handle.read(chunkBuf, 0, toRead, filePos);
        if (bytesRead === 0) break;
        const slice = chunkBuf.subarray(0, bytesRead);
        const combined = carryover.length > 0 ? Buffer.concat([carryover, slice]) : slice;
        const combinedBaseOffset = filePos - carryover.length;

        let lineStart = 0;
        while (lineStart < combined.length) {
          const newlineIdx = combined.indexOf(NEWLINE_BYTE, lineStart);
          if (newlineIdx === -1) break;
          const lineText = combined.subarray(lineStart, newlineIdx).toString("utf8").trim();
          if (lineText.length > 0) {
            const parsed = options.parseLine(lineText);
            if (parsed !== undefined) newRecords.push(parsed);
          }
          lineStart = newlineIdx + 1;
          nextByteOffset = combinedBaseOffset + lineStart;
        }
        carryover =
          lineStart < combined.length ? Buffer.from(combined.subarray(lineStart)) : Buffer.alloc(0);
        filePos += bytesRead;
      }

      let tailRecord: TRecord | null = null;
      if (carryover.length > 0) {
        const tailText = carryover.toString("utf8").trim();
        if (tailText.length > 0) {
          tailRecord = options.parseLine(tailText) ?? null;
        }
      }

      const committedRecords = incremental
        ? [...existing.committedRecords, ...newRecords]
        : newRecords;
      const updated: CachedJsonlFile<TRecord> = {
        path: liveFingerprint.path,
        size: liveFingerprint.size,
        mtimeMs: liveFingerprint.mtimeMs,
        ino: liveFingerprint.ino,
        parsedByteOffset: nextByteOffset,
        committedRecords,
        tailRecord,
      };
      cache.set(liveFingerprint.path, updated);
      const records =
        updated.tailRecord !== null ? [...committedRecords, updated.tailRecord] : committedRecords;
      return { fingerprint: liveFingerprint, records };
    } finally {
      await handle.close();
    }
  };

  return { read };
}

function safeSliceEnd(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return Math.max(0, Math.min(text.length, end));
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

export function retainPreviewText(text: string): string {
  let clamped =
    text.length <= MAX_RETAINED_TEXT_CHARS
      ? text
      : text.slice(0, safeSliceEnd(text, MAX_RETAINED_TEXT_CHARS));
  if (Buffer.byteLength(clamped, "utf8") <= MAX_RETAINED_TEXT_BYTES) {
    return clamped;
  }
  let low = 0;
  let high = clamped.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(clamped.slice(0, mid), "utf8") <= MAX_RETAINED_TEXT_BYTES) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  clamped = clamped.slice(0, safeSliceEnd(clamped, low));
  return clamped;
}

export function firstLinePreview(text: string, maxLen = 80): string {
  const line =
    text
      .split(/\r?\n/u)
      .map((entry) => entry.trim())
      .find((entry) => entry.length > 0) ?? "";
  if (line.length <= maxLen) return line;
  return `${line.slice(0, maxLen - 1)}…`;
}

export function stringifyArgs(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function pickStringArg(
  record: Record<string, unknown>,
  keys: ReadonlyArray<string>,
): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

export function estimateBase64DecodedBytes(base64: string): number {
  const compact = base64.replace(/\s+/gu, "");
  if (compact.length === 0) return 0;
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
}

export function estimateImageTokens(sizeBytes: number): number {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return 85;
  return Math.max(85, Math.min(4_000, Math.round(sizeBytes / 750)));
}

export function shortFileLabel(filePath: string): string {
  const parts = filePath.split(/[\\/]/u).filter(Boolean);
  return parts.length <= 2 ? filePath : parts.slice(-2).join("/");
}

function roundPct(value: number): number {
  return Math.round(value * 100) / 100;
}

function summarizeAttributionStepsByTurn(attribution: MeasuredContextAttribution): {
  readonly steps: ReadonlyArray<ContextInsightStep>;
  readonly inputTokens: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly lastCachePct: number | null;
  readonly sessionCachePct: number | null;
  readonly cacheStepCount: number;
  readonly cacheMissCount: number;
  readonly hasCacheMetrics: boolean;
  readonly latestTimestamp: string | null;
} {
  let sumNewInput = 0;
  let sumCacheRead = 0;
  let sumCacheWrite = 0;
  let cacheStepCount = 0;
  let cacheMissCount = 0;
  let hasCacheMetrics = false;
  let lastCachePct: number | null = null;
  let latestTimestamp: string | null = null;

  for (let i = 0; i < attribution.steps.length; i += 1) {
    const step = attribution.steps[i]!;
    sumNewInput += step.newInputTokens;
    sumCacheRead += step.cacheReadTokens;
    sumCacheWrite += step.cacheWriteTokens;
    if (step.cachePct !== null) {
      hasCacheMetrics = true;
      cacheStepCount += 1;
      lastCachePct = step.cachePct;
      if (i > 0 && step.cachePct < 50) {
        cacheMissCount += 1;
      }
    }
    if (step.timestamp !== undefined) {
      latestTimestamp = step.timestamp;
    }
  }

  // Aggregate per-request steps into turn-level steps to match the estimation path's wire granularity.
  const turnSteps: Array<ContextInsightStep> = [];
  let prevTurnPromptTokens = 0;
  let turnStart = 0;

  while (turnStart < attribution.steps.length) {
    let turnEnd = turnStart;
    while (turnEnd < attribution.steps.length - 1 && !attribution.steps[turnEnd]!.endsTurn) {
      turnEnd += 1;
    }

    const turnIdx = turnSteps.length;
    const finalReq = attribution.steps[turnEnd]!;
    const promptTokens = finalReq.promptTokens;
    const deltaTokens =
      turnIdx === 0 ? promptTokens : Math.max(0, promptTokens - prevTurnPromptTokens);

    let turnCacheInput = 0;
    let turnCacheRead = 0;
    let turnHasCache = false;
    let modelSwitched = false;
    const mergedCats = new Map<ContextInsightCategoryId, number>();

    for (let r = turnStart; r <= turnEnd; r += 1) {
      const req = attribution.steps[r]!;
      if (req.cachePct !== null) {
        turnHasCache = true;
        turnCacheInput += req.cacheInputTokens;
        turnCacheRead += req.cacheReadTokens;
      }
      if (req.modelSwitched) modelSwitched = true;
      for (const [cat, tokens] of req.tokensByCat) {
        mergedCats.set(cat, (mergedCats.get(cat) ?? 0) + tokens);
      }
    }

    let primaryCat: ContextInsightCategoryId =
      turnIdx === 0 && mergedCats.size === 0 ? "baseline" : "chat";
    let bestTokens = -1;
    for (const [cat, tokens] of mergedCats) {
      if (tokens > bestTokens) {
        bestTokens = tokens;
        primaryCat = cat;
      }
    }
    const cats: ReadonlyArray<ContextInsightCategoryId> =
      mergedCats.size === 0 ? [primaryCat] : [...mergedCats.keys()];

    turnSteps.push({
      index: turnIdx + 1,
      promptTokens,
      deltaTokens,
      cacheInputTokens: turnCacheInput,
      cacheReadTokens: turnCacheRead,
      cachePct:
        turnHasCache && turnCacheInput > 0
          ? roundPct((Math.min(turnCacheRead, turnCacheInput) / turnCacheInput) * 100)
          : null,
      primaryCat,
      cats,
      afterCompaction: turnIdx === 0 && attribution.hasCompactionBoundary,
      modelSwitched,
      label: `#${turnIdx + 1}`,
    });

    prevTurnPromptTokens = promptTokens;
    turnStart = turnEnd + 1;
  }

  const totalCacheDenom = sumNewInput + sumCacheRead + sumCacheWrite;
  const sessionCachePct =
    hasCacheMetrics && totalCacheDenom > 0
      ? roundPct((sumCacheRead / totalCacheDenom) * 100)
      : null;

  return {
    steps: turnSteps,
    inputTokens: sumNewInput,
    cacheRead: sumCacheRead,
    cacheWrite: sumCacheWrite,
    lastCachePct,
    sessionCachePct,
    cacheStepCount,
    cacheMissCount,
    hasCacheMetrics,
    latestTimestamp,
  };
}

/**
 * Shared provider-agnostic builder converting normalized transcript entries and requests into a
 * `MeasuredTranscriptContext` with paired tool sections, setup/session parts, media metadata,
 * folded hidden thinking, and turn-aggregated steps.
 */
export function buildMeasuredTranscriptContext(input: {
  readonly fingerprint: MeasuredTranscriptFingerprint;
  readonly entries: ReadonlyArray<TranscriptEntryDescriptor>;
  readonly requests: ReadonlyArray<TranscriptRequestDescriptor>;
  readonly hiddenOutputRetention: MeasuredContextHiddenOutputRetention;
  readonly baselineSetupParts?: ReadonlyArray<MeasuredTranscriptPart>;
}): MeasuredTranscriptContext | undefined {
  if (input.requests.length === 0) return undefined;

  const requestSamples: Array<MeasuredContextRequestSample> = input.requests.map((req) => ({
    id: req.id,
    promptTokens: req.promptTokens,
    outputTokens: req.outputTokens,
    ...(req.endsTurn === undefined ? {} : { endsTurn: req.endsTurn }),
    ...(req.newInputTokens === undefined ? {} : { newInputTokens: req.newInputTokens }),
    ...(req.cacheReadTokens === undefined ? {} : { cacheReadTokens: req.cacheReadTokens }),
    ...(req.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: req.cacheWriteTokens }),
    ...(req.model === undefined ? {} : { model: req.model }),
    ...(req.timestamp === undefined ? {} : { timestamp: req.timestamp }),
    visibleOutputs: req.visibleOutputs.map((out) => ({
      id: out.id,
      cat: out.cat,
      title: out.title,
      estTokens: out.estTokens,
    })),
  }));

  const attribution = attributeMeasuredContext({
    entries: input.entries,
    requests: requestSamples,
    hiddenOutputRetention: input.hiddenOutputRetention,
  });
  if (!attribution.hasMeasuredRequests) return undefined;

  const entryById = new Map<string, TranscriptEntryDescriptor>();
  const pairedOutputIdByInputId = new Map<string, string>();
  for (const entry of input.entries) {
    entryById.set(entry.id, entry);
    if (
      entry.pairedToolInputId !== undefined &&
      !pairedOutputIdByInputId.has(entry.pairedToolInputId)
    ) {
      pairedOutputIdByInputId.set(entry.pairedToolInputId, entry.id);
    }
  }
  const outputById = new Map<string, TranscriptOutputDescriptor>();
  for (const req of input.requests) {
    for (const out of req.visibleOutputs) {
      outputById.set(out.id, out);
    }
  }

  const attributedById = new Map(attribution.items.map((item) => [item.id, item]));
  const consumedOutputIds = new Set<string>();
  const parts: Array<MeasuredTranscriptPart> = [];
  let codemodeInputTokens = 0;
  let codemodeTotalTokens = 0;
  let mediaTotalBytes = 0;
  let mediaImageCount = 0;
  let foldedHiddenThinkingTokens = 0;
  let foldedHiddenThinkingCount = 0;

  if (attribution.baselineTokens > 0) {
    parts.push({
      partId: "measured:baseline",
      slot: "system",
      wire: "system.baseline",
      role: "system",
      cat: "baseline",
      title: "System & tools",
      text: "Measured provider baseline (system prompt, rules, and tool schemas).",
      chars: 0,
      estTokens: attribution.baselineTokens,
      meta: "measured",
    });
  }

  for (const item of attribution.items) {
    if (item.source === "baseline") continue;
    if (consumedOutputIds.has(item.id)) continue;

    // Fold tool-only requests' standalone hidden thinking into at most one reasoning part.
    if (item.source === "hidden_thinking") {
      foldedHiddenThinkingTokens += item.tokens;
      foldedHiddenThinkingCount += 1;
      continue;
    }

    const outDesc = outputById.get(item.id);
    if (outDesc !== undefined) {
      if (outDesc.isToolInput) {
        const pairedOutputId = pairedOutputIdByInputId.get(item.id);
        const pairedAttr =
          pairedOutputId !== undefined ? attributedById.get(pairedOutputId) : undefined;
        const pairedDesc = pairedOutputId !== undefined ? entryById.get(pairedOutputId) : undefined;
        if (pairedOutputId !== undefined && pairedAttr !== undefined) {
          consumedOutputIds.add(pairedOutputId);
        }

        const sections: Array<MeasuredTranscriptPartSection> = [];
        if (outDesc.previewText.length > 0 || item.tokens > 0) {
          sections.push({
            id: "input",
            label: "Input",
            text: outDesc.previewText || (outDesc.toolName ?? "tool_call"),
            estTokens: item.tokens,
          });
        }
        let outputChars = 0;
        let outputTokens = 0;
        const metaParts: Array<string> = [];
        if (pairedAttr !== undefined && pairedDesc !== undefined) {
          const failed = pairedDesc.isError === true;
          outputChars = pairedDesc.chars;
          outputTokens = pairedAttr.tokens;
          sections.push({
            id: failed ? "error" : "output",
            label: failed ? "Error" : "Output",
            text: pairedDesc.previewText,
            estTokens: outputTokens,
          });
          if (pairedDesc.exitCode !== undefined) metaParts.push(`exit ${pairedDesc.exitCode}`);
          if (pairedAttr.isEstimated) metaParts.push("estimated");
        }
        const totalTokens = item.tokens + outputTokens;
        if (item.cat === "codemode") {
          codemodeInputTokens += item.tokens;
          codemodeTotalTokens += totalTokens;
        }
        parts.push({
          partId: item.id,
          slot: "messages",
          wire: outDesc.wire,
          role: "tool",
          cat: item.cat,
          title: item.title,
          text: sections.length > 0 ? null : "",
          chars: outDesc.chars + outputChars,
          estTokens: totalTokens,
          ...(metaParts.length > 0 ? { meta: metaParts.join(" · ") } : {}),
          ...(sections.length > 0 ? { sections } : {}),
        });
        continue;
      }

      if (item.cat === "codemode") {
        codemodeInputTokens += item.tokens;
        codemodeTotalTokens += item.tokens;
      }
      const hiddenDelta = Math.max(0, item.tokens - item.estTokens);
      parts.push({
        partId: item.id,
        slot: "messages",
        wire: outDesc.wire,
        role: outDesc.role,
        cat: item.cat,
        title: item.title,
        text: outDesc.previewText,
        chars: outDesc.chars,
        estTokens: item.tokens,
        ...(hiddenDelta > 0 ? { meta: `+${hiddenDelta} hidden` } : {}),
      });
      continue;
    }

    const entryDesc = entryById.get(item.id);
    if (entryDesc === undefined) continue;

    if (entryDesc.isCompaction) {
      const postTokens = entryDesc.compactionPostTokens ?? attribution.steps[0]?.promptTokens;
      const metaParts = [
        entryDesc.compactionPreTokens !== undefined && entryDesc.compactionPreTokens > 0
          ? `before ${entryDesc.compactionPreTokens}`
          : null,
        postTokens !== undefined && postTokens > 0 ? `after ${postTokens}` : null,
      ].filter((entry): entry is string => entry !== null);
      parts.push({
        partId: item.id,
        slot: "messages",
        wire: "message.compaction",
        role: "system",
        cat: "compaction",
        title: entryDesc.title,
        text: entryDesc.previewText,
        chars: entryDesc.chars,
        estTokens: item.tokens,
        ...(metaParts.length > 0 ? { meta: metaParts.join(" · ") } : {}),
      });
      continue;
    }

    if (entryDesc.image !== undefined) {
      mediaImageCount += 1;
      mediaTotalBytes += entryDesc.image.sizeBytes;
      const sizeLabel = formatBytes(entryDesc.image.sizeBytes);
      const previewSkippedReason =
        entryDesc.image.sizeBytes > MAX_IMAGE_PREVIEW_BYTES
          ? "Preview skipped (over 4 MB)"
          : undefined;
      parts.push({
        partId: item.id,
        slot: "messages",
        wire: entryDesc.wire,
        role: entryDesc.role,
        cat: "media",
        title: item.title,
        text: entryDesc.previewText,
        chars: entryDesc.previewText.length,
        estTokens: item.tokens,
        meta: item.isEstimated ? `${sizeLabel} · estimated` : sizeLabel,
        media: [
          {
            name: item.title,
            mimeType: entryDesc.image.mimeType,
            sizeBytes: entryDesc.image.sizeBytes,
            assetUrl: null,
            isImage: true,
            ...(previewSkippedReason === undefined ? {} : { previewSkippedReason }),
          },
        ],
      });
      continue;
    }

    if (entryDesc.role === "tool") {
      if (item.cat === "codemode") {
        codemodeTotalTokens += item.tokens;
      }
      const failed = entryDesc.isError === true;
      const metaParts = [
        entryDesc.exitCode !== undefined ? `exit ${entryDesc.exitCode}` : null,
        item.isEstimated ? "estimated" : null,
      ].filter((entry): entry is string => entry !== null);
      parts.push({
        partId: item.id,
        slot: "messages",
        wire: entryDesc.wire,
        role: "tool",
        cat: item.cat,
        title: item.title,
        text: null,
        chars: entryDesc.chars,
        estTokens: item.tokens,
        ...(metaParts.length > 0 ? { meta: metaParts.join(" · ") } : {}),
        sections: [
          {
            id: failed ? "error" : "output",
            label: failed ? "Error" : "Output",
            text: entryDesc.previewText,
            estTokens: item.tokens,
          },
        ],
      });
      continue;
    }

    const metaParts = [entryDesc.meta ?? null, item.isEstimated ? "estimated" : null].filter(
      (entry): entry is string => entry !== null,
    );
    parts.push({
      partId: item.id,
      slot: entryDesc.slot ?? "messages",
      wire: entryDesc.wire,
      role: entryDesc.role,
      cat: item.cat,
      title: item.title,
      text: entryDesc.previewText,
      chars: entryDesc.chars,
      estTokens: item.tokens,
      ...(metaParts.length > 0 ? { meta: metaParts.join(" · ") } : {}),
    });
  }

  if (foldedHiddenThinkingTokens > 0) {
    parts.push({
      partId: "measured:hidden_thinking",
      slot: "messages",
      wire: "message.reasoning",
      role: "assistant",
      cat: "reasoning",
      title: "Thinking",
      text: "Model reasoning tokens not included in the visible transcript.",
      chars: 0,
      estTokens: foldedHiddenThinkingTokens,
      meta:
        foldedHiddenThinkingCount > 1 ? `hidden · ${foldedHiddenThinkingCount} steps` : "hidden",
    });
  }

  const summary = summarizeAttributionStepsByTurn(attribution);
  return {
    fingerprint: input.fingerprint,
    measuredTokens: attribution.measuredTokens,
    hasCompactionBoundary: attribution.hasCompactionBoundary,
    parts,
    ...(input.baselineSetupParts !== undefined && input.baselineSetupParts.length > 0
      ? { baselineSetupParts: input.baselineSetupParts }
      : {}),
    ...summary,
    codemodeInputTokens,
    codemodeTotalTokens,
    mediaTotalBytes,
    mediaImageCount,
  };
}
