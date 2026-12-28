// Control Centre 看板的视图模型。会话事实仍归 CLI（侧栏 task list 的 live activity），
// 这里只把侧栏已有的任务元数据适配成 deriveBoardColumns 的输入，不新增任务缓存或 Host 表。
// 规格：specs/agentic-kanban-board.md。
import {
  deriveBoardColumns,
  type BoardColumnId,
  type BoardSessionInput,
  type KanbanOSTaskMeta,
} from "@kanbanos/shared";
import { getTaskListAttention, getTaskListRowActivity } from "@/v4/taskListRowActivity.js";

/** 没有 live activity（会话尚未进入 sessions-index）时，用持久化 status 还原相位。 */
function fallbackPhase(status: KanbanOSTaskMeta["status"]): string {
  switch (status) {
    case "running":
      return "running";
    case "completed":
      return "completedSuccess";
    case "error":
      return "error";
    default:
      return "draft";
  }
}

export function taskToBoardInput(task: KanbanOSTaskMeta): BoardSessionInput {
  const activity = getTaskListRowActivity(task);
  return {
    sessionId: task.taskId,
    phase: activity?.phase ?? fallbackPhase(task.status),
    lastActivityAt: activity?.lastActivityAt ?? task.updatedAt,
    ...(activity?.hasBackgroundWork === undefined
      ? {}
      : { hasBackgroundWork: activity.hasBackgroundWork }),
    ...(task.pendingInteraction === undefined
      ? {}
      : { pendingInteraction: task.pendingInteraction }),
    ...(activity?.pendingInteractions === undefined
      ? {}
      : { pendingInteractionSummary: activity.pendingInteractions }),
    ...(activity?.goalStatus === undefined ? {} : { goalStatus: activity.goalStatus }),
    ...(activity?.lastOutcome === undefined ? {} : { lastOutcome: activity.lastOutcome }),
    ...(activity?.hasCompactWork === undefined ? {} : { hasCompactWork: activity.hasCompactWork }),
  };
}

/** 卡片状态标签的 i18n id：说明会话此刻在做什么/等什么；未知相位不显示。 */
export function taskStatusMessageId(
  task: KanbanOSTaskMeta,
  column: BoardColumnId,
): string | undefined {
  if (column === "failed") return "board.card.status.failed";
  const waitingOn = getTaskListAttention(task)?.kind ?? task.pendingInteraction?.kind;
  if (waitingOn !== undefined) {
    return waitingOn === "permission"
      ? "board.card.status.permission"
      : "board.card.status.userInput";
  }
  const activity = getTaskListRowActivity(task);
  const phase = activity?.phase ?? fallbackPhase(task.status);
  if (phase === "running") return "board.card.status.running";
  if (phase === "prewarming") return "board.card.status.starting";
  if (column === "running") {
    return activity?.hasCompactWork
      ? "board.card.status.compacting"
      : "board.card.status.background";
  }
  if (phase === "completedSuccess") return "board.card.status.completed";
  if (phase === "completedInterrupted") return "board.card.status.interrupted";
  if (phase === "draft") return "board.card.status.draft";
  return undefined;
}

/** 卡片最后一跳助手回复预览（sessions-index 实时活动携带；缺席不渲染，不回落伪造文案）。 */
export function taskLastAssistantPreview(task: KanbanOSTaskMeta): string | undefined {
  return getTaskListRowActivity(task)?.lastAssistantPreview;
}

export interface BoardColumnView {
  readonly column: BoardColumnId;
  readonly tasks: readonly KanbanOSTaskMeta[];
}

export interface BoardView {
  readonly columns: readonly BoardColumnView[];
  /** 叠加标记：仍在原列，只是长时间没有活动。 */
  readonly staleTaskIds: ReadonlySet<string>;
}

/** 每列内最近活动的任务在前；空的 unclassified 列不渲染，其余列固定存在。 */
export function buildBoardView(
  tasks: readonly KanbanOSTaskMeta[],
  nowMs: number,
  disconnectedSessionIds?: ReadonlySet<string>,
): BoardView {
  const byId = new Map(tasks.map((task) => [task.taskId, task] as const));
  const derivation = deriveBoardColumns(tasks.map(taskToBoardInput), {
    nowMs,
    ...(disconnectedSessionIds === undefined ? {} : { disconnectedSessionIds }),
  });
  const columns = derivation.columns
    .filter((entry) => entry.column !== "unclassified" || entry.sessionIds.length > 0)
    .map(({ column, sessionIds }) => ({
      column,
      tasks: sessionIds
        .flatMap((id) => {
          const task = byId.get(id);
          return task === undefined ? [] : [task];
        })
        .toSorted((left, right) => right.updatedAt - left.updatedAt),
    }));
  return { columns, staleTaskIds: new Set(derivation.staleSessionIds) };
}
