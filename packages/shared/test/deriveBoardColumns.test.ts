import { describe, expect, it } from "vitest";
import { deriveBoardColumns, type BoardSessionInput } from "../src/board/deriveBoardColumns.js";

const NOW = 1_000_000_000;
const session = (id: string, patch: Partial<BoardSessionInput> = {}): BoardSessionInput => ({
  sessionId: id,
  phase: "completedSuccess",
  lastActivityAt: NOW,
  ...patch,
});
const columnOf = (result: ReturnType<typeof deriveBoardColumns>, id: string) =>
  result.columns.find((c) => c.sessionIds.includes(id))?.column;

describe("deriveBoardColumns", () => {
  it("applies precedence failed > blocked > running > done > backlog", () => {
    const result = deriveBoardColumns(
      [
        session("err-and-pending", { phase: "error", pendingInteraction: { kind: "approval" } }),
        session("pending-and-running", {
          phase: "running",
          pendingInteractionSummary: { count: 1 },
        }),
        session("bg-work", { phase: "completedSuccess", hasBackgroundWork: true }),
        session("goal-failed", { phase: "running", goalStatus: "failed" }),
        session("done"),
        session("draft", { phase: "draft" }),
      ],
      { nowMs: NOW },
    );
    expect(columnOf(result, "err-and-pending")).toBe("failed");
    expect(columnOf(result, "pending-and-running")).toBe("blocked");
    expect(columnOf(result, "bg-work")).toBe("running");
    expect(columnOf(result, "goal-failed")).toBe("failed");
    expect(columnOf(result, "done")).toBe("done");
    expect(columnOf(result, "draft")).toBe("backlog");
  });

  it("fails a settled session on an error outcome but not one already running a new turn", () => {
    const result = deriveBoardColumns(
      [
        session("cold-error", { lastOutcome: "error" }),
        session("retrying", { phase: "running", lastOutcome: "error" }),
        session("compacting", { hasCompactWork: true }),
      ],
      { nowMs: NOW },
    );
    expect(columnOf(result, "cold-error")).toBe("failed");
    expect(columnOf(result, "retrying")).toBe("running");
    expect(columnOf(result, "compacting")).toBe("running");
  });

  it("routes unknown phases to unclassified and always returns every column in a fixed order", () => {
    const result = deriveBoardColumns([session("x", { phase: "from-the-future" })], { nowMs: NOW });
    expect(columnOf(result, "x")).toBe("unclassified");
    expect(result.columns.map((c) => c.column)).toEqual([
      "failed",
      "blocked",
      "running",
      "done",
      "backlog",
      "unclassified",
    ]);
  });

  it("marks silent in-flight and disconnected sessions stale without moving them or staling finished ones", () => {
    const result = deriveBoardColumns(
      [
        session("silent-running", { phase: "running", lastActivityAt: NOW - 20 * 60_000 }),
        session("fresh-running", { phase: "running", lastActivityAt: NOW - 60_000 }),
        session("old-done", { lastActivityAt: NOW - 24 * 3_600_000 }),
        session("lost", { phase: "completedSuccess" }),
      ],
      { nowMs: NOW, disconnectedSessionIds: new Set(["lost"]) },
    );
    expect([...result.staleSessionIds].sort()).toEqual(["lost", "silent-running"]);
    expect(columnOf(result, "silent-running")).toBe("running");
    expect(columnOf(result, "lost")).toBe("done");
  });
});
