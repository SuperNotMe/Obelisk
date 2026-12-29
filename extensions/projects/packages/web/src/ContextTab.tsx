import type { ChannelStateSnapshot } from "@t3-projects/contracts";

import { useI18n } from "./i18n/index.ts";
import { Icon } from "./icons.tsx";
import { Outputs } from "./Outputs.tsx";
import { store } from "./store.ts";
import { uniqueOutputs } from "./view.ts";

export function ContextTab({ state }: { readonly state: ChannelStateSnapshot }) {
  const { t } = useI18n();
  const { channel } = state;
  const entries = uniqueOutputs([
    ...state.channelMessages,
    ...state.threads.flatMap((thread) => state.threadMessagesByThreadId[thread.id] ?? []),
  ]);
  const files = entries.filter((entry) => entry.output.kind === "file");
  const rest = entries.filter((entry) => entry.output.kind !== "file");
  const summary = channel.instructions.trim().split("\n")[0];

  return (
    <div className="scroll">
      <div className="ctx">
        <button
          type="button"
          className="brief"
          onClick={() =>
            store.openDialog({ type: "settings", channelId: channel.id, focus: "instructions" })
          }
        >
          <span className="paper">
            <b>
              {t("context.instructions")}
              <Icon name="chevron-right" className="s" />
            </b>
            <span className="line cut">{summary || t("context.instructionsHint")}</span>
          </span>
        </button>
        {entries.length > 0 ? (
          <>
            <h3 className="ghead">
              {t("context.deliverables")}
              <span className="n">{entries.length}</span>
            </h3>
            <Outputs entries={files} state={state} />
            <Outputs entries={rest} state={state} />
          </>
        ) : (
          <div className="dash">
            <Icon name="files" />
            <span>{t("context.empty")}</span>
          </div>
        )}
      </div>
    </div>
  );
}
