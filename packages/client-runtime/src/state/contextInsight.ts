import type {
  ContextInsightRawIndexItem,
  ContextInsightRawSlot,
  ContextInsightWindow,
} from "@t3tools/contracts/contextInsight";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/**
 * Context insight is heavy per-thread data, so it is read on demand: only while the Context
 * panel is visible, and a part only while the raw dialog shows it.
 */
export function createContextInsightEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    threadContextInsightQueryAtomFamily: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-context-insight",
      tag: ORCHESTRATION_V2_WS_METHODS.getThreadContextInsight,
      staleTimeMs: 0,
      idleTtlMs: 60_000,
    }),
    threadContextPartQueryAtomFamily: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-context-part",
      tag: ORCHESTRATION_V2_WS_METHODS.getThreadContextPart,
      staleTimeMs: 30_000,
      idleTtlMs: 60_000,
    }),
  };
}

export interface TreemapItem {
  readonly value: number;
}

export interface TreemapRect<T extends TreemapItem> {
  readonly item: T;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

function worstAspect(
  row: ReadonlyArray<TreemapItem>,
  rowSum: number,
  side: number,
  remSum: number,
  remArea: number,
): number {
  if (rowSum <= 0 || side <= 0 || remSum <= 0 || remArea <= 0) return Infinity;
  const thickness = ((rowSum / remSum) * remArea) / side;
  if (thickness <= 0) return Infinity;
  let worst = 0;
  for (const item of row) {
    const length = ((item.value / remSum) * remArea) / thickness;
    const ratio = length > thickness ? length / thickness : thickness / Math.max(0.0001, length);
    if (ratio > worst) worst = ratio;
  }
  return worst;
}

/** Squarified treemap (Bruls, Huizing, van Wijk): rows of items, largest first, kept near square. */
export function squarifiedTreemapLayout<T extends TreemapItem>(
  items: ReadonlyArray<T>,
  x0: number,
  y0: number,
  w0: number,
  h0: number,
): Array<TreemapRect<T>> {
  const out: Array<TreemapRect<T>> = [];
  const list = items.filter((item) => item.value > 0).sort((a, b) => b.value - a.value);
  const total = list.reduce((sum, item) => sum + item.value, 0);
  if (list.length === 0 || total <= 0 || w0 <= 0 || h0 <= 0) return out;

  let x = x0;
  let y = y0;
  let w = w0;
  let h = h0;
  let remSum = total;
  let index = 0;
  while (index < list.length) {
    const horizontal = w >= h;
    const side = horizontal ? h : w;
    const remArea = w * h;
    const row: T[] = [list[index]!];
    let rowSum = list[index]!.value;
    index += 1;
    while (index < list.length) {
      const candidate = list[index]!;
      const current = worstAspect(row, rowSum, side, remSum, remArea);
      row.push(candidate);
      if (worstAspect(row, rowSum + candidate.value, side, remSum, remArea) <= current) {
        rowSum += candidate.value;
        index += 1;
      } else {
        row.pop();
        break;
      }
    }
    const fraction = Math.max(0, Math.min(1, rowSum / Math.max(1e-9, remSum)));
    if (horizontal) {
      const stripW = w * fraction;
      let cy = y;
      for (const item of row) {
        const ih = h * (item.value / Math.max(1e-9, rowSum));
        out.push({ item, x, y: cy, w: stripW, h: ih });
        cy += ih;
      }
      x += stripW;
      w = Math.max(0, w - stripW);
    } else {
      const stripH = h * fraction;
      let cx = x;
      for (const item of row) {
        const iw = w * (item.value / Math.max(1e-9, rowSum));
        out.push({ item, x: cx, y, w: iw, h: stripH });
        cx += iw;
      }
      y += stripH;
      h = Math.max(0, h - stripH);
    }
    remSum -= rowSum;
  }
  return out;
}

/** Compact token count: `950`, `4.8k`, `12k`, `1.25M`, `12M`. */
export function fmtTok(n: number): string {
  const abs = Math.abs(n || 0);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1_000_000) {
    const v = abs / 1_000_000;
    if (v >= 10 || Math.abs(v - Math.round(v)) < 0.004) return `${sign}${Math.round(v)}M`;
    if (v < 2 && Math.abs(v * 10 - Math.round(v * 10)) >= 0.08) return `${sign}${v.toFixed(2)}M`;
    return `${sign}${v.toFixed(1)}M`;
  }
  if (abs >= 10_000) return `${sign}${Math.round(abs / 1000)}k`;
  if (abs >= 1000) return `${sign}${(abs / 1000).toFixed(1)}k`;
  return `${sign}${Math.round(abs)}`;
}

/** A share of the window: `0%`, `<0.1%`, `0.6%`, `12%`. */
export function fmtPct(ratio: number): string {
  const p = (ratio || 0) * 100;
  if (p <= 0) return "0%";
  if (p < 0.1) return "<0.1%";
  return p < 1 ? `${p.toFixed(1)}%` : `${Math.round(p)}%`;
}

export function fmtBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes || 0)} B`;
}

/** The provider's auto-compact point, else 85% of the window with at least 16k kept free. */
export function resolveCompactionTrigger(
  window: Pick<ContextInsightWindow, "compactionTrigger" | "maxTokens">,
): number | null {
  return (
    window.compactionTrigger ??
    (window.maxTokens !== null && window.maxTokens > 0
      ? window.maxTokens - Math.max(16_000, Math.round(window.maxTokens * 0.15))
      : null)
  );
}

export interface WireTapeSegment {
  readonly slot: ContextInsightRawSlot;
  readonly weight: number;
  readonly startIdx: number;
  readonly endIdx: number;
  /** The heaviest part in the segment; a click selects it. */
  readonly rep: ContextInsightRawIndexItem;
  readonly hasSelected: boolean;
}

/**
 * Wire-order tape for the raw dialog. Neighbouring small parts in one slot merge into a single
 * segment so long sessions stay readable; the selected part always keeps its own segment.
 */
export function buildWireTapeSegments(
  items: ReadonlyArray<ContextInsightRawIndexItem>,
  selectedPartId: string | null,
): WireTapeSegment[] {
  const total = Math.max(
    1,
    items.reduce((sum, item) => sum + Math.max(1, item.estTokens), 0),
  );
  const minShare = items.length > 180 ? 0.011 : items.length > 80 ? 0.006 : 0.003;
  const segments: Array<{
    slot: ContextInsightRawSlot;
    weight: number;
    maxWeight: number;
    startIdx: number;
    endIdx: number;
    rep: ContextInsightRawIndexItem;
    hasSelected: boolean;
  }> = [];
  for (const item of items) {
    const weight = Math.max(1, item.estTokens);
    const isSelected = item.partId === selectedPartId;
    const previous = segments.at(-1);
    if (
      !isSelected &&
      previous !== undefined &&
      !previous.hasSelected &&
      previous.slot === item.slot &&
      weight / total < minShare &&
      previous.weight / total < minShare * 2.4
    ) {
      previous.weight += weight;
      previous.endIdx = item.idx;
      if (weight > previous.maxWeight) {
        previous.maxWeight = weight;
        previous.rep = item;
      }
    } else {
      segments.push({
        slot: item.slot,
        weight,
        maxWeight: weight,
        startIdx: item.idx,
        endIdx: item.idx,
        rep: item,
        hasSelected: isSelected,
      });
    }
  }
  return segments.map(({ maxWeight: _maxWeight, ...segment }) => segment);
}
