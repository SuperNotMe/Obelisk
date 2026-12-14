import { useEffect, useRef, useState } from "react";

const HOVER_LEAVE_MS = 115;

type HoverState<Id> =
  | { readonly kind: "idle" }
  | { readonly kind: "active"; readonly id: Id }
  | { readonly kind: "leaving"; readonly id: Id };

/**
 * Hover and click-to-pin focus shared by every view of one panel. A leave waits briefly before it
 * clears, so moving across a gap between tiles or rows does not flash the whole panel.
 */
export function useContextFocus<Id extends string>(leaveMs = HOVER_LEAVE_MS) {
  const [hover, setHover] = useState<HoverState<Id>>({ kind: "idle" });
  const [selected, setSelected] = useState<Id | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelTimer = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears a pending leave timer when the panel unmounts
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const enter = (id: Id) => {
    cancelTimer();
    setHover((current) =>
      current.kind === "active" && current.id === id ? current : { kind: "active", id },
    );
  };
  const leave = (id: Id) => {
    if (hover.kind !== "active" || hover.id !== id) return;
    setHover({ kind: "leaving", id });
    cancelTimer();
    timer.current = setTimeout(() => {
      timer.current = null;
      setHover((current) =>
        current.kind === "leaving" && current.id === id ? { kind: "idle" } : current,
      );
    }, leaveMs);
  };
  const toggleSelect = (id: Id) => {
    if (hover.kind === "leaving") {
      cancelTimer();
      setHover(hover.id === id ? { kind: "active", id } : { kind: "idle" });
    }
    setSelected((current) => (current === id ? null : id));
  };
  const clear = () => {
    cancelTimer();
    setHover({ kind: "idle" });
    setSelected(null);
  };

  const hovered = hover.kind === "idle" ? null : hover.id;
  return {
    hovered,
    selected,
    /** Hover wins over the pinned selection while the pointer is on something. */
    focus: hovered ?? selected,
    enter,
    leave,
    toggleSelect,
    clear,
  };
}

export type ContextFocusController<Id extends string> = ReturnType<typeof useContextFocus<Id>>;
