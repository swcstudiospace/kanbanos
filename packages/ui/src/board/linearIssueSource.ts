import { flattenLinearIssueNodes, LINEAR_ISSUE_QUERY, type TaskIssue } from "@kanbanos/shared";
import type { TaskIssueQuery, TaskIssueSource } from "@/board/taskIssueSource.js";
import { TrackerNotConfiguredError, type TrackerSourceDeps } from "@/board/trackers.js";

export const LINEAR_API_URL = "https://api.linear.app/graphql";

function hasGraphQlErrors(json: unknown): boolean {
  return (
    typeof json === "object" &&
    json !== null &&
    Array.isArray((json as { errors?: unknown }).errors) &&
    (json as { errors: unknown[] }).errors.length > 0
  );
}

/**
 * Linear 只读来源：按任务上关联的 Linear Issue 查 Issue 详情与两层子 Issue。
 * 只在任务有 Linear 关联时才发请求；没有 token 抛出 TrackerNotConfiguredError。
 * 不写回 Linear（单向读取），token 只进 Authorization 头，不进日志或错误信息。
 */
export function createLinearTaskIssueSource(deps: TrackerSourceDeps): TaskIssueSource {
  const fetchImpl = deps.fetchImpl ?? fetch;
  return {
    kind: "linear",
    async listIssues(task: TaskIssueQuery, signal: AbortSignal): Promise<readonly TaskIssue[]> {
      const linked = (task.linkedIssues ?? []).filter((issue) => issue.source === "linear");
      if (linked.length === 0) return [];
      const token = (await deps.getToken())?.trim();
      if (!token) throw new TrackerNotConfiguredError("linear");
      const issues: TaskIssue[] = [];
      for (const link of linked) {
        const id = link.identifier ?? link.id;
        const response = await fetchImpl(LINEAR_API_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: token },
          body: JSON.stringify({ query: LINEAR_ISSUE_QUERY, variables: { id } }),
          signal,
        });
        if (!response.ok) throw new Error(`Linear request failed with status ${response.status}`);
        const json: unknown = await response.json();
        const mapped = flattenLinearIssueNodes(json);
        if (mapped.length === 0 && hasGraphQlErrors(json)) {
          throw new Error("Linear query returned an error");
        }
        issues.push(...mapped);
      }
      return issues;
    },
  };
}
