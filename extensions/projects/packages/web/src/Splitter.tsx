import type { PointerEvent } from "react";

import { COLUMN, type ColumnEdge, resizeColumn } from "./columns.ts";
import { useI18n } from "./i18n/index.ts";
import { layout, useColumns } from "./layout.ts";

const STEP_PX = 16;
const LABEL = { left: "layout.resizeLeft", right: "layout.resizeRight" } as const;

export function Splitter({ edge }: { readonly edge: ColumnEdge }) {
  const { t } = useI18n();
  const columns = useColumns();
  const sign = edge === "left" ? 1 : -1;
  const resizeTo = (width: number, settled = true) =>
    layout.set(resizeColumn(window.innerWidth, layout.chosen(), edge, width), settled);

  const drag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const bar = event.currentTarget;
    const app = bar.parentElement!;
    const from = event.clientX;
    const start = layout.fitted()[edge];
    let frame = 0;
    let target: number | null = null;
    const move = (next: globalThis.PointerEvent) => {
      target = start + sign * (next.clientX - from);
      // One layout per frame, however fast the pointer reports.
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        if (target !== null) resizeTo(target, false);
      });
    };
    const stop = () => {
      cancelAnimationFrame(frame);
      if (target !== null) resizeTo(target);
      bar.removeEventListener("pointermove", move);
      bar.classList.remove("on");
      app.classList.remove("dragging");
    };
    bar.focus({ preventScroll: true });
    bar.setPointerCapture(event.pointerId);
    bar.classList.add("on");
    app.classList.add("dragging");
    bar.addEventListener("pointermove", move);
    bar.addEventListener("lostpointercapture", stop, { once: true });
  };

  return (
    <div
      className={`split ${edge}`}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t(LABEL[edge])}
      aria-valuemin={COLUMN[edge].min}
      aria-valuemax={COLUMN[edge].max}
      aria-valuenow={columns[edge]}
      onPointerDown={drag}
      onDoubleClick={() => resizeTo(COLUMN[edge].base)}
      onKeyDown={(event) => {
        const step = { ArrowLeft: -STEP_PX, ArrowRight: STEP_PX }[event.key];
        if (!step) return;
        event.preventDefault();
        resizeTo(columns[edge] + sign * step);
      }}
    />
  );
}
