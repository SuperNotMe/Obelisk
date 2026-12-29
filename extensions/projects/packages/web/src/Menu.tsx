import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { Icon } from "./icons.tsx";

export type MenuItem =
  | {
      readonly label: string;
      readonly run: () => void;
      readonly lead?: ReactNode;
      /** Set on every item of a single-choice list. */
      readonly checked?: boolean;
    }
  | { readonly heading: string }
  | { readonly separator: true };

const EDGE_PX = 8;
const GAP_PX = 4;

/**
 * Measures in script because Firefox has no CSS anchor positioning. Returns whether the menu went
 * above its anchor, which `keepAbove` holds on to while the menu fits there.
 */
export function place(
  menu: HTMLElement,
  anchor: HTMLElement,
  align: "start" | "end",
  keepAbove = false,
): boolean {
  const box = anchor.getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = menu;
  const { clientWidth, clientHeight } = document.documentElement;
  const left = align === "end" ? box.right - width : box.left;
  const above = box.top - height - GAP_PX;
  const below = box.bottom + GAP_PX;
  const goesAbove = above >= EDGE_PX && (keepAbove || below + height > clientHeight - EDGE_PX);
  const within = (value: number, limit: number) =>
    `${Math.max(EDGE_PX, Math.min(value, limit - EDGE_PX))}px`;
  menu.style.left = within(left, clientWidth - width);
  menu.style.top = within(goesAbove ? above : below, clientHeight - height);
  return goesAbove;
}

function moveFocus(event: KeyboardEvent<HTMLElement>): void {
  if (event.key === "Tab") {
    event.preventDefault();
    event.currentTarget.hidePopover();
    return;
  }
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>(".mi")];
  const index = items.indexOf(document.activeElement as HTMLElement);
  const next = {
    ArrowDown: (index + 1) % items.length,
    ArrowUp: (index - 1 + items.length) % items.length,
    Home: 0,
    End: items.length - 1,
  }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  items[next]?.focus();
}

export function MenuButton({
  items,
  className,
  label,
  labelledBy,
  align = "start",
  matchWidth = false,
  disabled = false,
  children,
}: {
  readonly items: readonly MenuItem[];
  readonly className: string;
  readonly label?: string;
  readonly labelledBy?: string;
  readonly align?: "start" | "end";
  readonly matchWidth?: boolean;
  readonly disabled?: boolean;
  readonly children: ReactNode;
}) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  const toggle = () => {
    if (!menu.current || !button.current) return;
    if (menu.current.matches(":popover-open")) {
      menu.current.hidePopover();
      return;
    }
    // The items must exist before the menu can be measured and focused.
    flushSync(() => setOpen(true));
    menu.current.style.minWidth = matchWidth ? `${button.current.offsetWidth}px` : "";
    menu.current.showPopover();
    place(menu.current, button.current, align);
    const first =
      menu.current.querySelector<HTMLElement>('[aria-checked="true"]') ??
      menu.current.querySelector<HTMLElement>(".mi");
    first?.focus({ preventScroll: true });
  };

  return (
    <>
      <button
        ref={button}
        id={`${id}-button`}
        type="button"
        className={className}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        aria-labelledby={labelledBy && `${labelledBy} ${id}-button`}
        // Pressing the invoker of an open popover must not dismiss it before the click does.
        popoverTarget={id}
        onClick={(event) => {
          event.preventDefault();
          toggle();
        }}
      >
        {children}
      </button>
      <div
        ref={menu}
        id={id}
        className="menu"
        popover="auto"
        role="menu"
        onKeyDown={moveFocus}
        onToggle={(event) => {
          if (event.newState === "closed") setOpen(false);
        }}
      >
        {open &&
          (() => {
            const seen = new Map<string, number>();
            const nextKey = (base: string) => {
              const count = (seen.get(base) ?? 0) + 1;
              seen.set(base, count);
              return `${base}#${count}`;
            };
            return items.map((item) => {
              if ("separator" in item) {
                return <div key={nextKey("sep")} className="ms" role="separator" />;
              }
              if ("heading" in item) {
                return (
                  <div key={nextKey(`h:${item.heading}`)} className="ml" role="presentation">
                    {item.heading}
                  </div>
                );
              }
              return (
                <button
                  key={nextKey(`i:${item.label}`)}
                  type="button"
                  className="mi"
                  tabIndex={-1}
                  role={item.checked === undefined ? "menuitem" : "menuitemradio"}
                  aria-checked={item.checked}
                  onClick={() => {
                    menu.current?.hidePopover();
                    item.run();
                  }}
                >
                  {item.lead}
                  <span className="cut">{item.label}</span>
                  {item.checked !== undefined && <Icon name="check" className="tick" />}
                </button>
              );
            });
          })()}
      </div>
    </>
  );
}
