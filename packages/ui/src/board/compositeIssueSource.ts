import type { TaskIssue } from "@kanbanos/shared";
import type { TaskIssueQuery, TaskIssueSource } from "@/board/taskIssueSource.js";
import { TrackerNotConfiguredError } from "@/board/trackers.js";

/**
 * 把 Linear / Notion 等来源合成一个 TaskIssueSource。各来源只看任务上属于它们的关联，
 * 没有关联的来源不发请求。任一来源报告缺少凭据时整体报未配置（不静默少一部分 Issue），
 * 其余错误按错误处理。
 */
export function createCompositeTaskIssueSource(
  sources: readonly TaskIssueSource[],
): TaskIssueSource {
  return {
    kind: "composite",
    async listIssues(task: TaskIssueQuery, signal: AbortSignal): Promise<readonly TaskIssue[]> {
      const results = await Promise.allSettled(
        sources.map((source) => source.listIssues(task, signal)),
      );
      const failures = results.filter(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      const notConfigured = failures.find(
        (failure) => failure.reason instanceof TrackerNotConfiguredError,
      );
      if (notConfigured) throw notConfigured.reason;
      if (failures.length > 0) throw failures[0]!.reason;
      return results.flatMap((result) =>
        result.status === "fulfilled" ? result.value : ([] as readonly TaskIssue[]),
      );
    },
  };
}
