import { describe, expect, it } from "vite-plus/test";

import {
  computeReconcile,
  CONTEXT_CATEGORY_GROUP,
  estimateContextTokens,
  SESSION_CONTEXT_CATEGORIES,
  SETUP_CONTEXT_CATEGORIES,
} from "./contextInsight.ts";

describe("contextInsight shared helpers", () => {
  it("maps every session and setup category to its group", () => {
    for (const cat of SESSION_CONTEXT_CATEGORIES) {
      expect(CONTEXT_CATEGORY_GROUP[cat]).toBe("session");
    }
    for (const cat of SETUP_CONTEXT_CATEGORIES) {
      expect(CONTEXT_CATEGORY_GROUP[cat]).toBe("setup");
    }
    expect(CONTEXT_CATEGORY_GROUP.unattributed).toBe("unattributed");
  });

  it("estimates tokens separately for ASCII, CJK, and mixed text", () => {
    expect(estimateContextTokens("")).toBe(0);
    expect(estimateContextTokens("a")).toBe(1);
    expect(estimateContextTokens("a".repeat(380))).toBe(100);
    expect(estimateContextTokens("中".repeat(180))).toBe(100);
    expect(estimateContextTokens(`${"a".repeat(380)}${"中".repeat(180)}`)).toBe(200);
  });

  it("reconciles no_request, under, tolerance, drift, and mismatch boundaries", () => {
    expect(computeReconcile(0, 500)).toEqual({
      kind: "no_request",
      scale: 1,
      estTotal: 500,
      unattributedTokens: 0,
      overPct: 0,
    });

    expect(computeReconcile(1_000, 750)).toEqual({
      kind: "under",
      scale: 1,
      estTotal: 750,
      unattributedTokens: 250,
      overPct: 0,
    });

    expect(computeReconcile(1_000, 1_000)).toEqual({
      kind: "under",
      scale: 1,
      estTotal: 1_000,
      unattributedTokens: 0,
      overPct: 0,
    });

    const tolerance = computeReconcile(1_000, 1_050);
    expect(tolerance.kind).toBe("tolerance");
    expect(tolerance.overPct).toBe(5);
    expect(tolerance.unattributedTokens).toBe(0);
    expect(tolerance.scale).toBeCloseTo(1_000 / 1_050, 6);

    const drift = computeReconcile(1_000, 1_150);
    expect(drift.kind).toBe("drift");
    expect(drift.overPct).toBe(15);
    expect(drift.scale).toBeCloseTo(1_000 / 1_150, 6);

    const mismatch = computeReconcile(1_000, 1_151);
    expect(mismatch.kind).toBe("mismatch");
    expect(mismatch.overPct).toBe(15.1);
    expect(mismatch.scale).toBeCloseTo(1_000 / 1_151, 6);
  });
});
