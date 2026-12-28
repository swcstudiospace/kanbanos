// Control Centre 看板列推导：纯函数，输入是 CLI 拥有的会话摘要，输出是列与 stale 叠加标记。
// 规格：specs/agentic-kanban-board.md。会话事实归 CLI，看板不新增任务事实缓存，也没有 Host 表。
import type { SessionPhase } from "../kanbanos-protocol-v4/snapshot.js";

export const BOARD_COLUMN_IDS = [
  "failed",
  "blocked",
  "running",
  "done",
  "backlog",
  "unclassified",
] as const;
export type BoardColumnId = (typeof BOARD_COLUMN_IDS)[number];

/** 推导所需的最小摘要字段（SessionSummary 的结构子集，避免看板耦合整份协议类型）。 */
export interface BoardSessionInput {
  readonly sessionId: string;
  readonly phase: SessionPhase | string;
  readonly lastOutcome?: "completed" | "error" | "interrupted";
  readonly hasBackgroundWork?: boolean;
  readonly hasCompactWork?: boolean;
  readonly pendingInteraction?: unknown;
  readonly pendingInteractionSummary?: unknown;
  readonly goalStatus?: "active" | "paused" | "verifying" | "verified" | "notSatisfied" | "failed";
  readonly lastActivityAt: number;
}

export interface BoardDerivationOptions {
  readonly nowMs: number;
  /** 进行中的会话超过此时长没有活动即标记 stale；默认 15 分钟。 */
  readonly staleAfterMs?: number;
  /** 已知与 Host 失联的会话（连接层事实，由调用方提供）。 */
  readonly disconnectedSessionIds?: ReadonlySet<string>;
}

export interface BoardColumn {
  readonly column: BoardColumnId;
  readonly sessionIds: readonly string[];
}

export interface BoardDerivation {
  /** 固定顺序、每列都在（可为空），便于渲染空列。 */
  readonly columns: readonly BoardColumn[];
  /** 叠加标记：不改变会话所在的列。 */
  readonly staleSessionIds: readonly string[];
}

export const DEFAULT_BOARD_STALE_AFTER_MS = 15 * 60 * 1000;

/** 单个会话所在列。优先级：failed > blocked > running > done > backlog；未知相位进入 unclassified。 */
export function classifyBoardColumn(session: BoardSessionInput): BoardColumnId {
  const inTurn = session.phase === "running" || session.phase === "prewarming";
  // 修根因：lastOutcome 是上一轮的持久结果，冷恢复的会话 phase 不是 error 时只有它记得失败；
  // 但新一轮在跑时它只是历史，不能把正在运行的会话钉在 Failed 列。
  if (
    session.phase === "error" ||
    session.goalStatus === "failed" ||
    (session.lastOutcome === "error" && !inTurn)
  )
    return "failed";
  if (session.pendingInteraction !== undefined || session.pendingInteractionSummary !== undefined)
    return "blocked";
  if (inTurn || session.hasBackgroundWork === true || session.hasCompactWork === true) {
    return "running";
  }
  if (session.phase === "completedSuccess" || session.phase === "completedInterrupted")
    return "done";
  if (session.phase === "draft") return "backlog";
  return "unclassified";
}

export function deriveBoardColumns(
  sessions: readonly BoardSessionInput[],
  options: BoardDerivationOptions,
): BoardDerivation {
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_BOARD_STALE_AFTER_MS;
  const buckets = new Map<BoardColumnId, string[]>(BOARD_COLUMN_IDS.map((id) => [id, []]));
  const stale: string[] = [];
  for (const session of sessions) {
    const column = classifyBoardColumn(session);
    buckets.get(column)?.push(session.sessionId);
    const inFlight = column === "running" || column === "blocked";
    const silent = options.nowMs - session.lastActivityAt > staleAfterMs;
    if (options.disconnectedSessionIds?.has(session.sessionId) === true || (inFlight && silent)) {
      stale.push(session.sessionId);
    }
  }
  return {
    columns: BOARD_COLUMN_IDS.map((column) => ({ column, sessionIds: buckets.get(column) ?? [] })),
    staleSessionIds: stale,
  };
}
