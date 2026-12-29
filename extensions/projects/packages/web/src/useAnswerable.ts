import type { DecisionCard } from "@t3-projects/contracts";
import type { KeyboardEvent } from "react";

import { useProjects } from "./store.ts";

export function useAnswerable(decision: DecisionCard): {
  readonly busy: boolean;
  readonly disabled: boolean;
} {
  const { link, health, answering } = useProjects();
  // Runtime requests are answered in T3 at once; agent decisions queue until it is back.
  const reachable =
    link === "online" && (decision.kind === "agent_decision" || health?.t3Connected === true);
  const busy = answering[decision.id] === true;
  return { busy, disabled: busy || !reachable };
}

/** The option a number key picks, or null when the key belongs to a field or a shortcut. */
export function digitIndex(event: KeyboardEvent<HTMLElement>): number | null {
  if (!/^[1-9]$/.test(event.key) || event.repeat) return null;
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  if (event.nativeEvent.isComposing || event.keyCode === 229) return null;
  if (event.target instanceof HTMLElement && event.target.matches("input, textarea")) return null;
  return Number(event.key) - 1;
}
