import { describe, expect, it } from "vitest";
import { BOARD_COLUMN_IDS, type BoardColumnId } from "../src/board/deriveBoardColumns.js";
import { adjacentBoardColumn } from "../src/board/boardKeyboardMove.js";

describe("adjacentBoardColumn", () => {
  it("walks the displayed order in both directions and stops at the ends", () => {
    const columns: readonly BoardColumnId[] = ["failed", "blocked", "running", "done", "backlog"];
    expect(adjacentBoardColumn(columns, "blocked", "previous")).toBe("failed");
    expect(adjacentBoardColumn(columns, "blocked", "next")).toBe("running");
    expect(adjacentBoardColumn(columns, "failed", "previous")).toBeUndefined();
    expect(adjacentBoardColumn(columns, "backlog", "next")).toBeUndefined();
  });

  it("follows the displayed subset, so a missing unclassified column is skipped", () => {
    const displayed: readonly BoardColumnId[] = ["failed", "running", "done"];
    expect(adjacentBoardColumn(displayed, "failed", "next")).toBe("running");
    expect(adjacentBoardColumn(displayed, "done", "next")).toBeUndefined();
    expect(adjacentBoardColumn(BOARD_COLUMN_IDS, "backlog", "next")).toBe("unclassified");
  });

  it("returns undefined when the current column is not displayed", () => {
    expect(adjacentBoardColumn(["failed", "blocked"], "unclassified", "next")).toBeUndefined();
    expect(adjacentBoardColumn([], "running", "next")).toBeUndefined();
  });
});
