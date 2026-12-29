import type {
  ModelSelectionRef,
  ProviderOptionChoice,
  ProviderOptionDescriptor,
  ProviderOptionSelectionValue,
  SelectProviderOptionDescriptor,
  T3MetaSnapshot,
  T3ModelOption,
  T3ProviderOption,
} from "@t3-projects/contracts";

import { t } from "./i18n/index.ts";

/** Providers that do not send a `role` use one of these ids for the reasoning option. */
const REASONING_IDS: ReadonlySet<string> = new Set([
  "reasoningEffort",
  "effort",
  "reasoning",
  "variant",
  "reasoning_effort",
  "thinking_level",
  "thought_level",
  "thinking",
]);
const FAST_TIERS: ReadonlySet<string> = new Set(["fast", "priority", "ultrafast"]);

type Options = ModelSelectionRef["options"];

export const usableProviders = (meta: T3MetaSnapshot | null): readonly T3ProviderOption[] =>
  meta?.providers.filter((provider) => provider.available && provider.models.length > 0) ?? [];

export function findModel(meta: T3MetaSnapshot | null, selection: ModelSelectionRef) {
  const provider = meta?.providers.find((entry) => entry.instanceId === selection.instanceId);
  const model = provider?.models.find((entry) => entry.id === selection.model);
  return { provider, model };
}

const isReasoning = (descriptor: ProviderOptionDescriptor): boolean =>
  (descriptor.type === "select" && descriptor.role === "reasoning") ||
  REASONING_IDS.has(descriptor.id);

const isSpeed = ({ id, type }: ProviderOptionDescriptor): boolean =>
  (id === "serviceTier" && type === "select") || (id === "fastMode" && type === "boolean");

export function splitOptions(model: T3ModelOption | undefined) {
  const descriptors = model?.optionDescriptors ?? [];
  const reasoning = descriptors.find(isReasoning);
  return { reasoning, others: descriptors.filter((descriptor) => descriptor !== reasoning) };
}

/** Leaves out levels that only work as words typed in the prompt, such as `ultrathink`. */
export const selectableChoices = ({
  options,
  promptInjectedValues,
}: SelectProviderOptionDescriptor): readonly ProviderOptionChoice[] =>
  options.filter((option) => !promptInjectedValues?.includes(option.id));

const accepts = (
  descriptor: ProviderOptionDescriptor,
  value: ProviderOptionSelectionValue | undefined,
): value is ProviderOptionSelectionValue =>
  descriptor.type === "boolean"
    ? typeof value === "boolean"
    : selectableChoices(descriptor).some((choice) => choice.id === value);

/** The chosen value, or the one the provider uses when nothing is chosen. */
export function optionValue(
  descriptor: ProviderOptionDescriptor,
  options: Options,
): ProviderOptionSelectionValue | undefined {
  const chosen = options?.[descriptor.id];
  if (accepts(descriptor, chosen)) return chosen;
  if (accepts(descriptor, descriptor.currentValue)) return descriptor.currentValue;
  if (descriptor.type === "boolean") return undefined;
  return selectableChoices(descriptor).find((choice) => choice.isDefault)?.id;
}

/** Selects a model and keeps only the options that it also supports. */
export function selectModel(
  instanceId: string,
  model: T3ModelOption,
  options: Options,
): ModelSelectionRef {
  const kept = (model.optionDescriptors ?? []).flatMap((descriptor) => {
    const value = options?.[descriptor.id];
    return accepts(descriptor, value) ? [[descriptor.id, value] as const] : [];
  });
  return {
    instanceId,
    model: model.id,
    ...(kept.length > 0 ? { options: Object.fromEntries(kept) } : {}),
  };
}

export interface OptionChoice {
  readonly value: ProviderOptionSelectionValue;
  readonly label: string;
  readonly description?: string;
  readonly isDefault?: boolean;
}

export function choicesOf(descriptor: ProviderOptionDescriptor): readonly OptionChoice[] {
  if (descriptor.type === "select") {
    return selectableChoices(descriptor).map(({ id, ...choice }) => ({ ...choice, value: id }));
  }
  const [on, off] = isSpeed(descriptor)
    ? [t("modelPicker.fast"), t("modelPicker.standard")]
    : [t("modelPicker.on"), t("modelPicker.off")];
  return [
    { value: false, label: off },
    { value: true, label: on },
  ];
}

/** `switch` is an on/off row, `segments` fits short speed names, `list` can show descriptions. */
export function controlFor(descriptor: ProviderOptionDescriptor): "switch" | "segments" | "list" {
  if (isSpeed(descriptor)) return "segments";
  return descriptor.type === "boolean" ? "switch" : "list";
}

export function effortLabel(model: T3ModelOption | undefined, options: Options): string | null {
  const { reasoning } = splitOptions(model);
  if (!reasoning) return null;
  const value = optionValue(reasoning, options);
  if (reasoning.type === "boolean") return value === true ? reasoning.label : null;
  return choicesOf(reasoning).find((choice) => choice.value === value)?.label ?? null;
}

export function isFast(model: T3ModelOption | undefined, options: Options): boolean {
  const speed = model?.optionDescriptors?.find(isSpeed);
  const value = speed && optionValue(speed, options);
  return value === true || (typeof value === "string" && FAST_TIERS.has(value));
}

export interface ModelEntry {
  readonly provider: T3ProviderOption;
  readonly model: T3ModelOption;
}

export function searchModels(
  providers: readonly T3ProviderOption[],
  query: string,
): readonly ModelEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return providers.flatMap((provider) =>
    provider.models.flatMap((model) => {
      const { id, label, shortName = "", subProvider = "" } = model;
      const text = [provider.displayName, subProvider, label, shortName, id]
        .join(" ")
        .toLowerCase();
      return words.every((word) => text.includes(word)) ? [{ provider, model }] : [];
    }),
  );
}
