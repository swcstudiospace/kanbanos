import type { KanbanOSTaskMeta } from "@kanbanos/shared";
import { BoardMainView } from "@/board/BoardMainView.js";
import { useBoardTasks } from "@/board/useBoardTasks.js";

/**
 * 看板主视图入口。任务订阅放在这一层而不是 WorkspaceShellLayout：只有看板可见时才订阅
 * workspace 状态，不给聊天主路径增加重渲染。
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
  return <BoardMainView tasks={tasks} activeTaskId={activeTaskId} onOpenTask={onOpenTask} />;
}
