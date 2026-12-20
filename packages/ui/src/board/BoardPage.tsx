import { useMemo } from "react";
import type { KanbanOSTaskMeta } from "@kanbanos/shared";
import { BoardMainView } from "@/board/BoardMainView.js";
import { useBoardTasks } from "@/board/useBoardTasks.js";
import {
  createLinearTaskIssueSource,
  LINEAR_API_KEY_CREDENTIAL,
} from "@/board/linearIssueSource.js";
import { TaskIssueSourceContext } from "@/board/taskIssueSource.js";
import { useServices } from "@/hooks/useServices.js";

/**
 * 看板主视图入口。任务订阅放在这一层而不是 WorkspaceShellLayout：只有看板可见时才订阅
 * workspace 状态，不给聊天主路径增加重渲染。任务窗口的 Issue 来源也在这里注入（Linear 只读）。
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
      createLinearTaskIssueSource({
        getToken: () => credentialService.load(LINEAR_API_KEY_CREDENTIAL),
      }),
    [credentialService],
  );
  return (
    <TaskIssueSourceContext.Provider value={issueSource}>
      <BoardMainView tasks={tasks} activeTaskId={activeTaskId} onOpenTask={onOpenTask} />
    </TaskIssueSourceContext.Provider>
  );
}
