// The panel follows a fixed pixel spec: 13px body text and 0.5px hairlines have no step on the
// shared scale, so they live here once instead of as arbitrary values at each call site.

/** Type scale shared by the Context panel and its raw dialog. */
export const CTX_LINE = "text-[13px] leading-4";
export const CTX_TITLE = "text-[15px] leading-5";
export const CTX_SUB = "text-xs leading-4";
export const CTX_MICRO = "text-2xs leading-3.5";

export const CTX_HAIRLINE = "border-[0.5px]";
export const CTX_HAIRLINE_TOP = "border-t-[0.5px]";
export const CTX_HAIRLINE_BOTTOM = "border-b-[0.5px]";

/** Hover and press washes for custom rows and chips; transitions settle, they never loop. */
export const CTX_PRESSABLE =
  "transition-colors duration-180 hover:bg-(--ctx-surface-hover) active:bg-(--ctx-surface-press) focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
