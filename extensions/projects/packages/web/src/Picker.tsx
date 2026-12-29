import { useI18n } from "./i18n/index.ts";
import { Icon } from "./icons.tsx";
import { type MenuItem, MenuButton } from "./Menu.tsx";

export function Picker({
  value,
  items,
  label,
  labelledBy,
  disabled = false,
}: {
  readonly value: string;
  readonly items: readonly MenuItem[];
  readonly label?: string;
  readonly labelledBy?: string;
  readonly disabled?: boolean;
}) {
  const { t } = useI18n();
  return (
    <MenuButton
      className="field sel"
      items={items}
      matchWidth
      disabled={disabled || items.length === 0}
      {...(label ? { label: t("common.labelled", { label, value }) } : {})}
      {...(labelledBy ? { labelledBy } : {})}
    >
      <span className="cut">{value}</span>
      <Icon name="chevron-down" className="s" />
    </MenuButton>
  );
}
