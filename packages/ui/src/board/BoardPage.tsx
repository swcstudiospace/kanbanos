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
  // 拖放/键盘移动是静默路径：不应用 localStorage 覆盖（可被共享画像/扩展等写污染，
  // 且此处无确认也没有展示目标状态名），一律用默认列映射并在发 mutation 前按真实
  // workflow states 校验。覆盖仅能由任务窗口里可见、已保存、显式点击的移动使用。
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
