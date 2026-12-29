/* oxlint-disable t3code/no-native-title-tooltip -- standalone web package without shadcn tooltip primitives */
import type {
  ModelSelectionRef,
  ProviderOptionDescriptor,
  ProviderOptionSelectionValue,
  T3MetaSnapshot,
  T3ModelOption,
} from "@t3-projects/contracts";
import { type KeyboardEvent, type RefObject, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { useI18n } from "./i18n/index.ts";
import { Icon, ProviderIcon } from "./icons.tsx";
import { place } from "./Menu.tsx";
import {
  choicesOf,
  controlFor,
  effortLabel,
  findModel,
  isFast,
  type ModelEntry,
  optionValue,
  searchModels,
  selectModel,
  splitOptions,
  usableProviders,
} from "./modelOptions.ts";
import { useTetheredPopup } from "./useTetheredPopup.ts";
import { modelLabel } from "./view.ts";

type Pick = (value: ProviderOptionSelectionValue) => void;

function focusNeighbor(event: KeyboardEvent<HTMLElement>, selector: string, step: number): void {
  event.preventDefault();
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>(selector)];
  const index = items.indexOf(document.activeElement as HTMLElement);
  items[Math.max(0, Math.min(index + step, items.length - 1))]?.focus();
}

function Choices({
  descriptor,
  value,
  onPick,
}: {
  readonly descriptor: ProviderOptionDescriptor;
  readonly value: ProviderOptionSelectionValue | undefined;
  readonly onPick: Pick;
}) {
  const { t } = useI18n();
  const choices = choicesOf(descriptor);
  const tabStop = Math.max(
    0,
    choices.findIndex((choice) => choice.value === value),
  );
  return (
    <div role="radiogroup" aria-label={descriptor.label}>
      {choices.map((choice, index) => (
        <button
          key={choice.label}
          type="button"
          role="radio"
          className="mp-row"
          aria-checked={choice.value === value}
          tabIndex={index === tabStop ? 0 : -1}
          onClick={() => onPick(choice.value)}
        >
          <span className="words">
            {choice.label}
            {choice.description && <small>{choice.description}</small>}
          </span>
          {choice.isDefault &&
            (choice.value === value ? (
              <span className="sr">{t("modelPicker.default")}</span>
            ) : (
              <small>{t("modelPicker.default")}</small>
            ))}
          {choice.value === value && <Icon name="check" className="tick" />}
        </button>
      ))}
    </div>
  );
}

function Segments({
  descriptor,
  value,
  onPick,
}: {
  readonly descriptor: ProviderOptionDescriptor;
  readonly value: ProviderOptionSelectionValue | undefined;
  readonly onPick: Pick;
}) {
  const choices = choicesOf(descriptor);
  const selected = Math.max(
    0,
    choices.findIndex((choice) => choice.value === value),
  );
  return (
    <div
      className="seg"
      role="radiogroup"
      aria-label={descriptor.label}
      onKeyDown={(event) => {
        const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
        if (!step) return;
        event.stopPropagation();
        focusNeighbor(event, "button", step);
      }}
    >
      {choices.map((choice, index) => (
        <button
          key={choice.label}
          type="button"
          role="radio"
          aria-checked={index === selected}
          title={choice.description}
          tabIndex={index === selected ? 0 : -1}
          onClick={() => onPick(choice.value)}
        >
          {choice.label}
        </button>
      ))}
    </div>
  );
}

function OtherOption({
  descriptor,
  value,
  onPick,
}: {
  readonly descriptor: ProviderOptionDescriptor;
  readonly value: ProviderOptionSelectionValue | undefined;
  readonly onPick: Pick;
}) {
  switch (controlFor(descriptor)) {
    case "segments":
      return <Segments descriptor={descriptor} value={value} onPick={onPick} />;
    case "switch":
      return (
        <button
          type="button"
          role="switch"
          className="mp-row"
          aria-checked={value === true}
          title={descriptor.description}
          onClick={() => onPick(value !== true)}
        >
          <span className="cut">{descriptor.label}</span>
          <span className="switch" />
        </button>
      );
    case "list":
      return (
        <>
          <div className="ml" aria-hidden="true">
            {descriptor.label}
          </div>
          <Choices descriptor={descriptor} value={value} onPick={onPick} />
        </>
      );
  }
}

function OptionsColumn({
  model,
  options,
  onPick,
  onLeave,
}: {
  readonly model: T3ModelOption | undefined;
  readonly options: ModelSelectionRef["options"];
  readonly onPick: (id: string, value: ProviderOptionSelectionValue) => void;
  readonly onLeave: () => void;
}) {
  const { t } = useI18n();
  const { reasoning, others } = splitOptions(model);
  return (
    <section
      className="mp-side"
      aria-label={t("modelPicker.options")}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          onLeave();
          return;
        }
        const step = { ArrowUp: -1, ArrowDown: 1 }[event.key];
        if (step) focusNeighbor(event, "button", step);
      }}
    >
      <div className="mp-title">
        <span className="cut">
          {reasoning?.label ?? t(others.length > 0 ? "modelPicker.options" : "modelPicker.effort")}
        </span>
        <span className="cut">{model?.shortName ?? model?.label}</span>
      </div>
      {reasoning && (
        <div className="mp-group">
          <Choices
            descriptor={reasoning}
            value={optionValue(reasoning, options)}
            onPick={(value) => onPick(reasoning.id, value)}
          />
        </div>
      )}
      {!reasoning && others.length === 0 && <p className="mp-empty">{t("modelPicker.noEffort")}</p>}
      {others.length > 0 && (
        <div className="mp-group">
          {others.map((descriptor) => (
            <OtherOption
              key={descriptor.id}
              descriptor={descriptor}
              value={optionValue(descriptor, options)}
              onPick={(value) => onPick(descriptor.id, value)}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function PickerPanel({
  meta,
  selection,
  popup,
  onSelect,
}: {
  readonly meta: T3MetaSnapshot | null;
  readonly selection: ModelSelectionRef;
  readonly popup: RefObject<HTMLDivElement | null>;
  readonly onSelect: (selection: ModelSelectionRef) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const search = useRef<HTMLInputElement>(null);
  const providers = usableProviders(meta);
  const current = findModel(meta, selection);
  const [shownId, setShownId] = useState(selection.instanceId);
  const [query, setQuery] = useState("");
  const [legacyOpen, setLegacyOpen] = useState(current.model?.isLegacy === true);
  const [highlighted, setHighlighted] = useState<number | null>(null);

  const searching = query.trim() !== "";
  const shown = providers.find((provider) => provider.instanceId === shownId) ?? providers[0];
  const found: readonly ModelEntry[] = searching
    ? searchModels(providers, query)
    : (shown?.models.map((model) => ({ provider: shown, model })) ?? []);
  const legacy = searching ? [] : found.filter((entry) => entry.model.isLegacy);
  const listed = [
    ...found.filter((entry) => !legacy.includes(entry)),
    ...(legacyOpen ? legacy : []),
  ];
  const isCurrent = ({ provider, model }: ModelEntry) =>
    provider.instanceId === selection.instanceId && model.id === selection.model;
  // The row that folds the older models follows the last model.
  const rowCount = listed.length + (legacy.length > 0 ? 1 : 0);
  const active = Math.min(
    highlighted ?? Math.max(0, searching ? 0 : listed.findIndex(isCurrent)),
    rowCount - 1,
  );
  const rowId = (index: number) => `${id}-${index}`;

  const focusSearch = () => search.current?.focus();
  const focusOptions = () => {
    const column = popup.current?.querySelector(".mp-side");
    const target =
      column?.querySelector<HTMLElement>('.mp-row[aria-checked="true"]') ??
      column?.querySelector<HTMLElement>("button");
    target?.focus();
  };
  const pick = (entry: ModelEntry) => {
    if (!isCurrent(entry)) {
      const { provider, model } = entry;
      // The new model's options must exist before one can take the focus.
      flushSync(() => onSelect(selectModel(provider.instanceId, model, selection.options)));
    }
    focusOptions();
  };
  const activate = (index: number) => {
    const entry = listed[index];
    if (entry) pick(entry);
    else if (index === listed.length && legacy.length > 0) setLegacyOpen(!legacyOpen);
  };
  const showProvider = (instanceId: string) => {
    setShownId(instanceId);
    setHighlighted(null);
  };

  const searchKeys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const { value, selectionStart, selectionEnd } = event.currentTarget;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp": {
        event.preventDefault();
        if (rowCount === 0) return;
        const next = (active + (event.key === "ArrowDown" ? 1 : -1) + rowCount) % rowCount;
        setHighlighted(next);
        document.getElementById(rowId(next))?.scrollIntoView({ block: "nearest" });
        return;
      }
      case "Enter":
        // The picker can sit inside a form.
        event.preventDefault();
        activate(active);
        return;
      case "ArrowRight": {
        const entry = listed[active];
        if (!entry || selectionStart !== value.length) return;
        event.preventDefault();
        pick(entry);
        return;
      }
      case "ArrowLeft":
        if (selectionEnd !== 0 || searching) return;
        event.preventDefault();
        popup.current?.querySelector<HTMLElement>('.mp-rail [aria-selected="true"]')?.focus();
    }
  };

  return (
    <>
      <div className="mp-models">
        {!searching && (
          <div
            className="mp-rail"
            role="tablist"
            aria-label={t("modelPicker.provider")}
            aria-orientation="vertical"
            onKeyDown={(event) => {
              if (event.key === "ArrowRight") {
                event.preventDefault();
                focusSearch();
                return;
              }
              const step = { ArrowUp: -1, ArrowDown: 1 }[event.key];
              if (!step) return;
              focusNeighbor(event, "button", step);
              (document.activeElement as HTMLElement).click();
            }}
          >
            {providers.map(({ instanceId, driver, displayName }) => (
              <button
                key={instanceId}
                type="button"
                role="tab"
                aria-label={displayName}
                aria-selected={instanceId === shown?.instanceId}
                title={displayName}
                tabIndex={instanceId === shown?.instanceId ? 0 : -1}
                onClick={() => showProvider(instanceId)}
              >
                <ProviderIcon driver={driver} name={displayName} />
              </button>
            ))}
          </div>
        )}
        <div className="mp-main">
          <div className="mp-find">
            <Icon name="search" className="s" />
            <input
              ref={search}
              type="text"
              role="combobox"
              aria-label={t("modelPicker.search")}
              aria-autocomplete="list"
              aria-expanded="true"
              aria-controls={`${id}-list`}
              aria-activedescendant={rowCount > 0 ? rowId(active) : undefined}
              autoComplete="off"
              spellCheck={false}
              placeholder={t("modelPicker.searchPlaceholder")}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setHighlighted(null);
              }}
              onKeyDown={searchKeys}
            />
          </div>
          <div
            id={`${id}-list`}
            className="mp-list"
            role="listbox"
            aria-label={t("modelPicker.models")}
          >
            {listed.map((entry, index) => {
              const { provider, model } = entry;
              return (
                <button
                  key={`${provider.instanceId}/${model.id}`}
                  id={rowId(index)}
                  type="button"
                  role="option"
                  className="mp-row"
                  tabIndex={-1}
                  aria-selected={isCurrent(entry)}
                  data-active={index === active || undefined}
                  onPointerMove={() => setHighlighted(index)}
                  onClick={() => pick(entry)}
                >
                  {searching && (
                    <ProviderIcon driver={provider.driver} name={provider.displayName} />
                  )}
                  <span className="cut">{model.label}</span>
                  {model.badge === "new" && <span className="fresh">{t("modelPicker.new")}</span>}
                  {model.subProvider && <small className="cut">{model.subProvider}</small>}
                  {isCurrent(entry) && <Icon name="check" className="tick" />}
                </button>
              );
            })}
            {legacy.length > 0 && (
              <button
                id={rowId(listed.length)}
                type="button"
                role="option"
                className="mp-row more"
                tabIndex={-1}
                aria-selected={false}
                data-active={active === listed.length || undefined}
                data-open={legacyOpen || undefined}
                onPointerMove={() => setHighlighted(listed.length)}
                onClick={() => setLegacyOpen(!legacyOpen)}
              >
                {t(legacyOpen ? "modelPicker.showLess" : "modelPicker.showMore")}
                <Icon name="chevron-down" className="s" />
              </button>
            )}
            {rowCount === 0 && <p className="mp-empty">{t("modelPicker.noneFound")}</p>}
          </div>
        </div>
      </div>
      <OptionsColumn
        model={current.model}
        options={selection.options}
        onLeave={focusSearch}
        onPick={(optionId, value) => {
          if (!current.model) return;
          onSelect(
            selectModel(selection.instanceId, current.model, {
              ...selection.options,
              [optionId]: value,
            }),
          );
        }}
      />
    </>
  );
}

export function ModelPicker({
  meta,
  value,
  onChange,
  label,
  labelledBy,
  disabled = false,
}: {
  readonly meta: T3MetaSnapshot | null;
  readonly value: ModelSelectionRef | null;
  readonly onChange: (selection: ModelSelectionRef) => void;
  readonly label?: string;
  readonly labelledBy?: string;
  readonly disabled?: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  // A second change must build on the first one, which the server may not have returned yet.
  const [draft, setDraft] = useState<ModelSelectionRef | null>(null);
  const selection = draft ?? value;
  const { provider, model } = selection ? findModel(meta, selection) : {};
  const effort = effortLabel(model, selection?.options);

  const close = () => {
    popup.current?.hidePopover();
    setOpen(false);
    setDraft(null);
  };
  const toggle = () => {
    if (open) {
      close();
      return;
    }
    // The panel must exist before it can be measured and focused.
    flushSync(() => setOpen(true));
    if (!popup.current || !button.current) return;
    popup.current.showPopover();
    place(popup.current, button.current, "start");
    popup.current
      .querySelector('[role="option"][aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
    // Focusing the search on a touch screen would cover the popup with the keyboard.
    const touch = matchMedia("(pointer: coarse)").matches;
    (touch ? popup.current : popup.current.querySelector("input"))?.focus();
  };

  const { onBlur } = useTetheredPopup({ open, popup, button, close });

  return (
    <>
      <button
        ref={button}
        id={`${id}-button`}
        type="button"
        className="field sel"
        disabled={!selection || disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={
          label && selection
            ? t("common.labelled", { label, value: modelLabel(meta, selection) })
            : label
        }
        aria-labelledby={labelledBy && `${labelledBy} ${id}-button`}
        title={selection ? modelLabel(meta, selection) : undefined}
        onClick={toggle}
      >
        <span className="mp-value">
          {provider && <ProviderIcon driver={provider.driver} name={provider.displayName} />}
          <span className="cut">{model?.label ?? selection?.model ?? label}</span>
          {effort && <span className="effort">· {effort}</span>}
          {isFast(model, selection?.options) && <Icon name="zap" className="s zap" />}
        </span>
        <Icon name="chevron-down" className="s" />
      </button>
      <div
        ref={popup}
        className="mp"
        popover="manual"
        role="dialog"
        aria-label={t("modelPicker.choose")}
        tabIndex={-1}
        onBlur={onBlur}
      >
        {open && selection && (
          <PickerPanel
            meta={meta}
            selection={selection}
            popup={popup}
            onSelect={(next) => {
              setDraft(next);
              onChange(next);
            }}
          />
        )}
      </div>
    </>
  );
}
