import type { ChannelStateSnapshot, ManagedThread, ProjectMessage } from "@t3-projects/contracts";
import { memo } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { useI18n } from "./i18n/index.ts";
import { type MenuItem, MenuButton } from "./Menu.tsx";
import { Outputs } from "./Outputs.tsx";
import { StatusDot } from "./StatusDot.tsx";
import { store } from "./store.ts";
import {
  deliverablesOf,
  externalUrl,
  isQueued,
  linkedThreads,
  stageOf,
  statusLabel,
  systemText,
} from "./view.ts";

const PLUGINS = [remarkGfm];
const SHOWN_THREADS = 3;

const COMPONENTS: Components = {
  a: ({ href, children }) => {
    const url = externalUrl(href ?? "");
    return url ? (
      <a href={url} target="_blank" rel="noreferrer">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    );
  },
  // Agent text must not make the browser fetch remote images.
  img: ({ alt, src }) => <span>{alt || src}</span>,
  table: ({ children }) => (
    <div className="tw">
      <table>{children}</table>
    </div>
  ),
};

export const Prose = memo(function Prose({ text }: { readonly text: string }) {
  return (
    <div className="md">
      <Markdown remarkPlugins={PLUGINS} components={COMPONENTS}>
        {text}
      </Markdown>
    </div>
  );
});

const threadItems = (threads: readonly ManagedThread[]): readonly MenuItem[] =>
  threads.map((thread) => ({
    label: thread.title,
    lead: <StatusDot status={stageOf(thread)} />,
    run: () => store.openThread(thread.id),
  }));

function Reported({ threads }: { readonly threads: readonly ManagedThread[] }) {
  const { t } = useI18n();
  const [first] = threads;
  if (!first) return null;
  return (
    <div className="up">
      {threads.length === 1 ? (
        <button
          type="button"
          className="pill"
          aria-label={t("message.fromThread", { title: first.title })}
          onClick={() => store.openThread(first.id)}
        >
          <span className="cut">{first.title}</span>
        </button>
      ) : (
        <MenuButton className="pill" items={threadItems(threads)}>
          {t("message.threadCount", { count: threads.length })}
        </MenuButton>
      )}
    </div>
  );
}

function Dispatched({ threads }: { readonly threads: readonly ManagedThread[] }) {
  const { t } = useI18n();
  if (threads.length === 0) return null;
  const rest = threads.slice(SHOWN_THREADS);
  return (
    <ul className="down" aria-label={t("message.dispatched")}>
      {threads.slice(0, SHOWN_THREADS).map((thread) => (
        <li key={thread.id}>
          <button type="button" className="pill" onClick={() => store.openThread(thread.id)}>
            <StatusDot status={stageOf(thread)} />
            <span className="cut">{thread.title}</span>
            <span className="sr">, {statusLabel(stageOf(thread))}</span>
          </button>
        </li>
      ))}
      {rest.length > 0 && (
        <li>
          <MenuButton className="pill more" items={threadItems(rest)}>
            {t("message.more", { count: rest.length })}
          </MenuButton>
        </li>
      )}
    </ul>
  );
}

export function Message({
  message,
  state,
  arrived = false,
}: {
  readonly message: ProjectMessage;
  readonly state: ChannelStateSnapshot;
  /** Whether it came in while the conversation was open. */
  readonly arrived?: boolean;
}) {
  const { t } = useI18n();
  const motion = arrived ? " new" : "";
  if (message.author === "system") {
    return <p className={`notice${motion}`}>{systemText(message.content)}</p>;
  }
  if (message.author === "user") {
    return (
      <div className={`turn${motion}`}>
        <div className="said">{message.content}</div>
        {isQueued(message, state.channel) && <span className="tag">{t("message.queued")}</span>}
      </div>
    );
  }
  if (message.scope === "thread") {
    return (
      <div className={`msg${motion}`}>
        {message.author === "coordinator" && <span className="who">Coordinator</span>}
        <Prose text={message.content} />
      </div>
    );
  }
  return (
    <div className={`msg${motion}`}>
      <Reported threads={linkedThreads(state, message, "reported")} />
      <Prose text={message.content} />
      <Outputs entries={deliverablesOf(message)} state={state} />
      <Dispatched threads={linkedThreads(state, message, "dispatched")} />
    </div>
  );
}
