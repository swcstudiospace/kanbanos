import { useMemo } from "react";
import type { KanbanOSTaskMeta } from "@kanbanos/shared";
import { useKanbanOSSessionStore } from "@/store/kanbanosSessionStore.js";
import { getVisibleTaskMetas, getWorkspaceState } from "@/store/kanbanosSessionStoreSelectors.js";

/** 当前 workspace 的任务（含乐观新建）。getWorkspaceState 对缺失的 workspace 返回稳定引用，selector 不会抖动。 */
export function useBoardTasks(
  workspacePath: string,
  workspaceIdentity?: string,
): readonly KanbanOSTaskMeta[] {
  const workspaceState = useKanbanOSSessionStore((state) =>
    getWorkspaceState(state, workspacePath, workspaceIdentity),
  );
  return useMemo(() => getVisibleTaskMetas(workspaceState), [workspaceState]);
}
