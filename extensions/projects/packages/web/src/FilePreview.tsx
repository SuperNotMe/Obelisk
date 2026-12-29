/* oxlint-disable t3code/no-native-title-tooltip -- standalone web package without shadcn tooltip primitives */
import type { ChannelStateSnapshot } from "@t3-projects/contracts";
import { useEffect, useState } from "react";

import { api, ApiError } from "./api.ts";
import { embedded, openThreadInT3 } from "./bridge.ts";
import { CopyButton } from "./CopyButton.tsx";
import { useI18n } from "./i18n/index.ts";
import { Icon } from "./icons.tsx";
import { Prose } from "./Message.tsx";
import { EditedMark, Extension } from "./Outputs.tsx";
import { store } from "./store.ts";
import {
  baseName,
  type Deliverable,
  editedAfterDelivery,
  isMarkdown,
  previewProblem,
  threadForOutput,
} from "./view.ts";

type Loaded =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly content: string; readonly updatedAt: string | null }
  | { readonly status: "failed"; readonly httpStatus: number | null };

/** Mount with a `key` per file. */
export function FilePreview({
  entry,
  state,
}: {
  readonly entry: Deliverable;
  readonly state: ChannelStateSnapshot;
}) {
  const { t } = useI18n();
  const { output, message, index } = entry;
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
  const thread = threadForOutput(state, entry);
  const name = baseName(output.ref);
  const folder = output.ref.slice(0, output.ref.length - name.length);

  useEffect(() => {
    if (loaded.status !== "loading") return;
    let live = true;
    api.outputContent(message.id, index).then(
      ({ content, updatedAt }) => {
        if (live) setLoaded({ status: "ready", content, updatedAt });
      },
      (error: unknown) => {
        const httpStatus = error instanceof ApiError ? error.status : null;
        if (live) setLoaded({ status: "failed", httpStatus });
      },
    );
    return () => {
      live = false;
    };
  }, [index, loaded.status, message.id]);

  return (
    <>
      <header className="bar">
        <button type="button" className="btn ghost lt-sm" data-close-file onClick={store.closeFile}>
          <Icon name="arrow-left" />
          {t("common.back")}
        </button>
        <span className="ge-sm">
          <Extension path={output.ref} />
        </span>
        <h2 className="cut fn" title={output.ref}>
          <span className="ge-sm">{folder}</span>
          {name}
        </h2>
        {loaded.status === "ready" && editedAfterDelivery(loaded.updatedAt, message.createdAt) && (
          <EditedMark />
        )}
        <span className="grow" />
        <CopyButton
          text={loaded.status === "ready" ? loaded.content : ""}
          className="btn ghost"
          label={t("file.copyContents")}
          disabled={loaded.status !== "ready"}
        >
          <span className="ge-sm">{t("file.copyContents")}</span>
        </CopyButton>
        {embedded && thread && (
          <button
            type="button"
            className="btn ghost"
            aria-label={t("common.openInT3")}
            onClick={() => openThreadInT3(thread.t3ThreadId, state.channel.targetT3ProjectId)}
          >
            <Icon name="arrow-up-right" />
            <span className="ge-sm">{t("common.openInT3")}</span>
          </button>
        )}
        <button
          type="button"
          className="btn ghost icon ge-sm"
          aria-label={t("file.closePreview")}
          data-close-file
          onClick={store.closeFile}
        >
          <Icon name="x" />
        </button>
      </header>
      <div className="scroll" tabIndex={-1} aria-busy={loaded.status === "loading"}>
        {loaded.status === "loading" && (
          <p className="none" role="status">
            {t("common.loading")}
          </p>
        )}
        {loaded.status === "failed" && (
          <div className="void" role="alert">
            <span className="tile" aria-hidden="true">
              <Icon name="file-text" />
            </span>
            <b>{previewProblem(loaded.httpStatus)}</b>
            <span>{output.ref}</span>
            <button
              type="button"
              className="btn line"
              onClick={() => setLoaded({ status: "loading" })}
            >
              {t("common.retry")}
            </button>
          </div>
        )}
        {loaded.status === "ready" &&
          (isMarkdown(output.ref) ? (
            <Prose text={loaded.content} />
          ) : (
            <div className="md">
              <pre className="raw">{loaded.content}</pre>
            </div>
          ))}
      </div>
    </>
  );
}
