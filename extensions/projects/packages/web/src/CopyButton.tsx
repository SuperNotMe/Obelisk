import { type ReactNode, useEffect, useState } from "react";

import { t } from "./i18n/index.ts";
import { Icon } from "./icons.tsx";
import { store } from "./store.ts";

const DONE_MS = 1_500;

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // The host frame may not grant clipboard access. A selection copy needs no grant.
    const focused = document.activeElement;
    const field = document.createElement("textarea");
    field.value = text;
    document.body.append(field);
    field.select();
    const copied = document.execCommand("copy");
    field.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
    return copied;
  }
}

export function CopyButton({
  text,
  className,
  label,
  disabled,
  children,
}: {
  readonly text: string;
  readonly className: string;
  readonly label: string;
  readonly disabled?: boolean;
  readonly children: ReactNode;
}) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => setDone(false), DONE_MS);
    return () => window.clearTimeout(timer);
  }, [done]);
  return (
    <button
      type="button"
      className={className}
      aria-label={label}
      disabled={disabled}
      onClick={() => {
        void copyText(text).then((copied) => {
          if (copied) setDone(true);
          else store.toast(t("common.copyFailed"));
        });
      }}
    >
      <Icon name={done ? "check" : "copy"} />
      {children}
    </button>
  );
}
