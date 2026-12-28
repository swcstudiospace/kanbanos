import { useMemo } from "react";
import { resolveWorkspaceKey, type KanbanOSTaskMeta } from "@kanbanos/shared";
import { useGlobalTaskList } from "@/hooks/useGlobalTaskList.js";
import { useKanbanOSSessionStore } from "@/store/kanbanosSessionStore.js";
import { getVisibleTaskMetas, getWorkspaceState } from "@/store/kanbanosSessionStoreSelectors.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { isSameWorkspaceTab } from "@/store/tabWorkspaceIdentity.js";
import { useWorkspaceSessionsIndexItems } from "@/v4/useWorkspaceSessionsIndexItems.js";
import {
  attachTaskListRowActivity,
  getTaskListRowActivity,
  type TaskListRowActivity,
} from "@/v4/taskListRowActivity.js";

/**
 * 当前 workspace 的任务（含乐观新建）。getWorkspaceState 对缺失的 workspace 返回稳定引用，selector 不会抖动。
 * 持久化任务来自与侧栏同一棵任务树（useGlobalTaskList → window Host Controller），按 queryKey 共享查询缓存。
 * Bugfix 根因：以前只读 store 的 taskListCache，但它初始为 null 且所有写入方都只在非 null 时回写，
 * 重启后看板永远看不到持久化任务。这里只读共享来源，不回写任何缓存。
 * sessions-index 实时活动字段比 Controller 边车更全（目标/计划进度/预览），按 taskId 覆盖合并，
 * 保证看板相位/预览/运行态判定读到实时事实而非持久化残留 status。
 * 返回 null 表示还在加载（没有任务且任务树或 sessions-index 首帧未到），与真正的空看板区分。
 */
export function useBoardTasks(
  workspacePath: string,
  workspaceIdentity?: string,
): readonly KanbanOSTaskMeta[] | null {
  const workspaceState = useKanbanOSSessionStore((state) =>
    getWorkspaceState(state, workspacePath, workspaceIdentity),
  );
  const tab = useTabStore((state) =>
    state.tabs
      .filter(isWorkspaceTab)
      .find((item) => isSameWorkspaceTab(item, workspacePath, { workspaceIdentity })),
  );
  const workspaceTabs = useMemo(() => (tab ? [tab] : []), [tab]);
  const taskList = useGlobalTaskList({
    kind: "active",
    workspaceTabs,
    sortBy: "updated",
    searchQuery: "",
    expanded: true,
    collapsedLimit: 0,
  });
  const scopes = useMemo(
    () => [{ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }],
    [workspacePath, workspaceIdentity],
  );
  const activityItems = useWorkspaceSessionsIndexItems(scopes);
  const tasks = useMemo(() => {
    // 归档/删除经 removeTaskState 清掉乐观条目，因此乐观层不会让已移除任务复活。
    // Bugfix：useGlobalTaskList 在新查询返回前（及查询失败后）仍保留上一个 workspace 的 items，
    // 不过滤会让看板显示旧 workspace 的卡片，拖动还会改写它的外部 Issue。
    const workspaceKey = resolveWorkspaceKey({ workspacePath, workspaceIdentity });
    const visible = getVisibleTaskMetas({
      taskListCache: taskList.items.filter((item) => resolveWorkspaceKey(item) === workspaceKey),
      optimisticTaskListByTaskId: workspaceState.optimisticTaskListByTaskId,
    });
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
  }, [
    taskList.items,
    workspaceState.optimisticTaskListByTaskId,
    activityItems.items,
    workspacePath,
    workspaceIdentity,
  ]);
  const loading = taskList.loading || activityItems.hydratingEndpointKeys.length > 0;
  return tasks.length === 0 && loading ? null : tasks;
}
