import { useCallback, useMemo } from "react";
import type { BoardColumnId, KanbanOSTaskMeta } from "@kanbanos/shared";
import { BoardMainView } from "@/board/BoardMainView.js";
import { createCompositeTaskIssueSource } from "@/board/compositeIssueSource.js";
import { readLinearColumnStateOverrides } from "@/board/linearColumnStatePreference.js";
import { attemptLinearColumnMove } from "@/board/linearIssueMove.js";
import { createLinearTaskIssueSource } from "@/board/linearIssueSource.js";
import { createNotionTaskIssueSource } from "@/board/notionIssueSource.js";
import { useBoardTasks } from "@/board/useBoardTasks.js";
import { TaskIssueSourceContext } from "@/board/taskIssueSource.js";
import { TRACKER_CREDENTIALS } from "@/board/trackers.js";
import { useServices } from "@/hooks/useServices.js";

/**
 * 看板主视图入口。任务订阅放在这一层而不是 WorkspaceShellLayout：只有看板可见时才订阅
 * workspace 状态，不给聊天主路径增加重渲染。任务窗口的 Issue 来源也在这里注入
 * （Linear 与 Notion，只读；凭据从 credentialService 按需读取）。
 */
export function BoardPage({
  workspacePath,
  workspaceIdentity,
  activeTaskId,
  onOpenTask,
}: {
  workspacePath: string;
  workspaceIdentity: string | undefined;
  activeTaskId: string | null;
  onOpenTask: (task: KanbanOSTaskMeta) => void;
}) {
  const tasks = useBoardTasks(workspacePath, workspaceIdentity);
  const { credentialService } = useServices();
  const issueSource = useMemo(
    () =>
      createCompositeTaskIssueSource([
        createLinearTaskIssueSource({
          getToken: () => credentialService.load(TRACKER_CREDENTIALS.linear),
        }),
        createNotionTaskIssueSource({
          getToken: () => credentialService.load(TRACKER_CREDENTIALS.notion),
        }),
      ]),
    [credentialService],
  );
  // 拖放/键盘移动与任务窗口共用同一已保存映射：按任务自身 workspace 读取落盘覆盖
  // 并传入，否则用户保存的映射（如 done→Shipped）会被静默忽略、移动落到默认状态。
  // 目标状态名仍在发 mutation 前由 plan/workflow-states 校验（含跨列冲突拒绝）。
  const moveTask = useCallback(
    (task: KanbanOSTaskMeta, column: BoardColumnId) =>
      attemptLinearColumnMove({
        task,
        column,
        columnStateOverrides: readLinearColumnStateOverrides(
          task.workspacePath,
          task.workspaceIdentity,
        ),
        getToken: () => credentialService.load(TRACKER_CREDENTIALS.linear),
      }),
    [credentialService],
  );
  return (
    <TaskIssueSourceContext.Provider value={issueSource}>
      <BoardMainView
        tasks={tasks}
        activeTaskId={activeTaskId}
        onOpenTask={onOpenTask}
        onMoveTask={moveTask}
      />
    </TaskIssueSourceContext.Provider>
  );
}
