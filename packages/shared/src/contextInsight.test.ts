import { describe, expect, it } from "vite-plus/test";

import {
  attributeMeasuredContext,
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

describe("attributeMeasuredContext", () => {
  it("computes baseline, full output with hidden thinking, and proportional delta allocation", () => {
    const result = attributeMeasuredContext({
      entries: [
        { id: "u0", cat: "chat", title: "User prompt", estTokens: 400, intervalIndex: 0 },
        { id: "s0", cat: "notices", title: "Session hook", estTokens: 100, intervalIndex: 0 },
        { id: "t1", cat: "files", title: "read_file", estTokens: 600, intervalIndex: 1 },
        { id: "t2", cat: "shell", title: "run_command", estTokens: 200, intervalIndex: 1 },
      ],
      requests: [
        {
          id: "req-0",
          promptTokens: 2_000,
          outputTokens: 500,
          newInputTokens: 2_000,
          cacheReadTokens: 0,
          model: "model-a",
          visibleOutputs: [
            { id: "vis-0-call", cat: "files", title: "read_file args", estTokens: 120 },
          ],
        },
        {
          id: "req-1",
          promptTokens: 3_500,
          outputTokens: 300,
          newInputTokens: 1_500,
          cacheReadTokens: 2_000,
          model: "model-b",
          visibleOutputs: [
            { id: "vis-1-think", cat: "reasoning", title: "Thinking", estTokens: 40 },
            { id: "vis-1-text", cat: "chat", title: "Final answer", estTokens: 160 },
          ],
        },
      ],
    });

    const total = result.items.reduce((sum, item) => sum + item.tokens, 0);
    expect(result.hasMeasuredRequests).toBe(true);
    expect(result.hasCompactionBoundary).toBe(false);
    expect(result.baselineTokens).toBe(1_500);
    expect(result.measuredTokens).toBe(3_800);
    expect(total).toBe(3_800);

    const byId = new Map(result.items.map((item) => [item.id, item]));
    expect(byId.get("measured:baseline")?.tokens).toBe(1_500);
    expect(byId.get("u0")?.tokens).toBe(400);
    expect(byId.get("s0")?.tokens).toBe(100);
    // req-0 output: 120 visible + 380 hidden thinking = 500.
    expect(byId.get("vis-0-call")?.tokens).toBe(120);
    expect(byId.get("req-0:hidden_thinking")?.tokens).toBe(380);
    expect(byId.get("req-0:hidden_thinking")?.cat).toBe("reasoning");
    // delta_1 = 3500 - 2000 = 1500; remainder = 1500 - 500 = 1000 split 3:1 -> 750 and 250.
    expect(byId.get("t1")?.tokens).toBe(750);
    expect(byId.get("t2")?.tokens).toBe(250);
    // req-1 output: visible thinking (40) + hidden (100) merged = 140; chat = 160.
    expect(byId.get("vis-1-think")?.tokens).toBe(140);
    expect(byId.get("vis-1-text")?.tokens).toBe(160);

    expect(result.steps).toHaveLength(2);
    expect(result.steps[0]?.deltaTokens).toBe(2_000);
    expect(result.steps[1]?.deltaTokens).toBe(1_500);
    expect(result.steps[1]?.modelSwitched).toBe(true);
    expect(result.steps[1]?.primaryCat).toBe("files");
    expect(result.steps[1]?.cachePct).toBeCloseTo((2_000 / 3_500) * 100, 2);
  });

  it("handles negative or zero delta remainders and visible output overestimates without negative tokens", () => {
    const result = attributeMeasuredContext({
      entries: [
        { id: "u0", cat: "chat", title: "Huge initial prompt", estTokens: 2_000, intervalIndex: 0 },
        { id: "t1", cat: "shell", title: "Output during shrink", estTokens: 500, intervalIndex: 1 },
      ],
      requests: [
        {
          id: "req-0",
          promptTokens: 1_000,
          outputTokens: 200,
          visibleOutputs: [
            { id: "o1", cat: "chat", title: "Reply A", estTokens: 300 },
            { id: "o2", cat: "files", title: "Edit B", estTokens: 100 },
          ],
        },
        {
          id: "req-1",
          promptTokens: 900,
          outputTokens: 0,
          visibleOutputs: [{ id: "o3", cat: "chat", title: "Empty out", estTokens: 50 }],
        },
      ],
    });

    expect(result.baselineTokens).toBe(0);
    for (const item of result.items) {
      expect(item.tokens).toBeGreaterThanOrEqual(0);
    }
    const byId = new Map(result.items.map((item) => [item.id, item]));
    expect(byId.get("u0")?.tokens).toBe(1_000);
    expect(byId.get("o1")?.tokens).toBe(150);
    expect(byId.get("o2")?.tokens).toBe(50);
    expect(byId.get("t1")?.tokens).toBe(0);
    expect(byId.get("o3")?.tokens).toBe(0);
    expect(result.steps[1]?.deltaTokens).toBe(0);
  });

  it("resets the active window at the latest compaction boundary and keeps compaction summary", () => {
    const result = attributeMeasuredContext({
      entries: [
        { id: "pre-u", cat: "chat", title: "Old user", estTokens: 500, intervalIndex: 0 },
        {
          id: "cp-1",
          cat: "compaction",
          title: "First compact",
          estTokens: 200,
          intervalIndex: 1,
          isCompaction: true,
        },
        { id: "mid-tool", cat: "shell", title: "Mid shell", estTokens: 300, intervalIndex: 2 },
        {
          id: "cp-2",
          cat: "compaction",
          title: "Latest compact",
          estTokens: 400,
          intervalIndex: 2,
          isCompaction: true,
        },
        { id: "post-tool", cat: "files", title: "Post read", estTokens: 500, intervalIndex: 3 },
      ],
      requests: [
        { id: "r0", promptTokens: 5_000, outputTokens: 200, visibleOutputs: [] },
        { id: "r1", promptTokens: 2_000, outputTokens: 100, visibleOutputs: [] },
        { id: "r2", promptTokens: 1_500, outputTokens: 100, visibleOutputs: [] },
        { id: "r3", promptTokens: 2_250, outputTokens: 50, visibleOutputs: [] },
      ],
    });

    const total = result.items.reduce((sum, item) => sum + item.tokens, 0);
    expect(result.hasCompactionBoundary).toBe(true);
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0]?.afterCompaction).toBe(true);
    expect(result.steps[0]?.promptTokens).toBe(1_500);
    expect(result.steps[1]?.afterCompaction).toBe(false);
    expect(result.baselineTokens).toBe(1_100);
    expect(result.measuredTokens).toBe(2_300);
    expect(total).toBe(2_300);

    const ids = result.items.map((item) => item.id);
    expect(ids).toContain("cp-2");
    expect(ids).toContain("post-tool");
    expect(ids).not.toContain("pre-u");
    expect(ids).not.toContain("cp-1");
    expect(ids).not.toContain("mid-tool");
  });

  it("includes calibrated trailing entries in measuredTokens so large in-flight outputs never trip mismatch", () => {
    const result = attributeMeasuredContext({
      entries: [
        { id: "u0", cat: "chat", title: "Start", estTokens: 200, intervalIndex: 0 },
        { id: "t1", cat: "files", title: "Read 1", estTokens: 1_000, intervalIndex: 1 },
        {
          id: "trailing",
          cat: "shell",
          title: "Large in-flight tool output",
          estTokens: 20_000,
          intervalIndex: 2,
        },
      ],
      requests: [
        { id: "r0", promptTokens: 28_600, outputTokens: 100, visibleOutputs: [] },
        // delta = 1400, prevOut = 100 -> remainder = 1300 for est 1000 => ratio 1.3
        { id: "r1", promptTokens: 30_000, outputTokens: 200, visibleOutputs: [] },
      ],
    });

    const trailing = result.items.find((item) => item.id === "trailing");
    expect(trailing?.source).toBe("trailing");
    expect(trailing?.isEstimated).toBe(true);
    expect(trailing?.tokens).toBe(26_000);
    expect(result.measuredTokens).toBe(30_000 + 200 + 26_000);

    const total = result.items.reduce((sum, item) => sum + item.tokens, 0);
    const reconcile = computeReconcile(result.measuredTokens, total);
    expect(reconcile.kind).toBe("under");
    expect(reconcile.scale).toBe(1);
    expect(reconcile.unattributedTokens).toBe(0);
  });

  it("leaves positive remainder without interval entries as unattributed residual", () => {
    const result = attributeMeasuredContext({
      entries: [{ id: "u0", cat: "chat", title: "Start", estTokens: 200, intervalIndex: 0 }],
      requests: [
        { id: "r0", promptTokens: 1_000, outputTokens: 100, visibleOutputs: [] },
        // delta = 300, prevOut = 100, no interval entries -> 200 token residual
        { id: "r1", promptTokens: 1_300, outputTokens: 50, visibleOutputs: [] },
      ],
    });

    const total = result.items.reduce((sum, item) => sum + item.tokens, 0);
    expect(result.measuredTokens).toBe(1_350);
    expect(total).toBe(1_150);
    expect(result.measuredTokens - total).toBe(200);
  });

  it("supports hiddenOutputRetention='tool_loop' keeping current turn thinking and dropping completed turns", () => {
    const result = attributeMeasuredContext({
      hiddenOutputRetention: "tool_loop",
      entries: [
        { id: "u0", cat: "chat", title: "Turn 1 user", estTokens: 200, intervalIndex: 0 },
        { id: "t1", cat: "files", title: "Turn 1 tool", estTokens: 500, intervalIndex: 1 },
        { id: "u2", cat: "chat", title: "Turn 2 user", estTokens: 100, intervalIndex: 2 },
      ],
      requests: [
        {
          id: "r0",
          promptTokens: 2_000,
          outputTokens: 1_200,
          visibleOutputs: [{ id: "o0", cat: "files", title: "read", estTokens: 200 }],
        },
        {
          id: "r1",
          promptTokens: 3_700,
          outputTokens: 900,
          endsTurn: true,
          visibleOutputs: [{ id: "o1", cat: "chat", title: "Turn 1 reply", estTokens: 300 }],
        },
        {
          id: "r2",
          promptTokens: 3_100,
          outputTokens: 400,
          visibleOutputs: [{ id: "o2", cat: "chat", title: "Turn 2 reply", estTokens: 150 }],
        },
      ],
    });

    const byId = new Map(result.items.map((item) => [item.id, item]));
    const total = result.items.reduce((sum, item) => sum + item.tokens, 0);
    expect(byId.get("r0:hidden_thinking")).toBeUndefined();
    expect(byId.get("o1")?.tokens).toBe(300);
    // Current turn's hidden thinking merges into its assistant output instead of spawning an extra part.
    expect(byId.get("r2:hidden_thinking")).toBeUndefined();
    expect(byId.get("o2")?.tokens).toBe(400);
    expect(byId.get("t1")?.tokens).toBe(500);
    expect(byId.get("u2")?.tokens).toBe(100);
    expect(result.measuredTokens).toBe(3_500);
    expect(total).toBe(3_500);
  });
});
