import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
const storageKey = (key: string) => `t3-projects:draft:${key}`;
const getDraft = (key: string) => sessionStorage.getItem(storageKey(key)) ?? "";

export function setDraft(key: string, text: string): void {
  if (text) sessionStorage.setItem(storageKey(key), text);
  else sessionStorage.removeItem(storageKey(key));
  for (const listener of listeners) listener();
}

/** Returns unsent text to its composer, ahead of anything typed since. */
export function restoreDraft(key: string, text: string): void {
  const typed = getDraft(key);
  setDraft(key, typed ? `${text}\n${typed}` : text);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Drafts survive reopening the overlay. */
export const useDraft = (key: string) => useSyncExternalStore(subscribe, () => getDraft(key));
