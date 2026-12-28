import type { ContextInsightRawIndexItem } from "@t3tools/contracts/contextInsight";
import { describe, expect, it } from "vite-plus/test";

import {
  buildWireTapeSegments,
  fmtPct,
  fmtTok,
  resolveCompactionTrigger,
  squarifiedTreemapLayout,
} from "./contextInsight.ts";

const rawItem = (
  idx: number,
  slot: ContextInsightRawIndexItem["slot"],
  estTokens: number,
): ContextInsightRawIndexItem => ({
  idx,
  partId: `part-${idx}`,
  slot,
  wire: `${slot}[${idx}]`,
  role: slot,
  cat: "chat",
  title: `Part ${idx}`,
  chars: estTokens * 4,
  estTokens,
  offsetTokens: 0,
  hasSections: false,
});

describe("squarifiedTreemapLayout", () => {
  it("fills the whole area, largest item first, inside the bounds", () => {
    const items = [
      { value: 6 },
      { value: 6 },
      { value: 4 },
      { value: 3 },
      { value: 2 },
      { value: 2 },
      { value: 1 },
    ];
    const rects = squarifiedTreemapLayout(items, 0, 0, 600, 400);
    expect(rects).toHaveLength(items.length);
    expect(rects[0]?.item.value).toBe(6);
    const area = rects.reduce((sum, rect) => sum + rect.w * rect.h, 0);
    expect(area).toBeCloseTo(600 * 400, 6);
    for (const rect of rects) {
      expect(rect.w * rect.h).toBeCloseTo((rect.item.value / 24) * 600 * 400, 6);
      expect(rect.x + rect.w).toBeLessThanOrEqual(600 + 1e-9);
      expect(rect.y + rect.h).toBeLessThanOrEqual(400 + 1e-9);
    }
  });

  it("gives a single item the whole area and drops zero values", () => {
    expect(squarifiedTreemapLayout([{ value: 5 }, { value: 0 }], 2, 3, 100, 50)).toEqual([
      { item: { value: 5 }, x: 2, y: 3, w: 100, h: 50 },
    ]);
    expect(squarifiedTreemapLayout([{ value: 0 }], 0, 0, 100, 50)).toEqual([]);
    expect(squarifiedTreemapLayout([{ value: 5 }], 0, 0, 0, 50)).toEqual([]);
  });
});

describe("token and share formatting", () => {
  it.each([
    [0, "0"],
    [999.4, "999"],
    [1000, "1.0k"],
    [4786, "4.8k"],
    [9999, "10.0k"],
    [12_400, "12k"],
    [1_000_000, "1M"],
    [1_250_000, "1.25M"],
    [2_500_000, "2.5M"],
    [12_400_000, "12M"],
    [-4786, "-4.8k"],
  ])("fmtTok(%d) is %s", (input, expected) => {
    expect(fmtTok(input)).toBe(expected);
  });

  it.each([
    [0, "0%"],
    [-1, "0%"],
    [0.0005, "<0.1%"],
    [0.006, "0.6%"],
    [0.124, "12%"],
    [0.995, "100%"],
  ])("fmtPct(%d) is %s", (input, expected) => {
    expect(fmtPct(input)).toBe(expected);
  });
});

describe("resolveCompactionTrigger", () => {
  it("prefers the provider's trigger, else keeps 15% or at least 16k free", () => {
    expect(resolveCompactionTrigger({ compactionTrigger: 150_000, maxTokens: 200_000 })).toBe(
      150_000,
    );
    expect(resolveCompactionTrigger({ compactionTrigger: null, maxTokens: 200_000 })).toBe(170_000);
    expect(resolveCompactionTrigger({ compactionTrigger: null, maxTokens: 64_000 })).toBe(48_000);
    expect(resolveCompactionTrigger({ compactionTrigger: null, maxTokens: null })).toBeNull();
  });
});

describe("buildWireTapeSegments", () => {
  it("merges neighbouring small parts of one slot, never across slots or the selection", () => {
    const items = [
      rawItem(0, "system", 10_000),
      rawItem(1, "system", 5),
      rawItem(2, "system", 8),
      rawItem(3, "tools", 4),
      rawItem(4, "messages", 6),
      rawItem(5, "messages", 3),
      rawItem(6, "messages", 2),
    ];
    const segments = buildWireTapeSegments(items, "part-5");
    expect(segments.map((segment) => [segment.startIdx, segment.endIdx])).toEqual([
      [0, 0],
      [1, 2],
      [3, 3],
      [4, 4],
      [5, 5],
      [6, 6],
    ]);
    expect(segments[1]?.rep.idx).toBe(2);
    expect(segments[1]?.weight).toBe(13);
    expect(segments.find((segment) => segment.hasSelected)?.startIdx).toBe(5);
  });

  it("keeps parts above the share threshold apart", () => {
    const segments = buildWireTapeSegments(
      [rawItem(0, "messages", 100), rawItem(1, "messages", 100)],
      null,
    );
    expect(segments).toHaveLength(2);
  });
});
