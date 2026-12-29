import { type ReactNode, useEffect, useRef } from "react";

import { useI18n } from "./i18n/index.ts";
import { Icon } from "./icons.tsx";
import { store } from "./store.ts";

export function Dialog({
  className,
  label,
  closeButton = true,
  children,
}: {
  readonly className: string;
  readonly label: string;
  readonly closeButton?: boolean;
  readonly children: ReactNode;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<Element | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || dialog.open) return;
    opener.current = document.activeElement;
    dialog.showModal();
    const field = dialog.querySelector<HTMLElement>("[data-autofocus]");
    field?.focus();
    if (field instanceof HTMLTextAreaElement) field.selectionStart = field.value.length;
  }, []);

  useEffect(
    () => () => {
      // Removing an open dialog drops the focus; the browser only returns it on `close()`.
      if (document.activeElement !== document.body) return;
      if (opener.current instanceof HTMLElement) opener.current.focus();
    },
    [],
  );

  return (
    <dialog
      ref={ref}
      className={className}
      aria-label={label}
      {...{ closedby: "any" }}
      onClose={store.closeDialog}
      onClick={(event) => {
        // Safari has no `closedby`, so detect clicks on the backdrop there.
        if ("closedBy" in HTMLDialogElement.prototype || event.target !== ref.current) return;
        const box = ref.current.getBoundingClientRect();
        const inside =
          event.clientX >= box.left &&
          event.clientX <= box.right &&
          event.clientY >= box.top &&
          event.clientY <= box.bottom;
        if (!inside) ref.current.close();
      }}
    >
      {children}
      {closeButton && (
        <button
          type="button"
          className="btn ghost icon x"
          aria-label={t("common.close")}
          onClick={() => ref.current?.close()}
        >
          <Icon name="x" />
        </button>
      )}
    </dialog>
  );
}
