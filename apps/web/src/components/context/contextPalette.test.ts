import { describe, expect, it } from "vite-plus/test";

import { contrastRatio, ensureContrast, parseCssColor } from "./contextPalette";

describe("parseCssColor", () => {
  // Every form getComputedStyle returns for the app's theme tokens; an unparsed one turns the
  // whole chart palette grey.
  it.each([
    ["#fafafa", { r: 250, g: 250, b: 250, a: 255 }],
    ["#0008", { r: 0, g: 0, b: 0, a: 136 }],
    ["rgb(24, 24, 27)", { r: 24, g: 24, b: 27, a: 255 }],
    ["rgba(255, 255, 255, 0.08)", { r: 255, g: 255, b: 255, a: 20 }],
    ["rgb(255 255 255 / 8%)", { r: 255, g: 255, b: 255, a: 20 }],
    ["hsl(0 0% 100%)", { r: 255, g: 255, b: 255, a: 255 }],
    ["oklch(0.992 0 0)", { r: 252, g: 252, b: 252, a: 255 }],
    ["oklch(62.3% 0.214 259.815)", { r: 43, g: 127, b: 255, a: 255 }],
    ["color(srgb 0.5 0.25 1 / 0.5)", { r: 128, g: 64, b: 255, a: 128 }],
  ])("%s", (input, expected) => {
    const parsed = parseCssColor(input);
    expect(parsed).not.toBeNull();
    for (const channel of ["r", "g", "b", "a"] as const) {
      expect(Math.abs(parsed![channel] - expected[channel])).toBeLessThanOrEqual(1);
    }
  });

  it("returns null for forms it cannot convert", () => {
    expect(parseCssColor("color(display-p3 1 0 0)")).toBeNull();
    expect(parseCssColor("currentcolor")).toBeNull();
  });
});

describe("ensureContrast", () => {
  it("lifts a faint icon toward the target until it clears the ratio", () => {
    const fill = { r: 30, g: 30, b: 30, a: 255 };
    const lifted = ensureContrast(
      { r: 60, g: 60, b: 70, a: 255 },
      fill,
      { r: 240, g: 240, b: 240, a: 255 },
      6.4,
    );
    expect(contrastRatio(lifted, fill)).toBeGreaterThanOrEqual(6.4);
  });
});
