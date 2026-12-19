// Control Centre 任务窗口的 Issues / Sub-Issues 数据口。规格：specs/agentic-kanban-board.md。
// 来源是接口：没有接入跟踪器时用 nullTaskIssueSource，界面如实显示「未连接」，不编造数据。
// 跟踪器侧（Linear/Notion）实现该接口即可接入，界面不需要改。
import { createContext, useContext } from "react";

export interface TaskIssue {
  readonly id: string;
  /** 人读标识，如 SPE-52307。 */
  readonly identifier: string;
  readonly title: string;
  readonly state: string;
  readonly url?: string;
  /** 子 Issue 指向父 Issue 的 id；父不在列表中时按根处理。 */
  readonly parentId?: string;
}

export interface TaskIssueSource {
  /** `none` 表示没有接入跟踪器（界面据此显示「未连接」而不是「没有 issue」）。 */
  readonly kind: "none" | "linear" | "notion";
  listIssues(taskId: string, signal: AbortSignal): Promise<readonly TaskIssue[]>;
}

export const nullTaskIssueSource: TaskIssueSource = {
  kind: "none",
  listIssues: async () => [],
};

export const TaskIssueSourceContext = createContext<TaskIssueSource>(nullTaskIssueSource);

export function useTaskIssueSource(): TaskIssueSource {
  return useContext(TaskIssueSourceContext);
}

export interface TaskIssueNode {
  readonly issue: TaskIssue;
  readonly children: readonly TaskIssueNode[];
}

/** 按 parentId 组树；父不在列表中的 Issue 作为根，保持来源给出的顺序。 */
export function buildTaskIssueTree(issues: readonly TaskIssue[]): readonly TaskIssueNode[] {
  const ids = new Set(issues.map((issue) => issue.id));
  const childrenByParent = new Map<string, TaskIssue[]>();
  const roots: TaskIssue[] = [];
  for (const issue of issues) {
    if (issue.parentId !== undefined && issue.parentId !== issue.id && ids.has(issue.parentId)) {
      const siblings = childrenByParent.get(issue.parentId) ?? [];
      siblings.push(issue);
      childrenByParent.set(issue.parentId, siblings);
    } else {
      roots.push(issue);
    }
  }
  const visited = new Set<string>();
  const toNode = (issue: TaskIssue, seen: ReadonlySet<string>): TaskIssueNode => {
    visited.add(issue.id);
    const nextSeen = new Set(seen).add(issue.id);
    return {
      issue,
      // 来源数据里的环（a→b→a）不能让渲染递归下去。
      children: (childrenByParent.get(issue.id) ?? [])
        .filter((child) => !nextSeen.has(child.id))
        .map((child) => toNode(child, nextSeen)),
    };
  };
  const nodes = roots.map((issue) => toNode(issue, new Set()));
  // 纯环里没有根，从根出发到不了：按来源顺序把剩下的当作根，保证每个 Issue 都显示。
  for (const issue of issues) {
    if (!visited.has(issue.id)) nodes.push(toNode(issue, new Set()));
  }
  return nodes;
}
