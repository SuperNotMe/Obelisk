export const WIDE_PX = 1024;
export const COLUMN = {
  left: { min: 208, max: 340, base: 256 },
  right: { min: 260, max: 480, base: 296 },
} as const;
const MAIN_MIN = 420;

export type ColumnEdge = keyof typeof COLUMN;

export interface Columns {
  readonly left: number;
  readonly right: number;
  /** Whether the right column shows. */
  readonly side: boolean;
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export const clampColumn = (edge: ColumnEdge, width: number) =>
  clamp(Math.round(width), COLUMN[edge].min, COLUMN[edge].max);

/** Protects the main column: the right column gives way first, then the left, then the right hides. */
export function fitColumns(width: number, columns: Columns): Columns {
  if (width < WIDE_PX) return columns;
  let { left, right, side } = columns;
  let over = left + (side ? right : 0) + MAIN_MIN - width;
  if (over > 0 && side) {
    const given = Math.min(over, right - COLUMN.right.min);
    right -= given;
    over -= given;
  }
  if (over > 0) {
    const given = Math.min(over, left - COLUMN.left.min);
    left -= given;
    over -= given;
  }
  if (over > 0) side = false;
  return { left, right, side };
}

/** The left column can push the right one to its minimum; the right one never moves the left. */
export function resizeColumn(
  width: number,
  columns: Columns,
  edge: ColumnEdge,
  target: number,
): Columns {
  const now = fitColumns(width, columns);
  const other = edge === "right" ? now.left : now.side ? COLUMN.right.min : 0;
  const { min, max } = COLUMN[edge];
  const next = Math.round(
    clamp(target, min, Math.max(min, Math.min(max, width - MAIN_MIN - other))),
  );
  return { ...columns, [edge]: next };
}
