import { useCallback, useMemo } from "react";
import type { BoardColumnId, KanbanOSTaskMeta } from "@kanbanos/shared";
import { BoardMainView } from "@/board/BoardMainView.js";
import { createCompositeTaskIssueSource } from "@/board/compositeIssueSource.js";
import { createLinearTaskIssueSource } from "@/board/linearIssueSource.js";
import { attemptTaskIssueMove } from "@/board/notionIssueMove.js";
import { createNotionTaskIssueSource } from "@/board/notionIssueSource.js";
import { useBoardTasks } from "@/board/useBoardTasks.js";
import { TaskIssueSourceContext } from "@/board/taskIssueSource.js";
import { TRACKER_CREDENTIALS } from "@/board/trackers.js";
import { useServices } from "@/hooks/useServices.js";

/**
 * 看板主视图入口。任务订阅放在这一层而不是 WorkspaceShellLayout：只有看板可见时才订阅
 * workspace 状态，不给聊天主路径增加重渲染。任务窗口的 Issue 来源也在这里注入
 * （Linear 与 Notion，列移动时写回；凭据从 credentialService 按需读取）。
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
  // 拖放/键盘路径不读持久化覆盖（F-6）：该路径没有目标状态展示/确认，
  // 而覆盖仅按 trim(identity)||path 存于 localStorage、可被碰撞的
  // workspace 身份共享，静默套用会以用户 token 把 issue 移到他人选定状态。
  // 拖拽/键盘一律用列默认状态；自定义映射只在任务窗口（展示目标状态、
  // 用户显式保存后移动）生效。
  const moveTask = useCallback(
    (task: KanbanOSTaskMeta, column: BoardColumnId) =>
      attemptTaskIssueMove({
        task,
        column,
        getToken: (tracker) => credentialService.load(TRACKER_CREDENTIALS[tracker]),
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
