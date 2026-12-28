import type { ContextInsightCategoryId } from "@t3tools/contracts/contextInsight";

export interface Rgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

export type ContextPaletteCategoryId = ContextInsightCategoryId | "free" | "reserve";

export interface ContextCategoryStyle {
  readonly dot: string;
  readonly icon: string;
  readonly fill: string;
  readonly fillDimHover: string;
  readonly fillDimSel: string;
  readonly edge: string;
}

export interface ContextPalette {
  readonly dark: boolean;
  readonly cats: Readonly<Record<ContextPaletteCategoryId, ContextCategoryStyle>>;
  readonly borderDimHover: string;
  readonly borderDimSel: string;
  readonly trackDimHover: string;
  readonly trackDimSel: string;
  readonly trackDimOther: string;
  readonly textStrong: string;
  readonly textFaint: string;
  readonly layer1: string;
  readonly dotMatrix: string;
  /** Opacity of the top sheen at the tile's top edge. */
  readonly sheenTop: number;
  readonly dotMatrixOpacity: number;
}

const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 255 };
const NEAR_BLACK: Rgba = { r: 22, g: 22, b: 22, a: 255 };

const clampByte = (x: number) => (x < 0 ? 0 : x > 255 ? 255 : Math.round(x));

function over(fg: Rgba, bg: Rgba): Rgba {
  const a = fg.a / 255;
  const inv = 1 - a;
  return {
    r: clampByte(fg.r * a + bg.r * inv),
    g: clampByte(fg.g * a + bg.g * inv),
    b: clampByte(fg.b * a + bg.b * inv),
    a: 255,
  };
}

function mix(a: Rgba, b: Rgba, t: number): Rgba {
  const u = Math.max(0, Math.min(1, t));
  const inv = 1 - u;
  return {
    r: clampByte(a.r * inv + b.r * u),
    g: clampByte(a.g * inv + b.g * u),
    b: clampByte(a.b * inv + b.b * u),
    a: 255,
  };
}

function srgbLinear(byte: number): number {
  const u = Math.max(0, Math.min(1, byte / 255));
  return u <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4;
}

function relLuma(c: Rgba): number {
  return 0.2126 * srgbLinear(c.r) + 0.7152 * srgbLinear(c.g) + 0.0722 * srgbLinear(c.b);
}

export function contrastRatio(a: Rgba, b: Rgba): number {
  const la = relLuma(a);
  const lb = relLuma(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Moves `fg` toward `target` until it reaches `minRatio` against `bg`, keeping its hue tint. */
export function ensureContrast(fg: Rgba, bg: Rgba, target: Rgba, minRatio: number): Rgba {
  if (contrastRatio(fg, bg) >= minRatio) return fg;
  let lo = 0;
  let hi = 1;
  let best = target;
  for (let i = 0; i < 10; i += 1) {
    const mid = (lo + hi) * 0.5;
    const candidate = mix(fg, target, mid);
    if (contrastRatio(candidate, bg) >= minRatio) {
      best = candidate;
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return best;
}

const cssRgb = (c: Rgba) => `rgb(${c.r} ${c.g} ${c.b})`;

function linearToSrgbByte(v: number): number {
  const c = Math.max(0, Math.min(1, v));
  return clampByte((c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055) * 255);
}

function oklabToRgba(l: number, a: number, b: number, alpha: number): Rgba {
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return {
    r: linearToSrgbByte(4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_),
    g: linearToSrgbByte(-1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_),
    b: linearToSrgbByte(-0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_),
    a: clampByte(alpha * 255),
  };
}

function hslToRgba(h: number, s: number, l: number, alpha: number): Rgba {
  const hue = (((h % 360) + 360) % 360) / 360;
  const channel = (offset: number) => {
    const k = (offset + hue * 12) % 12;
    return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return {
    r: clampByte(channel(0) * 255),
    g: clampByte(channel(8) * 255),
    b: clampByte(channel(4) * 255),
    a: clampByte(alpha * 255),
  };
}

/** One CSS number: `none` is 0, `%` scales by `percentScale`. */
function cssNumber(token: string | undefined, percentScale: number): number {
  if (token === undefined || token === "none") return 0;
  if (token.endsWith("%")) return (Number.parseFloat(token) / 100) * percentScale;
  if (token.endsWith("deg")) return Number.parseFloat(token);
  if (token.endsWith("turn")) return Number.parseFloat(token) * 360;
  if (token.endsWith("rad")) return (Number.parseFloat(token) * 180) / Math.PI;
  return Number.parseFloat(token);
}

/**
 * Parses the color forms `getComputedStyle` returns: `#hex`, `rgb()`/`rgba()`, `hsl()`/`hsla()`,
 * `oklch()`, `oklab()` and `color(srgb …)`. Null for anything else.
 */
export function parseCssColor(input: string): Rgba | null {
  const value = input.trim().toLowerCase();
  if (value === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (value.startsWith("#")) {
    const hex = value.slice(1);
    const full =
      hex.length === 3 || hex.length === 4 ? [...hex].map((digit) => digit + digit).join("") : hex;
    if (full.length !== 6 && full.length !== 8) return null;
    const byte = (i: number) => Number.parseInt(full.slice(i, i + 2), 16);
    return { r: byte(0), g: byte(2), b: byte(4), a: full.length === 8 ? byte(6) : 255 };
  }
  const match = /^([a-z-]+)\((.*)\)$/.exec(value);
  if (!match) return null;
  const [, fn, body = ""] = match;
  const [channelsPart = "", alphaPart] = body.includes("/")
    ? body.split("/")
    : body.split(",").length === 4
      ? [body.split(",").slice(0, 3).join(" "), body.split(",")[3]]
      : [body, undefined];
  const channels = channelsPart.replaceAll(",", " ").trim().split(/\s+/);
  const alpha = alphaPart === undefined ? 1 : cssNumber(alphaPart.trim(), 1);
  if (Number.isNaN(alpha)) return null;
  let color: Rgba | null = null;
  switch (fn) {
    case "rgb":
    case "rgba":
      color = {
        r: clampByte(cssNumber(channels[0], 255)),
        g: clampByte(cssNumber(channels[1], 255)),
        b: clampByte(cssNumber(channels[2], 255)),
        a: clampByte(alpha * 255),
      };
      break;
    case "hsl":
    case "hsla":
      color = hslToRgba(
        cssNumber(channels[0], 1),
        cssNumber(channels[1], 1),
        cssNumber(channels[2], 1),
        alpha,
      );
      break;
    case "oklch": {
      const hue = (cssNumber(channels[2], 1) * Math.PI) / 180;
      const chroma = cssNumber(channels[1], 0.4);
      color = oklabToRgba(
        cssNumber(channels[0], 1),
        chroma * Math.cos(hue),
        chroma * Math.sin(hue),
        alpha,
      );
      break;
    }
    case "oklab":
      color = oklabToRgba(
        cssNumber(channels[0], 1),
        cssNumber(channels[1], 0.4),
        cssNumber(channels[2], 0.4),
        alpha,
      );
      break;
    case "color":
      if (channels[0] !== "srgb") return null;
      color = {
        r: clampByte(cssNumber(channels[1], 1) * 255),
        g: clampByte(cssNumber(channels[2], 1) * 255),
        b: clampByte(cssNumber(channels[3], 1) * 255),
        a: clampByte(alpha * 255),
      };
      break;
    default:
      return null;
  }
  return Object.values(color).some(Number.isNaN) ? null : color;
}

// Tailwind's palette, as fallbacks for themes that do not emit these variables.
const PIGMENTS = {
  blue: "var(--color-blue-500, oklch(62.3% 0.214 259.815))",
  cyan: "var(--color-cyan-500, oklch(71.5% 0.143 215.221))",
  purple: "var(--color-purple-500, oklch(62.7% 0.265 303.9))",
  pink: "var(--color-pink-500, oklch(65.6% 0.241 354.308))",
  orange: "var(--color-orange-500, oklch(70.5% 0.213 47.604))",
  yellow: "var(--color-yellow-500, oklch(79.5% 0.184 86.047))",
} as const;

const TOKENS = {
  bg: "var(--ctx-bg)",
  layer1: "var(--ctx-surface-1)",
  layer2: "var(--ctx-surface-2)",
  layer3: "var(--ctx-surface-3)",
  borderWeak: "var(--ctx-border-weak)",
  borderBase: "var(--ctx-border-base)",
  textStrong: "var(--ctx-text-chrome)",
  textMuted: "var(--ctx-text-muted)",
  textFaint: "var(--ctx-text-faint)",
  warning: "var(--warning)",
  success: "var(--success)",
  info: "var(--info)",
  ...PIGMENTS,
} as const;

type TokenName = keyof typeof TOKENS;

function canvasColor(doc: Document, css: string): Rgba | null {
  const canvas = doc.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.fillStyle = "#808080";
  context.fillStyle = css;
  context.fillRect(0, 0, 1, 1);
  const [r = 128, g = 128, b = 128, a = 255] = context.getImageData(0, 0, 1, 1).data;
  return { r, g, b, a };
}

/** Resolves each token in `doc`'s current theme through a probe inside the panel's variable scope. */
function readTokens(doc: Document): Record<TokenName, Rgba> {
  const view = doc.defaultView ?? window;
  const probe = doc.createElement("span");
  probe.setAttribute("data-context-insight", "");
  probe.setAttribute("aria-hidden", "true");
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";
  doc.body.append(probe);
  const out = {} as Record<TokenName, Rgba>;
  for (const name of Object.keys(TOKENS) as TokenName[]) {
    probe.style.color = TOKENS[name];
    const computed = view.getComputedStyle(probe).color;
    out[name] = parseCssColor(computed) ??
      canvasColor(doc, computed) ?? { r: 128, g: 128, b: 128, a: 255 };
  }
  probe.remove();
  return out;
}

function buildContextPalette(raw: Record<TokenName, Rgba>): ContextPalette {
  const bg = over(raw.bg, WHITE);
  const flat = (name: TokenName) => over(raw[name], bg);
  const layer1 = flat("layer1");
  const layer2 = flat("layer2");
  const layer3 = flat("layer3");
  const borderWeak = flat("borderWeak");
  const borderBase = flat("borderBase");
  const textStrong = flat("textStrong");
  const textMuted = flat("textMuted");
  const textFaint = flat("textFaint");
  const warning = flat("warning");
  const success = flat("success");
  const info = flat("info");
  const dark = relLuma(bg) < 0.4;

  const dotLift = dark ? textStrong : NEAR_BLACK;
  const tone = (seed: Rgba, lift: number, wash: number): [Rgba, Rgba, Rgba] => {
    const dot = mix(seed, dotLift, dark ? lift : lift * 0.25);
    const base = dark ? mix(layer1, layer2, 0.45) : layer1;
    return [dot, mix(base, dot, dark ? wash : wash * 0.7), mix(borderBase, dot, dark ? 0.2 : 0.18)];
  };
  const makeCat = (
    [dot, fill, edge]: [Rgba, Rgba, Rgba],
    minIconContrast: number,
  ): ContextCategoryStyle => {
    // Icons sit on the tile's top sheen, which lightens dark tiles by about 6%.
    const topBg = dotLift.r > 128 ? mix(fill, WHITE, 0.06) : fill;
    return {
      dot: cssRgb(dot),
      icon: cssRgb(ensureContrast(dot, topBg, dotLift, minIconContrast)),
      fill: cssRgb(fill),
      fillDimHover: cssRgb(mix(layer1, fill, 0.62)),
      fillDimSel: cssRgb(mix(layer1, fill, 0.42)),
      edge: cssRgb(edge),
    };
  };

  const freeFill = dark ? { r: 34, g: 34, b: 34, a: 255 } : mix(bg, layer2, 0.65);
  const cats: Record<ContextPaletteCategoryId, ContextCategoryStyle> = {
    shell: makeCat(tone(success, 0.1, 0.13), 6.4),
    agents: makeCat(tone(flat("purple"), 0.42, 0.14), 6.4),
    codemode: makeCat(tone(mix(textMuted, info, 0.35), 0.12, 0.11), 6.4),
    files: makeCat(tone(info, 0.12, 0.13), 6.4),
    skills: makeCat(tone(flat("pink"), 0.42, 0.15), 6.4),
    agents_global: makeCat(tone(flat("orange"), 0.38, 0.15), 6.4),
    agents_local: makeCat(tone(flat("yellow"), 0.34, 0.14), 6.4),
    mcp: makeCat(tone(flat("cyan"), 0.4, 0.14), 6.4),
    cm_catalog: makeCat(tone(flat("blue"), 0.4, 0.13), 6.4),
    media: makeCat(tone(flat("orange"), 0.28, 0.12), 6.4),
    compaction: makeCat(tone(mix(textMuted, flat("cyan"), 0.22), 0.2, 0.1), 6.0),
    notices: makeCat(tone(mix(textFaint, textMuted, 0.5), 0.15, 0.08), 5.8),
    chat: makeCat(
      [mix(textStrong, textMuted, 0.35), mix(layer2, textStrong, dark ? 0.08 : 0.06), borderBase],
      6.8,
    ),
    reasoning: makeCat(
      [
        mix(warning, dotLift, dark ? 0.25 : 0.1),
        mix(layer1, warning, dark ? 0.12 : 0.09),
        borderWeak,
      ],
      6.4,
    ),
    baseline: makeCat([textFaint, layer2, borderWeak], 5.8),
    unattributed: makeCat(
      [textFaint, dark ? mix(bg, layer1, 0.85) : mix(bg, layer1, 0.65), borderWeak],
      6.2,
    ),
    free: makeCat([textFaint, freeFill, borderWeak], 3.0),
    reserve: makeCat([warning, mix(freeFill, warning, dark ? 0.1 : 0.12), borderWeak], 3.0),
  };

  return {
    dark,
    cats,
    borderDimHover: cssRgb(mix(layer1, borderBase, 0.62)),
    borderDimSel: cssRgb(mix(layer1, borderBase, 0.42)),
    trackDimHover: cssRgb(mix(bg, layer3, 0.7)),
    trackDimSel: cssRgb(mix(bg, layer3, 0.54)),
    trackDimOther: cssRgb(mix(bg, layer3, 0.52)),
    textStrong: cssRgb(textStrong),
    textFaint: cssRgb(textFaint),
    layer1: cssRgb(layer1),
    dotMatrix: cssRgb(dark ? layer3 : borderBase),
    sheenTop: dark ? 0.065 : 0.24,
    dotMatrixOpacity: dark ? 0.72 : 0.58,
  };
}

const paletteCache = new WeakMap<Document, { key: string; palette: ContextPalette }>();

/** The palette for `doc`'s current theme; `themeKey` changes whenever the theme does. */
export function resolveContextPalette(doc: Document, themeKey: string): ContextPalette {
  const cached = paletteCache.get(doc);
  if (cached?.key === themeKey) return cached.palette;
  const palette = buildContextPalette(readTokens(doc));
  paletteCache.set(doc, { key: themeKey, palette });
  return palette;
}

export function contextCategoryStyle(
  palette: ContextPalette,
  id: ContextPaletteCategoryId,
): ContextCategoryStyle {
  return palette.cats[id] ?? palette.cats.unattributed;
}
