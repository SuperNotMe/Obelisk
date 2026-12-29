import { restoreDraft, setDraft, useDraft } from "./drafts.ts";
import { useI18n } from "./i18n/index.ts";
import { SendIcon } from "./icons.tsx";
import { useProjects } from "./store.ts";

export function Composer({
  id,
  draftKey,
  label,
  meta,
  onSend,
}: {
  readonly id: string;
  readonly draftKey: string;
  readonly label: string;
  readonly meta: string;
  readonly onSend: (text: string) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const text = useDraft(draftKey);
  const disabled = useProjects().link !== "online";

  const submit = async () => {
    const content = text.trim();
    if (!content || disabled) return;
    setDraft(draftKey, "");
    if (!(await onSend(content))) restoreDraft(draftKey, content);
  };

  return (
    <form
      className="surface"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <textarea
        id={id}
        className="type"
        rows={1}
        value={text}
        placeholder={`${label}…`}
        aria-label={label}
        onChange={(event) => setDraft(draftKey, event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey) return;
          event.preventDefault();
          // Safari ends composition before this keydown and only leaves keyCode 229.
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.currentTarget.form?.requestSubmit();
        }}
      />
      <div className="under">
        <span className="meta cut grow">{meta}</span>
        <button
          type="submit"
          className="send"
          aria-label={t("composer.send")}
          disabled={disabled || !text.trim()}
        >
          <SendIcon />
        </button>
      </div>
    </form>
  );
}
