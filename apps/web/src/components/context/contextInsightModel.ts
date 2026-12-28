import type {
  ContextInsightBucket,
  ContextInsightCategoryId,
  ThreadContextInsightSnapshot,
} from "@t3tools/contracts/contextInsight";
import { resolveCompactionTrigger } from "@t3tools/client-runtime/state/context-insight";
import {
  SESSION_CONTEXT_CATEGORIES,
  SETUP_CONTEXT_CATEGORIES,
} from "@t3tools/shared/contextInsight";

/** The folded `Setup` / `Other` tile, which stands for every small category. */
export const SMALL_KEY = "__small";
export type ContextFocusId = ContextInsightCategoryId | typeof SMALL_KEY;

const SESSION_SET = new Set<ContextInsightCategoryId>(SESSION_CONTEXT_CATEGORIES);
const SETUP_SET = new Set<ContextInsightCategoryId>(SETUP_CONTEXT_CATEGORIES);

export const isSetupCategory = (id: ContextInsightCategoryId) => SETUP_SET.has(id);

export interface ContextRailSegment {
  readonly cat: ContextInsightCategoryId;
  readonly value: number;
}

export interface ContextInsightView {
  readonly measured: number;
  readonly limit: number | null;
  readonly usagePct: number | null;
  readonly overLimit: boolean;
  readonly trigger: number | null;
  readonly unattributedTokens: number;
  readonly smallSet: ReadonlySet<ContextInsightCategoryId>;
  /** What a ledger share is out of: the measured prompt, else the estimate. */
  readonly denom: number;
  /** Estimates are too far off the measured total to draw. */
  readonly suppressed: boolean;
  readonly useDisplay: boolean;
  readonly railSegments: ReadonlyArray<ContextRailSegment>;
  readonly railFree: number;
  readonly notchRatio: number | null;
  readonly sessionBuckets: ReadonlyArray<ContextInsightBucket>;
  readonly setupBuckets: ReadonlyArray<ContextInsightBucket>;
  readonly sessionSum: number;
  readonly setupSum: number;
  readonly hasUnattributedRow: boolean;
  readonly hasMediaRow: boolean;
  readonly hasUnattributedTile: boolean;
  readonly showCache: boolean;
  readonly cacheLow: boolean;
  readonly showContent: boolean;
  readonly showMap: boolean;
  readonly showSteps: boolean;
}

export function deriveContextInsightView(
  snapshot: ThreadContextInsightSnapshot,
): ContextInsightView {
  const { window, reconcile, buckets } = snapshot;
  const measured = window.measuredTokens;
  const limit = window.maxTokens;
  const denom = measured > 0 ? measured : Math.max(1, reconcile.estTotal);
  const suppressed = reconcile.kind === "mismatch";
  const useDisplay = measured > 0 && !suppressed;
  const safeD = Math.max(1, limit !== null && limit > 0 ? Math.max(limit, measured) : measured);
  const mapDenom = Math.max(1, measured);
  const unattributedTokens = reconcile.unattributedTokens;

  const smallSet = new Set<ContextInsightCategoryId>();
  const railSegments: ContextRailSegment[] = [];
  const sessionBuckets: ContextInsightBucket[] = [];
  const setupBuckets: ContextInsightBucket[] = [];
  let shown = 0;
  let sessionSum = 0;
  let setupSum = 0;
  let hasMediaBucket = false;
  for (const bucket of buckets) {
    if (bucket.id === "media" && bucket.estTokens > 0) hasMediaBucket = true;
    if (bucket.displayTokens > 0 && bucket.displayTokens / mapDenom < 0.018)
      smallSet.add(bucket.id);
    if (bucket.displayTokens > 0 && bucket.displayTokens / safeD >= 0.0025) {
      railSegments.push({ cat: bucket.id, value: bucket.displayTokens });
      shown += bucket.displayTokens;
    }
    const tokens = useDisplay ? bucket.displayTokens : bucket.estTokens;
    if (SESSION_SET.has(bucket.id)) {
      sessionBuckets.push(bucket);
      sessionSum += tokens;
    } else if (SETUP_SET.has(bucket.id)) {
      setupBuckets.push(bucket);
      setupSum += tokens;
    }
  }
  if (unattributedTokens > 0 && unattributedTokens / safeD >= 0.0025) {
    railSegments.push({ cat: "unattributed", value: unattributedTokens });
    shown += unattributedTokens;
  }
  const trigger = resolveCompactionTrigger(window);
  const mediaCount = snapshot.mediaSummary?.count ?? 0;
  const showContent = !(reconcile.kind === "no_request" && reconcile.estTotal <= 0);
  return {
    measured,
    limit,
    usagePct: limit !== null && limit > 0 ? Math.round((measured / limit) * 100) : null,
    overLimit: window.overLimit,
    trigger,
    unattributedTokens,
    smallSet,
    denom,
    suppressed,
    useDisplay,
    railSegments,
    railFree: Math.max(0, safeD - shown),
    notchRatio: trigger !== null && trigger > 0 && trigger < safeD ? trigger / safeD : null,
    sessionBuckets,
    setupBuckets,
    sessionSum,
    setupSum,
    hasUnattributedRow:
      reconcile.kind === "under" && unattributedTokens >= Math.max(400, denom * 0.015),
    hasMediaRow: mediaCount > 0 && !hasMediaBucket,
    hasUnattributedTile: unattributedTokens > 0 && unattributedTokens / mapDenom >= 0.015,
    showCache:
      window.hasCacheMetrics && measured > 0 && (window.cacheStepCount > 1 || window.cacheRead > 0),
    cacheLow: window.cacheStepCount >= 3 && (window.sessionCachePct ?? 100) < 50,
    showContent,
    showMap: showContent && !suppressed && measured > 0,
    showSteps: showContent && snapshot.steps.length > 0,
  };
}

export function focusMatches(
  focus: ContextFocusId | null,
  id: ContextInsightCategoryId,
  smallSet: ReadonlySet<ContextInsightCategoryId>,
): boolean {
  if (focus === null) return false;
  return focus === SMALL_KEY ? smallSet.has(id) : focus === id;
}

/** `52.30%`: the session cache share, to two decimals as the header shows it. */
export const formatCachePct = (pct: number | null) => `${(pct ?? 0).toFixed(2)}%`;
