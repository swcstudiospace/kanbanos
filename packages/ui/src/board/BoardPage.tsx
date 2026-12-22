import { useCallback, useMemo } from "react";
import type { BoardColumnId, KanbanOSTaskMeta } from "@kanbanos/shared";
import { BoardMainView } from "@/board/BoardMainView.js";
import { createCompositeTaskIssueSource } from "@/board/compositeIssueSource.js";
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
  // 拖放/键盘路径无目标状态展示/确认面：不执行任何持久化覆盖（F-7/F-8）。
  // 落盘映射仅在任务窗口经显式编辑+保存于本会话确立；拖拽一律走列默认，
  // 故被污染的落盘条目（单条或 pair-swapped）既不能改道拖拽、也不能让无关
  // 列移动永久 state-conflict，清除入口在任务窗口映射编辑器。
  const moveTask = useCallback(
    (task: KanbanOSTaskMeta, column: BoardColumnId) =>
      attemptLinearColumnMove({
        task,
        column,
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
