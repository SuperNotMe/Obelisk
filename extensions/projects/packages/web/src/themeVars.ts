import { APP_THEME_VAR_NAME_SET } from "@t3-projects/contracts";

/** Keeps the host variables that are on the allowlist and hold a value `isColor` accepts. */
export function pickThemeVars(
  raw: unknown,
  isColor: (value: string) => boolean,
): ReadonlyMap<string, string> {
  const vars = new Map<string, string>();
  if (typeof raw !== "object" || raw === null) return vars;
  for (const [name, value] of Object.entries(raw)) {
    if (APP_THEME_VAR_NAME_SET.has(name) && typeof value === "string" && isColor(value)) {
      vars.set(name, value);
    }
  }
  return vars;
}
