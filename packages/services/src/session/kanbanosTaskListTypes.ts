import type { WorkspacePurpose, KanbanOSTaskMeta } from "@kanbanos/shared";

export type KanbanOSTaskListKind = "pinned" | "archived" | "timeline" | "active";
export type KanbanOSTaskListSortBy = "created" | "updated";

export interface KanbanOSTaskListWorkspaceScope {
  workspacePath: string;
  workspaceIdentity?: string;
  workspacePurpose?: WorkspacePurpose;
}

export interface KanbanOSTaskListQuery {
  kind: KanbanOSTaskListKind | "all";
  /** host 由存储 owner 确定全部范围，不接受 UI 已打开工作区作为历史目录。 */
  workspaceScopes: KanbanOSTaskListWorkspaceScope[] | "host";
  sortBy: KanbanOSTaskListSortBy;
  search?: string;
  limit?: number;
  /** 只返回这些会话（例如分享管理按来源会话 ID 解析跳转目标）；空数组返回空结果。 */
  taskIds?: readonly string[];
}

export type KanbanOSTaskListItem = KanbanOSTaskMeta & {
  searchSnippet?: string;
  searchSnippets?: string[];
};

export interface KanbanOSTaskListResult {
  items: KanbanOSTaskListItem[];
  total: number;
  hasMore: boolean;
}

export interface KanbanOSWorkspaceEventSubscriptionParams {
  workspacePath: string;
  workspaceIdentity?: string;
}
