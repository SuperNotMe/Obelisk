import type {
  ContextInsightCategoryId,
  ContextInsightGroup,
  ContextInsightReconcile,
} from "@t3tools/contracts/contextInsight";

export const SESSION_CONTEXT_CATEGORIES = [
  "compaction",
  "shell",
  "agents",
  "codemode",
  "files",
  "media",
  "chat",
  "reasoning",
  "notices",
] as const satisfies ReadonlyArray<ContextInsightCategoryId>;

export const SETUP_CONTEXT_CATEGORIES = [
  "skills",
  "cm_catalog",
  "mcp",
  "agents_local",
  "agents_global",
  "baseline",
] as const satisfies ReadonlyArray<ContextInsightCategoryId>;

export const CONTEXT_CATEGORY_GROUP = {
  compaction: "session",
  shell: "session",
  agents: "session",
  codemode: "session",
  files: "session",
  media: "session",
  chat: "session",
  reasoning: "session",
  notices: "session",
  skills: "setup",
  cm_catalog: "setup",
  mcp: "setup",
  agents_local: "setup",
  agents_global: "setup",
  baseline: "setup",
  unattributed: "unattributed",
} as const satisfies Readonly<Record<ContextInsightCategoryId, ContextInsightGroup>>;

const ASCII_CHARS_PER_TOKEN = 3.8;
const MULTIBYTE_CHARS_PER_TOKEN = 1.8;
const RECONCILE_TOLERANCE_MAX_PCT = 5;
const RECONCILE_DRIFT_MAX_PCT = 15;

export function estimateContextTokens(text: string): number {
  if (text.length === 0) return 0;
  let ascii = 0;
  let multibyte = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) <= 0x7f) {
      ascii += 1;
    } else {
      multibyte += 1;
    }
  }
  return Math.max(
    1,
    Math.round(ascii / ASCII_CHARS_PER_TOKEN + multibyte / MULTIBYTE_CHARS_PER_TOKEN),
  );
}

export function computeReconcile(measured: number, estTotal: number): ContextInsightReconcile {
  const safeEst = Number.isFinite(estTotal) ? Math.max(0, Math.round(estTotal)) : 0;
  const safeMeasured = Number.isFinite(measured) ? Math.max(0, Math.round(measured)) : 0;
  if (safeMeasured <= 0) {
    return {
      kind: "no_request",
      scale: 1,
      estTotal: safeEst,
      unattributedTokens: 0,
      overPct: 0,
    };
  }
  if (safeEst <= safeMeasured) {
    return {
      kind: "under",
      scale: 1,
      estTotal: safeEst,
      unattributedTokens: safeMeasured - safeEst,
      overPct: 0,
    };
  }
  const rawOverPct = ((safeEst - safeMeasured) / safeMeasured) * 100;
  const overPct = Math.round(rawOverPct * 100) / 100;
  const scale = safeMeasured / safeEst;
  const kind =
    rawOverPct <= RECONCILE_TOLERANCE_MAX_PCT
      ? "tolerance"
      : rawOverPct <= RECONCILE_DRIFT_MAX_PCT
        ? "drift"
        : "mismatch";
  return {
    kind,
    scale,
    estTotal: safeEst,
    unattributedTokens: 0,
    overPct,
  };
}

export interface MeasuredContextEntry {
  readonly id: string;
  readonly cat: ContextInsightCategoryId;
  readonly title: string;
  readonly estTokens?: number;
  readonly text?: string;
  /**
   * Request interval index: `0` = before `requests[0]`, `k` = added after `requests[k - 1]` and
   * before `requests[k]`, `requests.length` = trailing items added after the latest request.
   */
  readonly intervalIndex: number;
  /** Marks a compaction boundary; resets the active window and keeps this entry in `compaction`. */
  readonly isCompaction?: boolean;
}

export interface MeasuredContextVisibleOutput {
  readonly id: string;
  readonly cat: ContextInsightCategoryId;
  readonly title: string;
  readonly estTokens?: number;
  readonly text?: string;
}

export type MeasuredContextHiddenOutputRetention = "full" | "tool_loop";

export interface MeasuredContextRequestSample {
  readonly id: string;
  /** Full prompt length sent to the model (e.g. non-cached input + cache read + cache write). */
  readonly promptTokens: number;
  /** Measured total output tokens produced by the model on this request. */
  readonly outputTokens: number;
  readonly visibleOutputs: ReadonlyArray<MeasuredContextVisibleOutput>;
  /** Marks a turn-ending request (no pending tool calls) for `tool_loop` retention and turn-level step aggregation. */
  readonly endsTurn?: boolean;
  readonly newInputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly model?: string;
  readonly timestamp?: string;
}

export interface MeasuredContextInput {
  readonly entries: ReadonlyArray<MeasuredContextEntry>;
  readonly requests: ReadonlyArray<MeasuredContextRequestSample>;
  /**
   * Controls whether hidden output tokens stay in the active context window across turns.
   * Defaults to `"full"`.
   */
  readonly hiddenOutputRetention?: MeasuredContextHiddenOutputRetention;
}

export interface MeasuredContextAttributedItem {
  readonly id: string;
  readonly cat: ContextInsightCategoryId;
  readonly title: string;
  readonly tokens: number;
  readonly estTokens: number;
  readonly source: "entry" | "output" | "hidden_thinking" | "baseline" | "trailing";
  readonly isEstimated: boolean;
}

export interface MeasuredContextStepSummary {
  readonly index: number;
  readonly promptTokens: number;
  readonly outputTokens: number;
  readonly deltaTokens: number;
  readonly newInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly cacheInputTokens: number;
  readonly cachePct: number | null;
  readonly primaryCat: ContextInsightCategoryId;
  readonly cats: ReadonlyArray<ContextInsightCategoryId>;
  readonly tokensByCat: ReadonlyMap<ContextInsightCategoryId, number>;
  readonly endsTurn: boolean;
  readonly afterCompaction: boolean;
  readonly modelSwitched: boolean;
  readonly model?: string;
  readonly timestamp?: string;
}

export interface MeasuredContextAttribution {
  readonly hasMeasuredRequests: boolean;
  readonly hasCompactionBoundary: boolean;
  /** Latest measured context total (`lastPrompt + lastOutput + sum(trailing)`). */
  readonly measuredTokens: number;
  readonly baselineTokens: number;
  readonly items: ReadonlyArray<MeasuredContextAttributedItem>;
  readonly steps: ReadonlyArray<MeasuredContextStepSummary>;
}

const CALIBRATION_WINDOW_SIZE = 8;
const CALIBRATION_MIN_RATIO = 0.5;
const CALIBRATION_MAX_RATIO = 2.5;

function resolveEntryEst(item: { readonly estTokens?: number; readonly text?: string }): number {
  if (item.estTokens !== undefined && Number.isFinite(item.estTokens)) {
    return Math.max(0, Math.round(item.estTokens));
  }
  return item.text !== undefined && item.text.length > 0 ? estimateContextTokens(item.text) : 0;
}

function clampNonNegativeInt(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

function roundPctTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Deterministic Hamilton / largest-remainder integer distribution preserving `sum === total`. */
export function distributeIntegerTokens(
  total: number,
  weights: ReadonlyArray<number>,
): Array<number> {
  const count = weights.length;
  if (count === 0) return [];
  const safeTotal = Math.max(0, Math.round(total));
  if (safeTotal === 0) return Array.from({ length: count }, () => 0);

  const safeWeights = weights.map((weight) => (Number.isFinite(weight) && weight > 0 ? weight : 0));
  const weightSum = safeWeights.reduce((sum, weight) => sum + weight, 0);
  if (weightSum <= 0) {
    const base = Math.floor(safeTotal / count);
    const rem = safeTotal - base * count;
    return Array.from({ length: count }, (_, index) => base + (index < rem ? 1 : 0));
  }

  const exact = safeWeights.map((weight) => (weight / weightSum) * safeTotal);
  const allocations = exact.map((value) => Math.floor(value));
  const remainder = safeTotal - allocations.reduce((sum, value) => sum + value, 0);
  if (remainder > 0) {
    const order = exact
      .map((value, index) => ({ frac: value - allocations[index]!, index }))
      .sort((left, right) => right.frac - left.frac || left.index - right.index);
    for (let i = 0; i < remainder; i += 1) {
      allocations[order[i]!.index]! += 1;
    }
  }
  return allocations;
}

function summarizeStepCategories(
  tokensByCat: ReadonlyMap<ContextInsightCategoryId, number>,
  fallback: ContextInsightCategoryId,
): {
  readonly primaryCat: ContextInsightCategoryId;
  readonly cats: ReadonlyArray<ContextInsightCategoryId>;
} {
  if (tokensByCat.size === 0) {
    return { primaryCat: fallback, cats: [fallback] };
  }
  let primaryCat = fallback;
  let best = -1;
  for (const [cat, tokens] of tokensByCat) {
    if (tokens > best) {
      best = tokens;
      primaryCat = cat;
    }
  }
  return { primaryCat, cats: [...tokensByCat.keys()] };
}

/**
 * Provider-agnostic measured context attribution using per-request prompt deltas and measured
 * output token counts. Resets the window at the latest compaction marker and calibrates trailing
 * entries added after the latest request using recent interval ratios.
 */
export function attributeMeasuredContext(input: MeasuredContextInput): MeasuredContextAttribution {
  const { entries, requests } = input;
  let compactionIdx = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]!.isCompaction === true) {
      compactionIdx = i;
      break;
    }
  }

  const hasCompactionBoundary = compactionIdx >= 0;
  const activeCompactionEntry = hasCompactionBoundary ? entries[compactionIdx]! : null;
  const activeRequestStartIndex =
    activeCompactionEntry !== null
      ? Math.max(0, Math.min(requests.length, Math.round(activeCompactionEntry.intervalIndex)))
      : 0;

  const activeEntries = hasCompactionBoundary ? entries.slice(compactionIdx) : entries;
  const activeRequests = requests.slice(activeRequestStartIndex);
  const requestCount = activeRequests.length;

  const entriesByInterval = new Map<number, Array<MeasuredContextEntry>>();
  for (const entry of activeEntries) {
    const relInterval = Math.max(
      0,
      Math.min(requestCount, Math.round(entry.intervalIndex) - activeRequestStartIndex),
    );
    const list = entriesByInterval.get(relInterval);
    if (list === undefined) entriesByInterval.set(relInterval, [entry]);
    else list.push(entry);
  }

  const attributedItems: Array<MeasuredContextAttributedItem> = [];
  const pushAttributedBatch = (
    items: ReadonlyArray<{
      readonly id: string;
      readonly cat: ContextInsightCategoryId;
      readonly title: string;
    }>,
    tokensList: ReadonlyArray<number>,
    estList: ReadonlyArray<number>,
    source: MeasuredContextAttributedItem["source"],
    isEstimated: boolean,
    onCategory?: (cat: ContextInsightCategoryId, tokens: number) => void,
  ): void => {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const tokens = tokensList[i]!;
      attributedItems.push({
        id: item.id,
        cat: item.cat,
        title: item.title,
        tokens,
        estTokens: estList[i]!,
        source,
        isEstimated,
      });
      onCategory?.(item.cat, tokens);
    }
  };

  if (requestCount === 0) {
    const pending = entriesByInterval.get(0) ?? [];
    const ests = pending.map(resolveEntryEst);
    pushAttributedBatch(pending, ests, ests, "trailing", true);
    return {
      hasMeasuredRequests: false,
      hasCompactionBoundary,
      measuredTokens: 0,
      baselineTokens: 0,
      items: attributedItems,
      steps: [],
    };
  }

  const retention = input.hiddenOutputRetention ?? "full";
  let latestCompletedTurnEnd = -1;
  if (retention === "tool_loop") {
    for (let r = requestCount - 2; r >= 0; r -= 1) {
      if (activeRequests[r]!.endsTurn === true) {
        latestCompletedTurnEnd = r;
        break;
      }
    }
  }

  const steps: Array<MeasuredContextStepSummary> = [];
  const calibrationSamples: Array<{ readonly remainder: number; readonly estSum: number }> = [];
  let baselineTokens = 0;
  let prevPromptTokens = 0;
  let prevRetainedOutputTokens = 0;
  let prevOutputByCat = new Map<ContextInsightCategoryId, number>();
  let currentTurnKeptHiddenSum = 0;
  let prevModel: string | undefined;

  for (let r = 0; r < requestCount; r += 1) {
    const request = activeRequests[r]!;
    const promptTokens = clampNonNegativeInt(request.promptTokens);
    const outputTokens = clampNonNegativeInt(request.outputTokens);
    const intervalEntries = entriesByInterval.get(r) ?? [];
    const intervalEsts = intervalEntries.map(resolveEntryEst);
    const intervalEstSum = intervalEsts.reduce((sum, value) => sum + value, 0);

    const stepTokensByCat = new Map<ContextInsightCategoryId, number>();
    const addStepCat = (cat: ContextInsightCategoryId, tokens: number) => {
      if (tokens <= 0) return;
      stepTokensByCat.set(cat, (stepTokensByCat.get(cat) ?? 0) + tokens);
    };

    if (r === 0) {
      if (intervalEstSum <= promptTokens) {
        baselineTokens = promptTokens - intervalEstSum;
        if (baselineTokens > 0) {
          attributedItems.push({
            id: "measured:baseline",
            cat: "baseline",
            title: "System & tools",
            tokens: baselineTokens,
            estTokens: baselineTokens,
            source: "baseline",
            isEstimated: false,
          });
          addStepCat("baseline", baselineTokens);
        }
        pushAttributedBatch(
          intervalEntries,
          intervalEsts,
          intervalEsts,
          "entry",
          false,
          addStepCat,
        );
      } else {
        baselineTokens = 0;
        const allocated = distributeIntegerTokens(promptTokens, intervalEsts);
        pushAttributedBatch(intervalEntries, allocated, intervalEsts, "entry", false, addStepCat);
      }
    } else {
      for (const [cat, tokens] of prevOutputByCat) {
        addStepCat(cat, tokens);
      }
      const delta = promptTokens - prevPromptTokens;
      const remainder = delta - prevRetainedOutputTokens;
      let allocated: ReadonlyArray<number>;
      if (remainder > 0 && intervalEntries.length > 0) {
        allocated = distributeIntegerTokens(remainder, intervalEsts);
        if (intervalEstSum > 0) {
          calibrationSamples.push({ remainder, estSum: intervalEstSum });
        }
      } else {
        allocated = intervalEntries.map(() => 0);
      }
      pushAttributedBatch(intervalEntries, allocated, intervalEsts, "entry", false, addStepCat);
    }

    const currentOutputByCat = new Map<ContextInsightCategoryId, number>();
    const addOutputCat = (cat: ContextInsightCategoryId, tokens: number) => {
      if (tokens <= 0) return;
      currentOutputByCat.set(cat, (currentOutputByCat.get(cat) ?? 0) + tokens);
    };
    const visibleEsts = request.visibleOutputs.map(resolveEntryEst);
    const visibleEstSum = visibleEsts.reduce((sum, value) => sum + value, 0);
    const keepHiddenInWindow =
      retention === "full" || (retention === "tool_loop" && r > latestCompletedTurnEnd);
    let requestHiddenTokens = 0;
    let requestVisibleTokens = 0;
    let outputAllocations: ReadonlyArray<number>;
    let standaloneHiddenTokens = 0;

    if (outputTokens === 0) {
      outputAllocations = request.visibleOutputs.map(() => 0);
    } else if (visibleEstSum <= outputTokens) {
      requestVisibleTokens = visibleEstSum;
      requestHiddenTokens = outputTokens - visibleEstSum;
      const retainedHidden = keepHiddenInWindow ? requestHiddenTokens : 0;
      const reasoningIdx = request.visibleOutputs.findIndex((item) => item.cat === "reasoning");
      const assistantIdx =
        reasoningIdx === -1 ? request.visibleOutputs.findIndex((item) => item.cat === "chat") : -1;
      const mergeIdx = reasoningIdx !== -1 ? reasoningIdx : assistantIdx;
      outputAllocations = visibleEsts.map((est, index) =>
        index === mergeIdx ? est + retainedHidden : est,
      );
      if (retainedHidden > 0 && mergeIdx === -1) {
        standaloneHiddenTokens = retainedHidden;
      }
    } else {
      requestVisibleTokens = outputTokens;
      outputAllocations = distributeIntegerTokens(outputTokens, visibleEsts);
    }

    pushAttributedBatch(
      request.visibleOutputs,
      outputAllocations,
      visibleEsts,
      "output",
      false,
      addOutputCat,
    );
    if (standaloneHiddenTokens > 0) {
      attributedItems.push({
        id: `${request.id}:hidden_thinking`,
        cat: "reasoning",
        title: "Thinking",
        tokens: standaloneHiddenTokens,
        estTokens: 0,
        source: "hidden_thinking",
        isEstimated: false,
      });
      addOutputCat("reasoning", standaloneHiddenTokens);
    }

    const newInputTokens = clampNonNegativeInt(request.newInputTokens);
    const cacheReadTokens = clampNonNegativeInt(request.cacheReadTokens);
    const cacheWriteTokens = clampNonNegativeInt(request.cacheWriteTokens);
    const hasExplicitCache =
      request.newInputTokens !== undefined ||
      request.cacheReadTokens !== undefined ||
      request.cacheWriteTokens !== undefined;
    const cacheInputTokens = hasExplicitCache
      ? newInputTokens + cacheReadTokens + cacheWriteTokens
      : 0;
    const cachePct =
      hasExplicitCache && cacheInputTokens > 0
        ? roundPctTwoDecimals(
            (Math.min(cacheReadTokens, cacheInputTokens) / cacheInputTokens) * 100,
          )
        : null;
    const deltaTokens = r === 0 ? promptTokens : Math.max(0, promptTokens - prevPromptTokens);
    const { primaryCat, cats } = summarizeStepCategories(
      stepTokensByCat,
      r === 0 ? "baseline" : "chat",
    );
    const modelSwitched =
      r > 0 &&
      request.model !== undefined &&
      prevModel !== undefined &&
      request.model !== prevModel;
    if (request.model !== undefined) prevModel = request.model;

    steps.push({
      index: r + 1,
      promptTokens,
      outputTokens,
      deltaTokens,
      newInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cacheInputTokens,
      cachePct,
      primaryCat,
      cats,
      tokensByCat: stepTokensByCat,
      endsTurn: request.endsTurn === true,
      afterCompaction: hasCompactionBoundary && r === 0,
      modelSwitched,
      ...(request.model === undefined ? {} : { model: request.model }),
      ...(request.timestamp === undefined ? {} : { timestamp: request.timestamp }),
    });

    prevPromptTokens = promptTokens;
    if (retention === "full") {
      prevRetainedOutputTokens = outputTokens;
    } else if (request.endsTurn === true) {
      prevRetainedOutputTokens = requestVisibleTokens - currentTurnKeptHiddenSum;
      currentTurnKeptHiddenSum = 0;
    } else {
      prevRetainedOutputTokens = outputTokens;
      currentTurnKeptHiddenSum += requestHiddenTokens;
    }
    prevOutputByCat = currentOutputByCat;
  }

  // Calibrate trailing entries added after the latest request using recent positive interval ratios.
  const recentSamples = calibrationSamples.slice(-CALIBRATION_WINDOW_SIZE);
  const recentRemainderSum = recentSamples.reduce((sum, sample) => sum + sample.remainder, 0);
  const recentEstSum = recentSamples.reduce((sum, sample) => sum + sample.estSum, 0);
  const trailingCalibrationRatio =
    recentEstSum > 0
      ? Math.max(
          CALIBRATION_MIN_RATIO,
          Math.min(CALIBRATION_MAX_RATIO, recentRemainderSum / recentEstSum),
        )
      : 1;

  const trailingEntries = entriesByInterval.get(requestCount) ?? [];
  const trailingEsts = trailingEntries.map(resolveEntryEst);
  const trailingAllocated = trailingEsts.map((est) =>
    est > 0 ? Math.max(1, Math.round(est * trailingCalibrationRatio)) : 0,
  );
  pushAttributedBatch(trailingEntries, trailingAllocated, trailingEsts, "trailing", true);
  const trailingTokens = trailingAllocated.reduce((sum, tokens) => sum + tokens, 0);

  const lastOutputTokens = clampNonNegativeInt(activeRequests[requestCount - 1]!.outputTokens);
  // Include calibrated trailing tokens so in-flight tool outputs do not trip reconcile `mismatch`.
  const measuredTokens = prevPromptTokens + lastOutputTokens + trailingTokens;

  return {
    hasMeasuredRequests: true,
    hasCompactionBoundary,
    measuredTokens,
    baselineTokens,
    items: attributedItems,
    steps,
  };
}
