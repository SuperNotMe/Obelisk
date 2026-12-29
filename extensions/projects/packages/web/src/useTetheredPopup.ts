import { type FocusEvent, type RefObject, useEffect, useEffectEvent, useRef } from "react";

import { place } from "./Menu.tsx";

/**
 * Keeps an open manual popover next to its button, and closes it on Escape or an outside press
 * without closing a dialog around them.
 */
export function useTetheredPopup({
  open,
  popup,
  button,
  close,
}: {
  readonly open: boolean;
  readonly popup: RefObject<HTMLElement | null>;
  readonly button: RefObject<HTMLElement | null>;
  readonly close: () => void;
}) {
  const onClose = useEffectEvent(close);
  const above = useRef(false);

  useEffect(() => {
    if (!open) return;
    const page = new AbortController();
    const listen = { capture: true, signal: page.signal };
    const reposition = (keepAbove: boolean) => {
      if (!popup.current || !button.current) return;
      above.current = place(popup.current, button.current, "start", keepAbove);
    };
    document.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
        // Otherwise the same key would also close the dialog around the popup.
        event.preventDefault();
        event.stopPropagation();
        onClose();
        button.current?.focus();
      },
      listen,
    );
    document.addEventListener(
      "click",
      (event) => {
        const target = event.target as Node;
        if (popup.current?.contains(target) || button.current?.contains(target)) return;
        // Safari closes a dialog from this event instead of `cancel`.
        if (target instanceof HTMLDialogElement) event.stopPropagation();
        onClose();
      },
      listen,
    );
    window.addEventListener("resize", () => reposition(false), { signal: page.signal });
    // A popup above its button must move when its height changes. It keeps its side while it fits.
    const observer = new ResizeObserver(() => reposition(above.current));
    if (popup.current) observer.observe(popup.current);
    // A press on the backdrop closes the popup first and the dialog next time.
    const dialog = button.current?.closest("dialog");
    dialog?.setAttribute("closedby", "closerequest");
    return () => {
      page.abort();
      observer.disconnect();
      above.current = false;
      dialog?.setAttribute("closedby", "any");
    };
  }, [open, popup, button]);

  return {
    onBlur: (event: FocusEvent) => {
      const next = event.relatedTarget;
      // A press on the backdrop focuses the dialog; the click that follows closes the popup.
      if (!next || next instanceof HTMLDialogElement) return;
      if (popup.current?.contains(next) || button.current?.contains(next)) return;
      close();
    },
  };
}
