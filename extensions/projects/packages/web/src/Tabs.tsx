import type { ReactNode } from "react";

export interface Tab<T extends string> {
  readonly id: T;
  readonly label: string;
  readonly extra?: ReactNode;
}

export function Tabs<T extends string>({
  tabs,
  selected,
  onSelect,
}: {
  readonly tabs: readonly Tab<T>[];
  readonly selected: T;
  readonly onSelect: (id: T) => void;
}) {
  return (
    <div
      className="seg"
      role="tablist"
      onKeyDown={(event) => {
        const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
        if (!step) return;
        event.preventDefault();
        const index = tabs.findIndex((tab) => tab.id === selected);
        const next = (index + step + tabs.length) % tabs.length;
        onSelect(tabs[next]!.id);
        (event.currentTarget.children[next] as HTMLElement).focus();
      }}
    >
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={tab.id === selected}
          tabIndex={tab.id === selected ? 0 : -1}
          onClick={() => onSelect(tab.id)}
        >
          {tab.label}
          {tab.extra}
        </button>
      ))}
    </div>
  );
}
