// Control Centre 看板的视图模型。会话事实仍归 CLI（侧栏 task list 的 live activity），
// 这里只把侧栏已有的任务元数据适配成 deriveBoardColumns 的输入，不新增任务缓存或 Host 表。
// 规格：specs/agentic-kanban-board.md。
import {
  deriveBoardColumns,
  type BoardColumnId,
  type BoardSessionInput,
  type KanbanOSTaskMeta,
} from "@kanbanos/shared";
import { getTaskListRowActivity } from "@/v4/taskListRowActivity.js";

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
  };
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
export function buildBoardView(tasks: readonly KanbanOSTaskMeta[], nowMs: number): BoardView {
  const byId = new Map(tasks.map((task) => [task.taskId, task] as const));
  const derivation = deriveBoardColumns(tasks.map(taskToBoardInput), { nowMs });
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
