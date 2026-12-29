import { useSyncExternalStore } from "react";

import { clampColumn, COLUMN, fitColumns, type Columns } from "./columns.ts";

const STORAGE_KEY = "t3-projects:layout";
const phoneQuery = window.matchMedia("(max-width: 639px)");
const listeners = new Set<() => void>();

function read(): Columns {
  let saved: Partial<Columns> = {};
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<Columns>;
  } catch {}
  return {
    left: clampColumn("left", Number(saved.left) || COLUMN.left.base),
    right: clampColumn("right", Number(saved.right) || COLUMN.right.base),
    side: saved.side !== false,
  };
}

let chosen = read();
let fitted = fitColumns(window.innerWidth, chosen);

/** Keeps the object while nothing changes, so a window resize does not render the app. */
function getFitted(): Columns {
  const next = fitColumns(window.innerWidth, chosen);
  if (next.left !== fitted.left || next.right !== fitted.right || next.side !== fitted.side) {
    fitted = next;
  }
  return fitted;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("resize", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("resize", listener);
  };
}

export const layout = {
  /** What the user chose, before it is fitted to the window. */
  chosen: () => chosen,
  fitted: getFitted,
  /** Pass `settled: false` while a drag is still going, to store only where it ends. */
  set(patch: Partial<Columns>, settled = true): void {
    chosen = { ...chosen, ...patch };
    if (settled) localStorage.setItem(STORAGE_KEY, JSON.stringify(chosen));
    for (const listener of listeners) listener();
  },
};

export const useColumns = () => useSyncExternalStore(subscribe, getFitted);

/** Phones show the conversation or the panel, never both. */
export const isPhone = () => phoneQuery.matches;

export const useIsPhone = () =>
  useSyncExternalStore((listener) => {
    phoneQuery.addEventListener("change", listener);
    return () => phoneQuery.removeEventListener("change", listener);
  }, isPhone);
