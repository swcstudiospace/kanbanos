import type { BoardColumnId } from "@kanbanos/shared";

export const COLUMN_LABEL_ID: Record<BoardColumnId, string> = {
  failed: "board.column.failed",
  blocked: "board.column.blocked",
  running: "board.column.running",
  done: "board.column.done",
  backlog: "board.column.backlog",
  unclassified: "board.column.unclassified",
};
