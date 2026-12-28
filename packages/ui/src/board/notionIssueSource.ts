import { flattenNotionChildPages, mapNotionPage, type TaskIssue } from "@kanbanos/shared";
import type { TaskIssueQuery, TaskIssueSource } from "./taskIssueSource.js";
import { TrackerNotConfiguredError, type TrackerSourceDeps } from "./trackers.js";

export const NOTION_API_URL = "https://api.notion.com/v1";
export const NOTION_API_VERSION = "2022-06-28";

/**
 * Notion 读取来源（写回见 notionIssueMove.ts）：给任务上关联的 Notion 页面取标题/状态，并把页面的 child_page 块当作子 Issue。
 * 只在任务有 Notion 关联时才发请求；没有 token 抛出 TrackerNotConfiguredError。
 * token 只进 Authorization 头，不进日志或错误信息。
 */
export function createNotionTaskIssueSource(deps: TrackerSourceDeps): TaskIssueSource {
  const fetchImpl = deps.fetchImpl ?? fetch;
  return {
    kind: "notion",
    async listIssues(task: TaskIssueQuery, signal: AbortSignal): Promise<readonly TaskIssue[]> {
      const linked = (task.linkedIssues ?? []).filter((issue) => issue.source === "notion");
      if (linked.length === 0) return [];
      const token = (await deps.getToken())?.trim();
      if (!token) throw new TrackerNotConfiguredError("notion");
      const headers = {
        Authorization: `Bearer ${token}`,
        "Notion-Version": NOTION_API_VERSION,
      };
      const issues: TaskIssue[] = [];
      for (const link of linked) {
        const pageResponse = await fetchImpl(
          `${NOTION_API_URL}/pages/${encodeURIComponent(link.id)}`,
          { headers, signal },
        );
        if (!pageResponse.ok) {
          throw new Error(`Notion request failed with status ${pageResponse.status}`);
        }
        const page = mapNotionPage(await pageResponse.json());
        if (page === null) continue;
        issues.push(page);
        const childrenResponse = await fetchImpl(
          `${NOTION_API_URL}/blocks/${encodeURIComponent(link.id)}/children?page_size=100`,
          { headers, signal },
        );
        if (!childrenResponse.ok) {
          throw new Error(`Notion request failed with status ${childrenResponse.status}`);
        }
        issues.push(...flattenNotionChildPages(await childrenResponse.json(), page.id));
      }
      return issues;
    },
  };
}
