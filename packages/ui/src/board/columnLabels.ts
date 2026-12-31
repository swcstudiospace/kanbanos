import type { BoardColumnId } from "@kanbanos/shared";

export { BOARD_COLUMN_PHASE as COLUMN_CONTINUUM_PHASE } from "@/components/continuum/phase.js";

export const COLUMN_LABEL_ID: Record<BoardColumnId, string> = {
  failed: "board.column.failed",
  blocked: "board.column.blocked",
  running: "board.column.running",
  done: "board.column.done",
  backlog: "board.column.backlog",
  unclassified: "board.column.unclassified",
};
