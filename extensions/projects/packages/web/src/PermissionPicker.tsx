/* oxlint-disable t3code/no-native-title-tooltip -- standalone web package without shadcn tooltip primitives */
import type { RuntimeMode } from "@t3-projects/contracts";
import { type KeyboardEvent, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { useI18n } from "./i18n/index.ts";
import { Icon } from "./icons.tsx";
import { place } from "./Menu.tsx";
import { RUNTIME_MODES } from "./runtimeModes.ts";
import { useTetheredPopup } from "./useTetheredPopup.ts";

function Modes({
  modes,
  value,
  onPick,
}: {
  readonly modes: readonly RuntimeMode[];
  readonly value: RuntimeMode;
  readonly onPick: (mode: RuntimeMode) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  // Hover or keyboard focus previews a mode before a pick.
  const [previewMode, setPreviewMode] = useState<RuntimeMode | null>(null);
  const shownMode = previewMode ?? value;
  const shown = RUNTIME_MODES[shownMode];
  const unpreview = () => setPreviewMode(null);
  return (
    <>
      <div className="perm-title">{t("permissions.title")}</div>
      <div className="perm-modes" role="radiogroup" aria-label={t("permissions.title")}>
        {modes.map((mode) => {
          const preview = () => setPreviewMode(mode);
          return (
            <button
              key={mode}
              type="button"
              role="menuitemradio"
              aria-checked={mode === value}
              aria-label={t(RUNTIME_MODES[mode].label)}
              aria-describedby={`${id}-${mode}`}
              tabIndex={-1}
              onClick={() => onPick(mode)}
              onPointerEnter={preview}
              onPointerLeave={unpreview}
              onFocus={preview}
              onBlur={unpreview}
            >
              <Icon name={RUNTIME_MODES[mode].icon} className="s" />
            </button>
          );
        })}
      </div>
      {/* Fixed descriptions for screen readers. The preview below is visual only. */}
      {modes.map((mode) => (
        <span key={mode} id={`${id}-${mode}`} className="sr">
          {t(RUNTIME_MODES[mode].description)}
        </span>
      ))}
      <div className="perm-shown" aria-hidden="true">
        <span className={shownMode === value ? "on" : undefined}>{t(shown.label)}</span>
        <small>{t(shown.description)}</small>
      </div>
    </>
  );
}

/** T3 Code's composer permissions control. */
export function PermissionPicker({
  modes,
  value,
  onChange,
  labelledBy,
  disabled = false,
}: {
  readonly modes: readonly RuntimeMode[];
  readonly value: RuntimeMode | null;
  readonly onChange: (mode: RuntimeMode) => void;
  readonly labelledBy?: string;
  readonly disabled?: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const close = () => {
    popup.current?.hidePopover();
    setOpen(false);
  };
  const { onBlur } = useTetheredPopup({ open, popup, button, close });
  const leave = () => {
    close();
    button.current?.focus();
  };

  const toggle = () => {
    if (open) {
      close();
      return;
    }
    // The modes must exist before the popup can be measured and focused.
    flushSync(() => setOpen(true));
    if (!popup.current || !button.current) return;
    popup.current.showPopover();
    place(popup.current, button.current, "start");
    const first =
      popup.current.querySelector<HTMLElement>('[aria-checked="true"]') ??
      popup.current.querySelector<HTMLElement>("button");
    first?.focus({ preventScroll: true });
  };

  const moveFocus = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Tab") {
      event.preventDefault();
      leave();
      return;
    }
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>("button")];
    const index = items.indexOf(document.activeElement as HTMLElement);
    const next = {
      ArrowLeft: index - 1,
      ArrowUp: index - 1,
      ArrowRight: index + 1,
      ArrowDown: index + 1,
      Home: 0,
      End: items.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    items[Math.max(0, Math.min(next, items.length - 1))]?.focus();
  };

  const mode = value && RUNTIME_MODES[value];
  const label = mode ? t(mode.label) : t("permissions.title");
  return (
    <>
      <button
        ref={button}
        id={`${id}-button`}
        type="button"
        className="field sel"
        disabled={disabled || !mode || modes.length === 0}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={labelledBy || !mode ? undefined : t("permissions.current", { mode: label })}
        aria-labelledby={labelledBy && `${labelledBy} ${id}-button`}
        title={
          mode
            ? t("permissions.tooltip", { mode: label, description: t(mode.description) })
            : undefined
        }
        onClick={toggle}
      >
        {mode && <Icon name={mode.icon} className="s" />}
        <span className="cut grow">{label}</span>
        <Icon name="chevron-down" className="s" />
      </button>
      <div
        ref={popup}
        className="perm"
        popover="manual"
        role="menu"
        aria-label={t("permissions.title")}
        tabIndex={-1}
        onKeyDown={moveFocus}
        onBlur={onBlur}
      >
        {open && value && (
          <Modes
            modes={modes}
            value={value}
            onPick={(next) => {
              leave();
              if (next !== value) onChange(next);
            }}
          />
        )}
      </div>
    </>
  );
}
