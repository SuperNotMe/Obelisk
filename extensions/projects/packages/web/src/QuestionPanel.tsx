import type { DecisionCard, DecisionQuestion, ManagedThread } from "@t3-projects/contracts";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";

import { useI18n } from "./i18n/index.ts";
import { Icon } from "./icons.tsx";
import { StatusDot } from "./StatusDot.tsx";
import { focusSoon, store, useProjects } from "./store.ts";
import { digitIndex, useAnswerable } from "./useAnswerable.ts";
import { buildAnswers, type QuestionDraft, toggleOption } from "./view.ts";

const ADVANCE_MS = 200;
const NO_DRAFTS: Readonly<Record<string, QuestionDraft>> = {};

function moveFocus(event: KeyboardEvent<HTMLElement>): void {
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
  if (!step) return;
  const options = [...event.currentTarget.children] as HTMLElement[];
  const index = options.indexOf(document.activeElement as HTMLElement);
  if (index < 0) return;
  event.preventDefault();
  options[(index + step + options.length) % options.length]?.focus();
}

function Options({
  question,
  selected,
  disabled,
  onPick,
}: {
  readonly question: DecisionQuestion;
  readonly selected: readonly string[];
  readonly disabled: boolean;
  readonly onPick: (optionId: string) => void;
}) {
  const { t } = useI18n();
  const multiple = question.multiSelect === true;
  return (
    <div
      className="opts"
      role={multiple ? "group" : "radiogroup"}
      aria-label={question.question}
      onKeyDown={moveFocus}
    >
      {question.options.map((option, index) => (
        <button
          key={option.id}
          type="button"
          className="opt"
          role={multiple ? "checkbox" : "radio"}
          aria-checked={selected.includes(option.id)}
          disabled={disabled}
          onClick={() => onPick(option.id)}
        >
          <span className={multiple ? "mark box" : "mark"}>
            {multiple && <Icon name="check" />}
          </span>
          <span className="lab">
            {option.label}
            {option.recommended && (
              <span className="badge rec info">{t("common.recommended")}</span>
            )}
            {option.description && <small>{option.description}</small>}
          </span>
          {index < 9 && <kbd className="kbd">{index + 1}</kbd>}
        </button>
      ))}
    </div>
  );
}

/** Steps through a provider's questions. Docked over the composer it starts as one line. */
export function QuestionPanel({
  decision,
  thread,
  docked = false,
}: {
  readonly decision: DecisionCard;
  readonly thread: ManagedThread | null;
  readonly docked?: boolean;
}) {
  const { t } = useI18n();
  const { questionDrafts } = useProjects();
  const { disabled } = useAnswerable(decision);
  const [folded, setFolded] = useState(docked);
  const [step, setStep] = useState(0);
  const advance = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(advance.current), []);

  const questions = decision.questions ?? [];
  const question = questions[step];
  if (!question) return null;
  const drafts = questionDrafts[decision.id] ?? NO_DRAFTS;
  const draft = drafts[question.id];
  const answers = buildAnswers(questions, drafts);
  const answerHint = t(question.options.length > 0 ? "question.ownAnswer" : "question.answer");
  const last = step === questions.length - 1;

  const goTo = (next: number) => {
    window.clearTimeout(advance.current);
    setStep(next);
  };
  const pick = (optionId: string) => {
    window.clearTimeout(advance.current);
    store.draftQuestion(decision.id, question.id, toggleOption(question, draft, optionId));
    if (question.multiSelect || last) return;
    // Long enough to see the choice land before the next question replaces it.
    advance.current = window.setTimeout(() => setStep(step + 1), ADVANCE_MS);
  };

  if (folded) {
    return (
      <button
        type="button"
        className="ask-line"
        aria-expanded={false}
        onClick={() => {
          setFolded(false);
          focusSoon(".banner .ask-body .opt, .banner .ask-body input");
        }}
      >
        <StatusDot status="needs_you" />
        <span className="cut grow">
          {thread ? `${thread.title} · ` : ""}
          {t("question.pending", { count: questions.length })}
        </span>
        <span className="chev">
          <Icon name="chevron-down" className="s flip" />
        </span>
      </button>
    );
  }

  return (
    <div
      className="ask"
      tabIndex={-1}
      onKeyDown={(event) => {
        const index = digitIndex(event);
        const option = index === null || disabled ? undefined : question.options[index];
        if (!option) return;
        event.preventDefault();
        pick(option.id);
      }}
    >
      <div className="ask-head">
        {thread && (
          <button type="button" className="link" onClick={() => store.openThread(thread.id)}>
            <StatusDot status="needs_you" />
            <span className="cut">{thread.title}</span>
          </button>
        )}
        <span className="cut grow title">{question.header ?? t("question.title")}</span>
        {questions.length > 1 && (
          <>
            <button
              type="button"
              className="btn ghost tiny icon"
              aria-label={t("question.previous")}
              disabled={step === 0}
              onClick={() => goTo(step - 1)}
            >
              <Icon name="chevron-left" className="s" />
            </button>
            <span className="n">
              {step + 1}/{questions.length}
            </span>
            <button
              type="button"
              className="btn ghost tiny icon"
              aria-label={t("question.next")}
              disabled={last}
              onClick={() => goTo(step + 1)}
            >
              <Icon name="chevron-right" className="s" />
            </button>
          </>
        )}
        {docked && (
          <button
            type="button"
            className="btn ghost tiny icon"
            aria-label={t("question.collapse")}
            aria-expanded
            onClick={() => {
              setFolded(true);
              focusSoon(".banner .ask-line");
            }}
          >
            <Icon name="chevron-down" className="s" />
          </button>
        )}
      </div>
      <div className={docked ? "ask-body opening" : "ask-body"}>
        <p>{question.question}</p>
        {question.options.length > 0 && (
          <Options
            question={question}
            selected={draft?.selected ?? []}
            disabled={disabled}
            onPick={pick}
          />
        )}
        <form
          className="answer"
          onSubmit={(event) => {
            event.preventDefault();
            if (answers && !disabled) void store.respond(decision, { answers });
            else if (!last && draft?.text.trim()) goTo(step + 1);
          }}
        >
          {(decision.allowFreeform || question.options.length === 0) && (
            <input
              className="field"
              aria-label={answerHint}
              placeholder={answerHint}
              autoComplete="off"
              value={draft?.text ?? ""}
              disabled={disabled}
              onChange={(event) => {
                window.clearTimeout(advance.current);
                store.draftQuestion(decision.id, question.id, {
                  selected: [],
                  text: event.target.value,
                });
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                  event.preventDefault();
                } else if (!last && draft?.text.trim()) {
                  event.preventDefault();
                  goTo(step + 1);
                }
              }}
            />
          )}
          <button type="submit" className="btn main" disabled={disabled || !answers}>
            {t("question.confirm")}
          </button>
        </form>
      </div>
    </div>
  );
}
