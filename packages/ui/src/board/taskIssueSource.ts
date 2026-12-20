// Control Centre 任务窗口的 Issues / Sub-Issues 数据口。规格：specs/agentic-kanban-board.md。
// 来源是接口：默认 nullTaskIssueSource 如实显示「未连接」；Linear 来源见 linearIssueSource.ts。
// TaskIssue / TaskIssueNode / buildTaskIssueTree 的定义在 @kanbanos/shared（纯函数，可测试）。
import { createContext, useContext } from "react";
import type { KanbanOSTaskLinkedIssue, TaskIssue } from "@kanbanos/shared";

export { buildTaskIssueTree, type TaskIssue, type TaskIssueNode } from "@kanbanos/shared";

/** 查询所需的任务信息：关联 Issue 存在 task 上（owner 裁定），来源据此决定查哪些 Issue。 */
export interface TaskIssueQuery {
  readonly taskId: string;
  readonly linkedIssues?: readonly KanbanOSTaskLinkedIssue[];
}

export interface TaskIssueSource {
  /** `none` 表示没有接入跟踪器（界面据此显示「未连接」而不是「没有 issue」）。 */
  readonly kind: "none" | "linear" | "notion" | "composite";
  listIssues(task: TaskIssueQuery, signal: AbortSignal): Promise<readonly TaskIssue[]>;
}

export const nullTaskIssueSource: TaskIssueSource = {
  kind: "none",
  listIssues: async () => [],
};

export const TaskIssueSourceContext = createContext<TaskIssueSource>(nullTaskIssueSource);

export function useTaskIssueSource(): TaskIssueSource {
  return useContext(TaskIssueSourceContext);
}
