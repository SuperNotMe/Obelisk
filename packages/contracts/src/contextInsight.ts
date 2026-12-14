import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const ContextInsightCategoryId = Schema.Literals([
  "compaction",
  "shell",
  "agents",
  "codemode",
  "files",
  "media",
  "chat",
  "reasoning",
  "notices",
  "skills",
  "cm_catalog",
  "mcp",
  "agents_local",
  "agents_global",
  "baseline",
  "unattributed",
]);
export type ContextInsightCategoryId = typeof ContextInsightCategoryId.Type;

export const ContextInsightGroup = Schema.Literals(["session", "setup", "unattributed"]);
export type ContextInsightGroup = typeof ContextInsightGroup.Type;

export const ContextInsightFidelity = Schema.Literals([
  "measured",
  "reconstructed",
  "usage_only",
  "unsupported",
]);
export type ContextInsightFidelity = typeof ContextInsightFidelity.Type;

export const ContextInsightReconcileKind = Schema.Literals([
  "no_request",
  "under",
  "tolerance",
  "drift",
  "mismatch",
]);
export type ContextInsightReconcileKind = typeof ContextInsightReconcileKind.Type;

export const ContextInsightRawSlot = Schema.Literals(["system", "tools", "messages"]);
export type ContextInsightRawSlot = typeof ContextInsightRawSlot.Type;

const FiniteNumber = Schema.Number.check(Schema.isFinite());

export const ContextInsightWindow = Schema.Struct({
  measuredTokens: NonNegativeInt,
  maxTokens: Schema.NullOr(PositiveInt),
  compactionTrigger: Schema.NullOr(PositiveInt),
  overLimit: Schema.Boolean,
  inputTokens: NonNegativeInt,
  cacheRead: NonNegativeInt,
  cacheWrite: NonNegativeInt,
  lastCachePct: Schema.NullOr(FiniteNumber),
  sessionCachePct: Schema.NullOr(FiniteNumber),
  cacheStepCount: NonNegativeInt,
  cacheMissCount: NonNegativeInt,
  hasCacheMetrics: Schema.Boolean,
  hasCompactionBoundary: Schema.Boolean,
});
export type ContextInsightWindow = typeof ContextInsightWindow.Type;

export const ContextInsightReconcile = Schema.Struct({
  kind: ContextInsightReconcileKind,
  scale: FiniteNumber,
  estTotal: NonNegativeInt,
  unattributedTokens: NonNegativeInt,
  overPct: FiniteNumber,
});
export type ContextInsightReconcile = typeof ContextInsightReconcile.Type;

export const ContextInsightBucketItem = Schema.Struct({
  partId: TrimmedNonEmptyString,
  title: Schema.String,
  estTokens: NonNegativeInt,
  displayTokens: NonNegativeInt,
  meta: Schema.optional(Schema.String),
});
export type ContextInsightBucketItem = typeof ContextInsightBucketItem.Type;

export const ContextInsightBucketMeta = Schema.Struct({
  inputPct: Schema.optional(FiniteNumber),
  totalBytes: Schema.optional(NonNegativeInt),
  imageCount: Schema.optional(NonNegativeInt),
});
export type ContextInsightBucketMeta = typeof ContextInsightBucketMeta.Type;

export const ContextInsightBucket = Schema.Struct({
  id: ContextInsightCategoryId,
  group: ContextInsightGroup,
  estTokens: NonNegativeInt,
  displayTokens: NonNegativeInt,
  count: NonNegativeInt,
  items: Schema.Array(ContextInsightBucketItem),
  meta: Schema.optional(ContextInsightBucketMeta),
});
export type ContextInsightBucket = typeof ContextInsightBucket.Type;

export const ContextInsightMediaSummary = Schema.Struct({
  count: NonNegativeInt,
  totalBytes: NonNegativeInt,
  sampleDimensions: Schema.optional(Schema.String),
});
export type ContextInsightMediaSummary = typeof ContextInsightMediaSummary.Type;

export const ContextInsightStep = Schema.Struct({
  index: PositiveInt,
  promptTokens: NonNegativeInt,
  deltaTokens: NonNegativeInt,
  cacheInputTokens: NonNegativeInt,
  cacheReadTokens: NonNegativeInt,
  cachePct: Schema.NullOr(FiniteNumber),
  primaryCat: ContextInsightCategoryId,
  cats: Schema.Array(ContextInsightCategoryId),
  afterCompaction: Schema.Boolean,
  modelSwitched: Schema.Boolean,
  label: Schema.String,
});
export type ContextInsightStep = typeof ContextInsightStep.Type;

export const ContextInsightRawSectionTokens = Schema.Struct({
  input: Schema.optional(NonNegativeInt),
  output: Schema.optional(NonNegativeInt),
  error: Schema.optional(NonNegativeInt),
});
export type ContextInsightRawSectionTokens = typeof ContextInsightRawSectionTokens.Type;

export const ContextInsightRawIndexItem = Schema.Struct({
  idx: NonNegativeInt,
  partId: TrimmedNonEmptyString,
  slot: ContextInsightRawSlot,
  wire: Schema.String,
  role: Schema.String,
  cat: ContextInsightCategoryId,
  title: Schema.String,
  chars: NonNegativeInt,
  estTokens: NonNegativeInt,
  offsetTokens: NonNegativeInt,
  meta: Schema.optional(Schema.String),
  hasSections: Schema.Boolean,
  sectionTokens: Schema.optional(ContextInsightRawSectionTokens),
});
export type ContextInsightRawIndexItem = typeof ContextInsightRawIndexItem.Type;

export const ThreadContextInsightSnapshot = Schema.Struct({
  threadId: ThreadId,
  supported: Schema.Boolean,
  fidelity: ContextInsightFidelity,
  updatedAt: IsoDateTime,
  window: ContextInsightWindow,
  reconcile: ContextInsightReconcile,
  buckets: Schema.Array(ContextInsightBucket),
  mediaSummary: Schema.optional(ContextInsightMediaSummary),
  steps: Schema.Array(ContextInsightStep),
  rawIndex: Schema.Array(ContextInsightRawIndexItem),
});
export type ThreadContextInsightSnapshot = typeof ThreadContextInsightSnapshot.Type;

export const ContextInsightPartSection = Schema.Struct({
  id: Schema.Literals(["input", "output", "error"]),
  label: Schema.String,
  text: Schema.String,
  estTokens: NonNegativeInt,
  truncated: Schema.Boolean,
});
export type ContextInsightPartSection = typeof ContextInsightPartSection.Type;

export const ContextInsightPartMedia = Schema.Struct({
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: NonNegativeInt,
  assetUrl: Schema.optional(Schema.NullOr(Schema.String)),
  isImage: Schema.Boolean,
  width: Schema.optional(PositiveInt),
  height: Schema.optional(PositiveInt),
  previewSkippedReason: Schema.optional(Schema.String),
});
export type ContextInsightPartMedia = typeof ContextInsightPartMedia.Type;

export const ContextInsightPartPayload = Schema.Struct({
  partId: TrimmedNonEmptyString,
  slot: ContextInsightRawSlot,
  wire: Schema.String,
  role: Schema.String,
  cat: ContextInsightCategoryId,
  title: Schema.String,
  chars: NonNegativeInt,
  estTokens: NonNegativeInt,
  offsetTokens: NonNegativeInt,
  meta: Schema.optional(Schema.String),
  text: Schema.NullOr(Schema.String),
  truncated: Schema.Boolean,
  sections: Schema.optional(Schema.Array(ContextInsightPartSection)),
  media: Schema.optional(Schema.Array(ContextInsightPartMedia)),
});
export type ContextInsightPartPayload = typeof ContextInsightPartPayload.Type;

export const OrchestrationV2GetThreadContextInsightInput = Schema.Struct({
  threadId: ThreadId,
});
export type OrchestrationV2GetThreadContextInsightInput =
  typeof OrchestrationV2GetThreadContextInsightInput.Type;

export const OrchestrationV2GetThreadContextPartInput = Schema.Struct({
  threadId: ThreadId,
  partId: TrimmedNonEmptyString,
});
export type OrchestrationV2GetThreadContextPartInput =
  typeof OrchestrationV2GetThreadContextPartInput.Type;

export class OrchestrationV2ContextInsightError extends Schema.TaggedError<OrchestrationV2ContextInsightError>()(
  "OrchestrationV2ContextInsightError",
  {
    threadId: ThreadId,
    partId: Schema.optional(TrimmedNonEmptyString),
    reason: Schema.Literals(["not-found", "part-not-found", "read-failed"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not-found":
        return "Thread was not found.";
      case "part-not-found":
        return "Context part was not found.";
      case "read-failed":
        return "Failed to load thread context insight.";
    }
  }
}
