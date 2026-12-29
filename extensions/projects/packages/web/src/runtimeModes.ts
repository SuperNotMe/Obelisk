import type { ModelSelectionRef, RuntimeMode, T3MetaSnapshot } from "@t3-projects/contracts";

import type { MessageKey } from "./i18n/index.ts";
import type { IconName } from "./icons.tsx";

/** The names, descriptions and icons that T3 Code's composer uses. */
export const RUNTIME_MODES = {
  "approval-required": {
    icon: "lock",
    label: "permissions.supervised.label",
    description: "permissions.supervised.description",
  },
  "auto-accept-edits": {
    icon: "pen-line",
    label: "permissions.autoAcceptEdits.label",
    description: "permissions.autoAcceptEdits.description",
  },
  auto: {
    icon: "shield-check",
    label: "permissions.auto.label",
    description: "permissions.auto.description",
  },
  "full-access": {
    icon: "shield-off",
    label: "permissions.fullAccess.label",
    description: "permissions.fullAccess.description",
  },
} as const satisfies Record<
  RuntimeMode,
  { readonly icon: IconName; readonly label: MessageKey; readonly description: MessageKey }
>;

export function runtimeModesFor(
  meta: T3MetaSnapshot | null,
  selection: ModelSelectionRef,
): readonly RuntimeMode[] {
  const provider = meta?.providers.find((entry) => entry.instanceId === selection.instanceId);
  if (!meta || !provider) return [];
  return meta.runtimeModes.filter((mode) => provider.supportedRuntimeModes.includes(mode));
}
