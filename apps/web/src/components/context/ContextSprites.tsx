import { useId } from "react";

import { cn } from "../../lib/utils";
import type { ContextPalette } from "./contextPalette";

/** 45° hatch for context nothing could be attributed to. Fills its positioned parent. */
export function ContextHatch(props: {
  readonly palette: ContextPalette;
  readonly className?: string;
  readonly opacity?: number;
}) {
  const id = useId();
  return (
    <svg
      aria-hidden
      className={cn("pointer-events-none absolute inset-0 size-full", props.className)}
      opacity={props.opacity}
    >
      <defs>
        <pattern id={id} width="6" height="6" patternUnits="userSpaceOnUse">
          <path
            d="M-1,1 l2,-2 M0,6 l6,-6 M5,7 l2,-2"
            stroke={props.palette.textFaint}
            strokeWidth="0.95"
            opacity="0.38"
          />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={`url(#${id})`} />
    </svg>
  );
}

/** Dot grid behind the timeline plots. */
export function ContextDotMatrix(props: {
  readonly palette: ContextPalette;
  readonly opacity: number;
}) {
  const id = useId();
  return (
    <svg
      aria-hidden
      className="pointer-events-none absolute inset-0 size-full"
      opacity={props.opacity}
    >
      <defs>
        <pattern id={id} width="6" height="6" patternUnits="userSpaceOnUse">
          <rect
            x="2"
            y="2"
            width="1.6"
            height="1.6"
            fill={props.palette.dotMatrix}
            opacity={props.palette.dotMatrixOpacity}
          />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={`url(#${id})`} />
    </svg>
  );
}

/** Soft top highlight on a treemap tile. */
export function ContextSheen(props: {
  readonly palette: ContextPalette;
  readonly inset: number;
  readonly radius: number;
  readonly opacity: number;
}) {
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute"
      style={{
        inset: props.inset,
        borderRadius: props.radius,
        opacity: props.opacity,
        backgroundImage: `linear-gradient(to bottom, rgb(255 255 255 / ${props.palette.sheenTop}) 0%, rgb(255 255 255 / 0) 55%)`,
      }}
    />
  );
}
