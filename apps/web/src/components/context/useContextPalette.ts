import { useEffect, useState } from "react";

import { useRenderedAppearance, useTheme } from "../../hooks/useTheme";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { type ContextPalette, resolveContextPalette } from "./contextPalette";

/** The chart palette for the theme of the window this panel is drawn in. */
export function useContextPalette(): ContextPalette {
  const view = useOwnerWindow();
  const { theme, resolvedTheme, themeHalves } = useTheme();
  const renderedAppearance = useRenderedAppearance();
  const [docVersion, setDocVersion] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-reads CSS tokens after pop-out document theme attributes sync asynchronously
  useEffect(() => {
    const root = view.document.documentElement;
    const Observer = (view as Window & typeof globalThis).MutationObserver;
    const observer = new Observer(() => {
      setDocVersion((current) => current + 1);
    });
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
    return () => observer.disconnect();
  }, [view]);

  return resolveContextPalette(
    view.document,
    `${renderedAppearance}|${theme}|${resolvedTheme}|${JSON.stringify(themeHalves)}|${docVersion}`,
  );
}
