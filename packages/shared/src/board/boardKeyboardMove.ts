// 看板的键盘列移动（规格：specs/agentic-kanban-board.md「Keyboard column moves」）。
// 纯函数：只按当前显示的列顺序给出相邻列，游标在首尾时没有目标；不触碰会话事实。
import type { BoardColumnId } from "./deriveBoardColumns.js";

export type BoardMoveDirection = "previous" | "next";

/**
 * 当前显示列中与 `current` 相邻的列；`displayedColumns` 保持渲染顺序（未分类列空时不在其中）。
 * 找不到当前列或已在端点时返回 undefined（调用方忽略该按键，什么都不写）。
 */
export function adjacentBoardColumn(
  displayedColumns: readonly BoardColumnId[],
  current: BoardColumnId,
  direction: BoardMoveDirection,
): BoardColumnId | undefined {
  const index = displayedColumns.indexOf(current);
  if (index < 0) return undefined;
  return displayedColumns[direction === "next" ? index + 1 : index - 1];
}
