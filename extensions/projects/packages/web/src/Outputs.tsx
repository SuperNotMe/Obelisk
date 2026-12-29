/* oxlint-disable t3code/no-native-title-tooltip -- standalone web package without shadcn tooltip primitives */
import type { ChannelStateSnapshot } from "@t3-projects/contracts";
import { useEffect, useRef, useState } from "react";

import { api, ApiError } from "./api.ts";
import { embedded, openThreadInT3 } from "./bridge.ts";
import { useI18n } from "./i18n/index.ts";
import { Icon, type IconName } from "./icons.tsx";
import { createReadCache } from "./readCache.ts";
import { store, useProjects } from "./store.ts";
import {
  baseName,
  type Deliverable,
  editedAfterDelivery,
  excerptOf,
  externalUrl,
  fileExtension,
  isPermanentPreviewFailure,
  pullRequestLabel,
  threadForOutput,
} from "./view.ts";

const CHIP_ICON = {
  pr: "git-pull-request",
  diff: "diff",
  commit: "git-commit",
  link: "link",
  note: "sticky-note",
} as const satisfies Record<string, IconName>;

interface Glimpse {
  readonly excerpt: string;
  readonly updatedAt: string | null;
}

const MAX_READS = 4;

/** One read per card and page load. The preview itself always reads the file again. */
const readCached = createReadCache<Glimpse>(
  MAX_READS,
  (error) => error instanceof ApiError && isPermanentPreviewFailure(error.status),
);

const readGlimpse = (messageId: string, index: number) =>
  readCached(`${messageId}/${index}`, async () => {
    const { content, updatedAt } = await api.outputContent(messageId, index);
    return { excerpt: excerptOf(content), updatedAt };
  });

export const Extension = ({ path }: { readonly path: string }) => (
  <span className="ext">{fileExtension(path).slice(0, 5)}</span>
);

export function EditedMark() {
  const { t } = useI18n();
  return <span className="edited">{t("file.edited")}</span>;
}

function FileCard({ entry }: { readonly entry: Deliverable }) {
  const { output, message, index } = entry;
  const ref = useRef<HTMLButtonElement>(null);
  const [glimpse, setGlimpse] = useState<Glimpse | null>(null);

  useEffect(() => {
    let live = true;
    // A long conversation holds many files, so only cards that scroll into view read theirs.
    const observer = new IntersectionObserver((records) => {
      if (!records.some((record) => record.isIntersecting)) return;
      observer.disconnect();
      void readGlimpse(message.id, index).then((next) => {
        if (live) setGlimpse(next);
      });
    });
    observer.observe(ref.current!);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [message.id, index]);

  return (
    <button
      ref={ref}
      type="button"
      className="file"
      title={output.ref}
      data-file={`${message.id}/${index}`}
      onClick={(event) =>
        store.openFile({ entry, fromSide: event.currentTarget.closest(".side") !== null })
      }
    >
      <span className="ft">
        <Extension path={output.ref} />
        <span className="cut grow">{output.title || baseName(output.ref)}</span>
        {glimpse && editedAfterDelivery(glimpse.updatedAt, message.createdAt) && <EditedMark />}
      </span>
      <span className="ex">{glimpse?.excerpt || output.ref}</span>
    </button>
  );
}

function OutputChip({
  entry,
  state,
}: {
  readonly entry: Deliverable;
  readonly state: ChannelStateSnapshot;
}) {
  const { threadId } = useProjects();
  const { output } = entry;
  if (output.kind === "file") return null;
  const label = output.title || (output.kind === "pr" ? pullRequestLabel(output.ref) : output.ref);
  const content = (
    <>
      <Icon name={CHIP_ICON[output.kind]} className="s" />
      <span className="cut">{label}</span>
    </>
  );
  const url = externalUrl(output.ref);
  const thread = threadForOutput(state, entry);
  if (output.kind !== "note" && url) {
    return (
      <a className="chip" href={url} target="_blank" rel="noreferrer">
        {content}
      </a>
    );
  }
  if (output.kind !== "note" && thread && (embedded || thread.id !== threadId)) {
    return (
      <button
        type="button"
        className="chip"
        onClick={() => {
          if (embedded) openThreadInT3(thread.t3ThreadId, state.channel.targetT3ProjectId);
          else store.openThread(thread.id);
        }}
      >
        {content}
      </button>
    );
  }
  return (
    <span className="chip flat" title={output.ref}>
      {content}
    </span>
  );
}

export function Outputs({
  entries,
  state,
}: {
  readonly entries: readonly Deliverable[];
  readonly state: ChannelStateSnapshot;
}) {
  if (entries.length === 0) return null;
  return (
    <div className="outs">
      {entries.map((entry) => {
        const key = `${entry.message.id}/${entry.index}`;
        return entry.output.kind === "file" ? (
          <FileCard key={key} entry={entry} />
        ) : (
          <OutputChip key={key} entry={entry} state={state} />
        );
      })}
    </div>
  );
}
