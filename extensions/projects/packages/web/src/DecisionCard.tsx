import type {
  DecisionCard as Decision,
  ManagedThread,
  RespondDecisionRequest,
} from "@t3-projects/contracts";
import { useLayoutEffect, useRef, useState } from "react";

import { useI18n } from "./i18n/index.ts";
import { Icon } from "./icons.tsx";
import { MenuButton } from "./Menu.tsx";
import { QuestionPanel } from "./QuestionPanel.tsx";
import { StatusDot } from "./StatusDot.tsx";
import { store, useProjects } from "./store.ts";
import { digitIndex, useAnswerable } from "./useAnswerable.ts";
import {
  answerLabel,
  isApproval,
  isQuestion,
  stageOf,
  systemText,
  type Verdict as VerdictValue,
  verdictOf,
} from "./view.ts";

const GUARD_MS = 400;

function ThreadLink({ thread }: { readonly thread: ManagedThread | null }) {
  return (
    thread && (
      <button type="button" className="link" onClick={() => store.openThread(thread.id)}>
        <StatusDot status={stageOf(thread)} />
        <span className="cut">{thread.title}</span>
      </button>
    )
  );
}

function Verdict({ text, ok }: VerdictValue) {
  return (
    <p className={ok ? "verdict" : "verdict no"}>
      <Icon name={ok ? "check" : "x"} className="s" />
      <span>{text}</span>
    </p>
  );
}

function ChoiceCard({
  decision,
  thread,
  onAnswer,
}: {
  readonly decision: Decision;
  /** Null in the thread's own view, where a link to it says nothing. */
  readonly thread: ManagedThread | null;
  readonly onAnswer: (input: RespondDecisionRequest) => void;
}) {
  const { t } = useI18n();
  const text = useProjects().decisionDrafts[decision.id] ?? "";
  const { busy, disabled } = useAnswerable(decision);
  const [mountedAt] = useState(() => performance.now());

  const answer = (input: RespondDecisionRequest) => {
    // A card can appear under a pointer that was aimed at something else.
    if (!disabled && performance.now() - mountedAt >= GUARD_MS) onAnswer(input);
  };
  const pick = (optionId: string) =>
    answer({ optionId, ...(text.trim() ? { text: text.trim() } : {}) });

  return (
    <form
      className="card ask choice"
      role="group"
      aria-label={decision.title}
      aria-busy={busy}
      tabIndex={-1}
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim()) answer({ text: text.trim() });
      }}
      onKeyDown={(event) => {
        const index = digitIndex(event);
        const option = index === null ? undefined : decision.options[index];
        if (!option) return;
        event.preventDefault();
        pick(option.id);
      }}
    >
      <h3>{decision.title}</h3>
      {decision.question !== decision.title && <p className="q">{decision.question}</p>}
      <div className="opts">
        {decision.options.map((option, index) => (
          <button
            key={option.id}
            type="button"
            className="opt"
            aria-keyshortcuts={index < 9 ? String(index + 1) : undefined}
            disabled={disabled}
            onClick={() => pick(option.id)}
          >
            <kbd className="kbd">{index + 1}</kbd>
            <span className="lab">
              {option.label}
              {option.recommended && (
                <span className="badge rec info">{t("common.recommended")}</span>
              )}
              {option.description && <small>{option.description}</small>}
            </span>
          </button>
        ))}
      </div>
      <div className="answer">
        {decision.allowFreeform ? (
          <input
            aria-label={t("decision.freeform")}
            placeholder={t("decision.freeform")}
            autoComplete="off"
            value={text}
            disabled={disabled}
            onChange={(event) => store.draftDecision(decision.id, event.target.value)}
            onKeyDown={(event) => {
              const composing = event.nativeEvent.isComposing || event.keyCode === 229;
              if (event.key === "Enter" && composing) event.preventDefault();
            }}
          />
        ) : (
          <span className="grow" />
        )}
        {thread && (
          <button type="button" className="btn soft" onClick={() => store.openThread(thread.id)}>
            {t("decision.openThread")}
          </button>
        )}
        {decision.kind === "agent_decision" && (
          <button
            type="button"
            className="btn soft"
            disabled={disabled}
            onClick={() => answer({ dismiss: true })}
          >
            {t("decision.skip")}
          </button>
        )}
      </div>
    </form>
  );
}

function DecidedCard({ decision }: { readonly decision: Decision }) {
  const [open, setOpen] = useState(false);
  const { text, ok } = verdictOf(decision);
  const picked = decision.options.findIndex((option) => option.id === decision.selectedOptionId);
  return (
    <div className="decided">
      <button type="button" className="line" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="cut">{decision.title}</span>
        {picked >= 0 && <kbd className="kbd">{picked + 1}</kbd>}
        <span className="cut pickd">{text}</span>
        {ok && <Icon name="check" className="s yes" />}
        <Icon name="chevron-right" className="s end" />
      </button>
      {open && (
        <div className="past">
          {decision.question !== decision.title && <p>{decision.question}</p>}
          <ul>
            {decision.options.map((option, index) => (
              <li key={option.id} className={index === picked ? "on" : undefined}>
                <kbd className="kbd">{index + 1}</kbd>
                {option.label}
                {index === picked && <Icon name="check" className="s" />}
              </li>
            ))}
          </ul>
          {decision.answerText && <p className="on">{decision.answerText}</p>}
        </div>
      )}
    </div>
  );
}

function QuestionHistory({
  decision,
  thread,
}: {
  readonly decision: Decision;
  readonly thread: ManagedThread | null;
}) {
  return (
    <div className="card shut">
      <ThreadLink thread={thread} />
      {decision.questions?.map((question) => {
        const answer = decision.status === "answered" && answerLabel(decision, question);
        return (
          <div key={question.id}>
            <h3>{question.question}</h3>
            {answer && <Verdict text={answer} ok />}
          </div>
        );
      })}
      {decision.status !== "answered" && <Verdict {...verdictOf(decision)} />}
    </div>
  );
}

function ApprovalCard({
  decision,
  thread,
}: {
  readonly decision: Decision;
  readonly thread: ManagedThread | null;
}) {
  const { t } = useI18n();
  const { disabled } = useAnswerable(decision);
  const open = decision.status === "open";
  const title = systemText(decision.title);
  const answer = (verdict: NonNullable<RespondDecisionRequest["decision"]>) =>
    void store.respond(decision, { decision: verdict });
  return (
    <div className={open ? "card ask approval" : "card shut"} role="group" aria-label={title}>
      <div className="head">
        {open && <Icon name="shield" className="shield" />}
        <h3>{title}</h3>
        <ThreadLink thread={thread} />
      </div>
      <code className="cmd">{systemText(decision.question)}</code>
      {open ? (
        <div className="acts">
          <button
            type="button"
            className="btn line"
            disabled={disabled}
            onClick={() => answer("decline")}
          >
            {t("decision.decline")}
          </button>
          <button
            type="button"
            className="btn main"
            disabled={disabled}
            onClick={() => answer("accept")}
          >
            {t("decision.approve")}
          </button>
          <MenuButton
            className="btn line icon"
            label={t("decision.moreOptions")}
            align="end"
            disabled={disabled}
            items={[
              { label: t("decision.approveSession"), run: () => answer("acceptForSession") },
              { label: t("decision.cancelRequest"), run: () => answer("cancel") },
            ]}
          >
            <Icon name="ellipsis" />
          </MenuButton>
        </div>
      ) : (
        <Verdict {...verdictOf(decision)} />
      )}
    </div>
  );
}

export function DecisionCard({
  decision,
  thread,
  arrived = false,
}: {
  readonly decision: Decision;
  readonly thread: ManagedThread | null;
  readonly arrived?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const hadFocus = useRef(false);
  const open = decision.status === "open";

  // The answered card replaces the one that held the focus.
  useLayoutEffect(() => {
    if (open || !hadFocus.current) return;
    hadFocus.current = false;
    ref.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [open]);

  const card = () => {
    if (isQuestion(decision)) {
      return open ? (
        <div className="card questions">
          <QuestionPanel decision={decision} thread={thread} />
        </div>
      ) : (
        <QuestionHistory decision={decision} thread={thread} />
      );
    }
    if (isApproval(decision)) return <ApprovalCard decision={decision} thread={thread} />;
    if (!open) return <DecidedCard decision={decision} />;
    return (
      <ChoiceCard
        decision={decision}
        thread={thread}
        onAnswer={(input) => {
          hadFocus.current = ref.current?.contains(document.activeElement) ?? false;
          void store.respond(decision, input);
        }}
      />
    );
  };
  return (
    <div ref={ref} className={arrived ? "new" : undefined}>
      {card()}
    </div>
  );
}
