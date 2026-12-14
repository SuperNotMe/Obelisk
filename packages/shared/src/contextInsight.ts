import type {
  ContextInsightCategoryId,
  ContextInsightGroup,
  ContextInsightReconcile,
} from "@t3tools/contracts";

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
