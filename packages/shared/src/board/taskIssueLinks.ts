// 任务与外部跟踪器 Issue 的关联：纯粹的数据规则，供任务索引仓库与任务窗口共用。
// owner 裁定（2026-12-19）：关联存在 task 上；子 Issue 来自跟踪器的父子链接，不在这里存。
import type { KanbanOSTaskLinkedIssue } from "../kanbanos-task-types-core.js";

const LINEAR_IDENTIFIER = /^[A-Za-z][A-Za-z0-9]{0,9}-\d+$/;
const NOTION_ID_CHARS = /^[0-9a-fA-F]{32}$/;
const NOTION_UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** 去重（source+id），保留首次出现的顺序；空列表即清空。 */
export function normalizeLinkedIssues(
  issues: readonly KanbanOSTaskLinkedIssue[],
): KanbanOSTaskLinkedIssue[] {
  const seen = new Set<string>();
  const result: KanbanOSTaskLinkedIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.source}:${issue.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(issue);
  }
  return result;
}

function notionIdFromUuid(raw: string): string | undefined {
  if (NOTION_ID_CHARS.test(raw)) {
    const lower = raw.toLowerCase();
    return `${lower.slice(0, 8)}-${lower.slice(8, 12)}-${lower.slice(12, 16)}-${lower.slice(16, 20)}-${lower.slice(20)}`;
  }
  if (NOTION_UUID.test(raw)) return raw.toLowerCase();
  return undefined;
}

/**
 * 解析用户在任务窗口输入的 Issue 链接。
 * Linear：issue identifier（如 SPE-52307）或 https://linear.app/<workspace>/issue/<IDENT>/… 链接。
 * Notion：32 位 page id、UUID，或 notion.so / notion.site 页面链接里的 page id。
 * 无法解析或属于别的系统时返回 null。
 */
export function parseLinkedIssueInput(
  source: KanbanOSTaskLinkedIssue["source"],
  input: string,
): KanbanOSTaskLinkedIssue | null {
  const text = input.trim();
  if (text === "") return null;
  const isUrl = /^https?:\/\//i.test(text);
  let parsedUrl: URL | undefined;
  if (isUrl) {
    try {
      parsedUrl = new URL(text);
    } catch {
      return null;
    }
  }

  if (source === "linear") {
    if (parsedUrl) {
      const host = parsedUrl.hostname.toLowerCase();
      if (host !== "linear.app" && !host.endsWith(".linear.app")) return null;
      const segments = parsedUrl.pathname.split("/").filter(Boolean);
      const issueIndex = segments.indexOf("issue");
      const identifier = issueIndex >= 0 ? segments[issueIndex + 1] : undefined;
      if (!identifier || !LINEAR_IDENTIFIER.test(identifier)) return null;
      const normalized = identifier.toUpperCase();
      const url = `${parsedUrl.origin}${parsedUrl.pathname}`;
      return { source: "linear", id: normalized, identifier: normalized, url };
    }
    if (!LINEAR_IDENTIFIER.test(text)) return null;
    const identifier = text.toUpperCase();
    return { source: "linear", id: identifier, identifier };
  }

  if (parsedUrl) {
    const host = parsedUrl.hostname.toLowerCase();
    if (
      host !== "notion.so" &&
      !host.endsWith(".notion.so") &&
      host !== "notion.site" &&
      !host.endsWith(".notion.site")
    ) {
      return null;
    }
    const segments = parsedUrl.pathname.split("/").filter(Boolean);
    const last = segments[segments.length - 1] ?? "";
    const match = last.match(/[0-9a-fA-F]{32}/);
    const id = match ? notionIdFromUuid(match[0]) : undefined;
    if (!id) return null;
    const url = `${parsedUrl.origin}${parsedUrl.pathname}`;
    return { source: "notion", id, url };
  }
  const id = notionIdFromUuid(text);
  return id ? { source: "notion", id } : null;
}
