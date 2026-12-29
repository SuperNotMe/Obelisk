import { useCallback, useLayoutEffect, useRef } from "react";

const NEAR_END_PX = 80;

/** Follows new content while the reader is at the end, and leaves them alone otherwise. */
export function useStickToEnd(initiallyAtEnd: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const atEnd = useRef(initiallyAtEnd);

  const settle = useCallback(() => {
    const element = ref.current;
    if (element && atEnd.current) element.scrollTop = element.scrollHeight;
  }, []);

  // Any render can change the height, so this runs after each one.
  useLayoutEffect(settle);

  return {
    ref,
    /** Call after a size change that no render of this component caused. */
    settle,
    follow: () => {
      atEnd.current = true;
    },
    onScroll: () => {
      const element = ref.current;
      if (!element) return;
      atEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_END_PX;
    },
  };
}
