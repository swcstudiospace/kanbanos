import { useMemo } from "react";
import type { KanbanOSTaskMeta } from "@kanbanos/shared";
import { useKanbanOSSessionStore } from "@/store/kanbanosSessionStore.js";
import { getVisibleTaskMetas, getWorkspaceState } from "@/store/kanbanosSessionStoreSelectors.js";
import { useWorkspaceSessionsIndexItems } from "@/v4/useWorkspaceSessionsIndexItems.js";
import {
  attachTaskListRowActivity,
  getTaskListRowActivity,
  type TaskListRowActivity,
} from "@/v4/taskListRowActivity.js";

/**
 * 当前 workspace 的任务（含乐观新建）。getWorkspaceState 对缺失的 workspace 返回稳定引用，selector 不会抖动。
 * 任务缓存（tasks-index）不带 sessions-index 实时活动边车；这里按 taskId 合并实时活动，
 * 与侧栏同一来源，保证看板相位/预览/运行态判定读到实时事实而非持久化残留 status。
 */
export function useBoardTasks(
  workspacePath: string,
  workspaceIdentity?: string,
): readonly KanbanOSTaskMeta[] {
  const workspaceState = useKanbanOSSessionStore((state) =>
    getWorkspaceState(state, workspacePath, workspaceIdentity),
  );
  const scopes = useMemo(
    () => [{ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }],
    [workspacePath, workspaceIdentity],
  );
  const activityItems = useWorkspaceSessionsIndexItems(scopes);
  return useMemo(() => {
    const visible = getVisibleTaskMetas(workspaceState);
    if (activityItems.items.length === 0) return visible;
    const activityById = new Map<string, TaskListRowActivity>();
    for (const item of activityItems.items) {
      const activity = getTaskListRowActivity(item);
      if (activity) activityById.set(item.taskId, activity);
    }
    if (activityById.size === 0) return visible;
    return visible.map((task) => {
      const activity = activityById.get(task.taskId);
      return activity ? attachTaskListRowActivity(task, activity) : task;
    });
  }, [workspaceState, activityItems.items]);
}
