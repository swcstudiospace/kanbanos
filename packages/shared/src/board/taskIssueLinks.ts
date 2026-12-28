// 任务与外部跟踪器 Issue 的关联：纯粹的数据规则，供任务索引仓库与任务窗口共用。
// owner 裁定（2026-12-19）：关联存在 task 上；子 Issue 来自跟踪器的父子链接，不在这里存。
import type { KanbanOSTaskLinkedIssue } from "../kanbanos-task-types-core.js";
import type { BoardColumnId } from "./deriveBoardColumns.js";

const LINEAR_IDENTIFIER = /^[A-Za-z][A-Za-z0-9]{0,9}-\d+$/;
const NOTION_ID_CHARS = /^[0-9a-fA-F]{32}$/;
const NOTION_UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** 单个任务的关联上限，与 app control `SetSessionLinkedIssues` 的 `.max(50)` 一致。 */
export const MAX_TASK_LINKED_ISSUES = 50;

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
 * Notion：32 位 page id、UUID，或 notion.so / notion.site / app.notion.com 页面链接里的 page id；
 * 侧边预览链接以 `?p=<pageId>` 为准，不带 p 的数据库视图链接（`?v=`）不是页面。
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
      host !== "app.notion.com" &&
      !host.endsWith(".notion.so") &&
      host !== "notion.site" &&
      !host.endsWith(".notion.site")
    ) {
      return null;
    }
    // Bugfix：侧边预览链接的路径段是数据库 id，页面 id 在 `p` 参数里；只读路径会关联到数据库，
    // 之后每次移动都在 GET /pages 上失败，连同任务的 Linear Issue 也移不动。
    const peek = parsedUrl.searchParams.get("p");
    if (peek !== null) {
      const id = notionIdFromUuid(peek);
      if (!id) return null;
      return { source: "notion", id, url: `${parsedUrl.origin}/${id.replaceAll("-", "")}` };
    }
    if (parsedUrl.searchParams.has("v")) return null;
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

/** Linear GraphQL：一个 Issue 及其两层子 Issue（子 Issue 只从跟踪器的父子链接来）。 */
export const LINEAR_ISSUE_QUERY = `query LinkedIssue($id: String!) {
  issue(id: $id) {
    id
    identifier
    title
    url
    state { name }
    children(first: 50) {
      nodes {
        id
        identifier
        title
        url
        state { name }
        children(first: 50) {
          nodes { id identifier title url state { name } }
        }
      }
    }
  }
}`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function linearNodeToIssue(node: Record<string, unknown>, parentId?: string): TaskIssue | null {
  if (typeof node.id !== "string" || node.id === "") return null;
  const identifier =
    typeof node.identifier === "string" && node.identifier !== "" ? node.identifier : node.id;
  const title = typeof node.title === "string" ? node.title : "";
  const state = isRecord(node.state) && typeof node.state.name === "string" ? node.state.name : "";
  const url = typeof node.url === "string" && node.url !== "" ? node.url : undefined;
  return {
    id: node.id,
    identifier,
    title,
    state,
    ...(url ? { url } : {}),
    ...(parentId ? { parentId } : {}),
  };
}

/** 把 Linear 的 issue JSON 摊平成 TaskIssue 列表（父在前，子带 parentId）。无法识别的结构返回空列表。 */
export function flattenLinearIssueNodes(data: unknown): TaskIssue[] {
  const payload = isRecord(data) && isRecord(data.data) ? data.data : undefined;
  const root = payload !== undefined ? payload.issue : undefined;
  if (!isRecord(root)) return [];
  const result: TaskIssue[] = [];
  const visit = (node: unknown, parentId?: string): void => {
    if (!isRecord(node)) return;
    const issue = linearNodeToIssue(node, parentId);
    if (issue === null) return;
    result.push(issue);
    const children =
      isRecord(node.children) && Array.isArray(node.children.nodes) ? node.children.nodes : [];
    for (const child of children) visit(child, issue.id);
  };
  visit(root);
  return result;
}

/** Notion 页面标题：properties 里第一个 type=="title" 的属性，拼接 plain_text。 */
function notionTitle(properties: Record<string, unknown>): string {
  for (const property of Object.values(properties)) {
    if (!isRecord(property) || property.type !== "title" || !Array.isArray(property.title))
      continue;
    const text = property.title
      .map((part) => (isRecord(part) && typeof part.plain_text === "string" ? part.plain_text : ""))
      .join("");
    if (text !== "") return text;
  }
  return "";
}

const NOTION_STATE_KEYS = ["Status", "State", "status", "state"] as const;

/** Notion 状态：名为 Status 或 State 的 status/select 属性。 */
function notionState(properties: Record<string, unknown>): string {
  for (const key of NOTION_STATE_KEYS) {
    const property = properties[key];
    if (!isRecord(property)) continue;
    if (isRecord(property.status) && typeof property.status.name === "string")
      return property.status.name;
    if (isRecord(property.select) && typeof property.select.name === "string")
      return property.select.name;
  }
  return "";
}

/** 把一个 Notion page 响应映射成 TaskIssue；结构不对返回 null。 */
export function mapNotionPage(payload: unknown): TaskIssue | null {
  if (!isRecord(payload) || typeof payload.id !== "string" || payload.id === "") return null;
  const properties = isRecord(payload.properties) ? payload.properties : {};
  const title = notionTitle(properties);
  const url = typeof payload.url === "string" && payload.url !== "" ? payload.url : undefined;
  return {
    id: payload.id,
    identifier: payload.id,
    title,
    state: notionState(properties),
    ...(url ? { url } : {}),
  };
}

/** 把 GET /blocks/{id}/children 响应里的 child_page 块映射为子 Issue（parentId 指向父页面）。 */
export function flattenNotionChildPages(payload: unknown, parentId: string): TaskIssue[] {
  const results = isRecord(payload) && Array.isArray(payload.results) ? payload.results : [];
  const children: TaskIssue[] = [];
  for (const block of results) {
    if (!isRecord(block) || block.type !== "child_page" || !isRecord(block.child_page)) continue;
    if (typeof block.id !== "string" || block.id === "") continue;
    const title = typeof block.child_page.title === "string" ? block.child_page.title : "";
    children.push({ id: block.id, identifier: block.id, title, state: "", parentId });
  }
  return children;
}

/** 看板列 → Linear 工作流状态名（owner 裁定 2026-12-19：全映射；unclassified 不可移动）。 */
export const LINEAR_COLUMN_STATE: Readonly<Record<Exclude<BoardColumnId, "unclassified">, string>> =
  {
    failed: "Canceled",
    blocked: "Blocked",
    running: "In Progress",
    done: "Done",
    backlog: "Backlog",
  };

/** 用户可覆盖的「看板列 → Linear 状态名」映射（仅可移动列；未列出用 LINEAR_COLUMN_STATE 默认）。 */
export type LinearColumnStateOverrides = Partial<
  Record<Exclude<BoardColumnId, "unclassified">, string>
>;

const MOVABLE_LINEAR_COLUMNS: readonly Exclude<BoardColumnId, "unclassified">[] = [
  "failed",
  "blocked",
  "running",
  "done",
  "backlog",
];

/**
 * 清洗任意输入为合法覆盖表：只认可移动列、字符串值 trim 非空；其余（未知键/空值/非字符串）一律丢弃。
 * 与本列默认名仅大小写不同的值视同未覆盖，不落冗余覆盖（F-5/F-25）：生效名即列默认名，
 * 大小写变体不会成为目标状态名，避免存下的映射与默认大小写不一致。
 */
/** Canonical comparison key for Linear state names (F-14/F-23): NFC-normalized,
 * trimmed, lowercased, with internal whitespace runs collapsed to one ASCII
 * space (\s includes NBSP and other Unicode spaces) — so "In Progress",
 * "In  Progress" and "In\u00A0Progress" share one key everywhere this key is
 * used (normalization, conflict detection, and pickLinearStateId). Display
 * values stay untouched. */
const linearStateNameKey = (value: string): string =>
  value.normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");

/** Conflict key (F-2/F-5): same canonical key — \s includes NBSP and other
 * Unicode spaces, so collapsing here and in pickLinearStateId (which uses
 * linearStateNameKey) keeps plan-time conflict detection and move-time
 * matching consistent for e.g. 'In\u00A0Progress' vs 'In Progress'. */
const linearStateNameConflictKey = linearStateNameKey;

export function normalizeLinearColumnStateOverrides(input: unknown): LinearColumnStateOverrides {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return {};
  const record = input as Record<string, unknown>;
  const overrides: LinearColumnStateOverrides = {};
  for (const column of MOVABLE_LINEAR_COLUMNS) {
    const value = record[column];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed === "") continue;
    // Reject control characters (incl. embedded newlines/tabs/DEL/C1) and
    // implausibly long names (F-14): they round-trip through storage JSON
    // into the target-state label/log and can never match a real Linear
    // state via pickLinearStateId's trim+lowercase comparison anyway.
    if (/[\u0000-\u001F\u007F-\u009F]/.test(trimmed)) continue;
    if (trimmed.length > 100) continue;
    if (linearStateNameKey(trimmed) === linearStateNameKey(LINEAR_COLUMN_STATE[column])) continue;
    overrides[column] = trimmed;
  }
  return overrides;
}

export type LinearMoveRejection = "no-linear-link" | "column-not-mappable" | "state-conflict";

export type LinearMovePlan =
  | { readonly ok: true; readonly issueRefs: readonly string[]; readonly targetState: string }
  | { readonly ok: false; readonly reason: LinearMoveRejection };

/**
 * 看板列移动 → Linear 目标状态。没有 Linear 关联或列没有映射时（含 unclassified）判为非法移动：
 * 调用方必须拒绝并什么都不写。
 * 覆盖表默认不生效：只有调用方显式传 `{ allowColumnStateOverrides: true }` 才应用传入的
 * 覆盖（F-23 与 moveLinkedLinearIssues 同为 opt-in 安全默认），免得未审查的调用方把未信任的
 * 已存覆盖静默执行。任务窗口路径传 trusted 覆盖并显式启用；拖拽/键盘路径根本不传覆盖
 * （且 moveLinkedLinearIssues 未启用时不转发覆盖），一律按列默认规划。
 */
/** Invalid-but-intended raw override (F-25): present yet normalization would silently drop it. */
function isInvalidRawOverride(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "string") return true;
  const trimmed = value.trim();
  // F-1: a raw value blank only because trim removed control whitespace
  // (e.g. "\t", "\n") is invalid-but-intended, not an intentional clear
  // (spaces-only), so it fails closed instead of falling back to the default.
  if (trimmed === "") return /[\u0000-\u001F\u007F-\u009F]/.test(value);
  return trimmed.length > 100 || /[\u0000-\u001F\u007F-\u009F]/.test(trimmed);
}

export function planLinearColumnMove(
  column: BoardColumnId,
  linkedIssues: readonly KanbanOSTaskLinkedIssue[] = [],
  columnStateOverrides?: LinearColumnStateOverrides,
  options?: { readonly allowColumnStateOverrides?: boolean },
): LinearMovePlan {
  const linear = linkedIssues.filter((issue) => issue.source === "linear");
  if (linear.length === 0) return { ok: false, reason: "no-linear-link" };
  if (column === "unclassified") return { ok: false, reason: "column-not-mappable" };
  // F-25/F-24: fail closed on an invalid intended override for the TARGET
  // column only, instead of silently falling back to its column default
  // (wrong-target move). Invalid overrides for unrelated columns do not
  // block this move — consistently with the target-only conflict rule
  // below, backlog still moves on its default when only running is invalid.
  if (options?.allowColumnStateOverrides === true && columnStateOverrides) {
    const raw = columnStateOverrides as Record<string, unknown>;
    if (isInvalidRawOverride(raw[column])) return { ok: false, reason: "state-conflict" };
    // Fail closed on raw cross-column intent: the target's raw value (or
    // its column default when the raw value is absent/blank — an invalid
    // target raw already returned above) whose canonical key matches
    // another column's RAW intended key (or its default when it has no
    // raw value) is a conflict even when normalization would drop that
    // other raw value as a case variant of its own default. A valid
    // remap of the other column frees its default name (other raw key is
    // then the remapped name, no clash).
    const rawTarget = raw[column];
    const targetKey =
      typeof rawTarget === "string" && rawTarget.trim() !== ""
        ? linearStateNameConflictKey(rawTarget)
        : linearStateNameConflictKey(LINEAR_COLUMN_STATE[column]);
    for (const movable of MOVABLE_LINEAR_COLUMNS) {
      if (movable === column) continue;
      const otherRaw = raw[movable];
      // A VALID raw other-column value occupies its raw name. An invalid
      // raw value (>100/control/non-string) is dropped by normalization
      // to that column's default, so it occupies the DEFAULT name here
      // (the effective check below agrees). A raw case/NFC variant of
      // its own default is likewise dropped to the default, whose key
      // the variant shares, so both paths agree.
      const otherKey =
        typeof otherRaw === "string" && otherRaw.trim() !== "" && !isInvalidRawOverride(otherRaw)
          ? linearStateNameConflictKey(otherRaw)
          : linearStateNameConflictKey(LINEAR_COLUMN_STATE[movable]);
      if (otherKey === targetKey) return { ok: false, reason: "state-conflict" };
      // F-7: no symmetric invalid-other branch: an invalid other raw is
      // dropped to its own default above (and by the effective check), so
      // its raw intended name — even if it canonicalizes to the target —
      // never executes for this move. Blocking on that dropped intent
      // would enforce a global per-board conflict for issues whose team
      // workflow may have no such collision.
    }
  }
  const normalized =
    options?.allowColumnStateOverrides === true
      ? normalizeLinearColumnStateOverrides(columnStateOverrides)
      : {};
  const override = normalized[column];
  const targetState = override ?? LINEAR_COLUMN_STATE[column];
  // Only a clash involving the target column blocks this move: the target's
  // effective name (saved override or column default) must not equal any
  // other movable column's effective name (canonical-key equivalent, F-14). Two unrelated
  // non-target columns sharing a name (e.g. {done:'Shipped',
  // running:'SHIPPED'} while moving to backlog) do not block this move —
  // previously usable persisted mappings stay usable for unrelated columns
  // (F-24). A column remapped away frees its default name: failed→'Closed'
  // lets done→'Canceled' proceed (F-8).
  const targetEffective = linearStateNameConflictKey(targetState);
  for (const movable of MOVABLE_LINEAR_COLUMNS) {
    if (movable === column) continue;
    // No variant skip: a dropped case/NFC-variant raw value resolves to its
    // column default via `normalized[movable] ?? LINEAR_COLUMN_STATE[movable]`
    // below, so it still occupies that default name against the target.
    const effective = linearStateNameConflictKey(
      normalized[movable] ?? LINEAR_COLUMN_STATE[movable],
    );
    if (effective === targetEffective) return { ok: false, reason: "state-conflict" };
  }
  return {
    ok: true,
    issueRefs: linear.map((issue) => issue.identifier ?? issue.id),
    targetState,
  };
}

export interface LinearWorkflowState {
  readonly id: string;
  readonly name: string;
}

/** 在线性团队的 workflow states 里按名字（不区分大小写）找目标状态 id；找不到返回 null。
 * F-3: matching canonicalizes with the same linearStateNameKey as
 * normalization/conflict detection (NFC + trim + locale-independent
 * toLowerCase), so a saved override kept verbatim in NFD form matches an
 * NFC Linear state instead of failing closed as state-not-available.
 * Lowercasing is locale-independent toLowerCase (same key family as conflict
 * detection): toLocaleLowerCase in tr-TR maps "In Progress" to
 * "ın progress", which would never match a "in progress" target. */
export function pickLinearStateId(
  states: readonly LinearWorkflowState[],
  targetName: string,
): string | null {
  // F-6: exact key first (NFC + trim + case-fold, internal whitespace
  // preserved) so whitespace-variant states (NBSP vs space, double space)
  // pick the intended one; canonical collapsed key only as fallback.
  const exactKey = (value: string): string => value.normalize("NFC").trim().toLowerCase();
  const wantedExact = exactKey(targetName);
  const exact = states.find((state) => exactKey(state.name) === wantedExact);
  if (exact) return exact.id;
  const wanted = linearStateNameKey(targetName);
  const match = states.find((state) => linearStateNameKey(state.name) === wanted);
  return match ? match.id : null;
}

export interface TaskIssueStateGroup {
  /** 原始 state 名；空字符串表示来源没有给状态（界面自行展示）。 */
  readonly state: string;
  readonly issues: readonly TaskIssue[];
}

/** 按 state 分组（保持首次出现顺序），用于任务窗口的 GSD phase 状态镜像。 */
export function groupTaskIssuesByState(issues: readonly TaskIssue[]): TaskIssueStateGroup[] {
  const groups = new Map<string, TaskIssue[]>();
  for (const issue of issues) {
    const siblings = groups.get(issue.state) ?? [];
    siblings.push(issue);
    groups.set(issue.state, siblings);
  }
  return [...groups.entries()].map(([state, grouped]) => ({ state, issues: grouped }));
}

/**
 * 看板列 → Notion 状态/选项名候选（按顺序取第一个存在的）。Notion 默认状态是
 * "Not started / In progress / Done"，所以 backlog 兼认 "Not started"。
 * Linear 的自定义映射不作用于 Notion。
 */
export const NOTION_COLUMN_STATE: Readonly<
  Record<Exclude<BoardColumnId, "unclassified">, readonly string[]>
> = {
  failed: ["Canceled", "Cancelled"],
  blocked: ["Blocked"],
  running: ["In Progress"],
  done: ["Done"],
  backlog: ["Backlog", "Not started"],
};

export type NotionMovePlan =
  | {
      readonly ok: true;
      readonly pageIds: readonly string[];
      readonly targetStates: readonly string[];
    }
  | { readonly ok: false; readonly reason: "no-notion-link" | "column-not-mappable" };

/** 看板列移动 → Notion 目标状态名。没有 Notion 关联或列不可映射时判为非法移动，什么都不写。 */
export function planNotionColumnMove(
  column: BoardColumnId,
  linkedIssues: readonly KanbanOSTaskLinkedIssue[] = [],
): NotionMovePlan {
  const pageIds = linkedIssues
    .filter((issue) => issue.source === "notion")
    .map((issue) => issue.id);
  if (pageIds.length === 0) return { ok: false, reason: "no-notion-link" };
  if (column === "unclassified") return { ok: false, reason: "column-not-mappable" };
  return { ok: true, pageIds, targetStates: NOTION_COLUMN_STATE[column] };
}

export interface NotionStateProperty {
  readonly key: string;
  readonly type: "status" | "select";
  /** 可选项定义在父数据库的 schema 上，页面响应里只有当前值。 */
  readonly databaseId: string;
}

/** 在 GET /pages/{id} 响应里找可写的 Status/State 属性；页面不在数据库里或没有该属性返回 null。 */
export function findNotionStateProperty(page: unknown): NotionStateProperty | null {
  if (!isRecord(page) || !isRecord(page.properties) || !isRecord(page.parent)) return null;
  const databaseId = page.parent.database_id;
  if (typeof databaseId !== "string" || databaseId === "") return null;
  for (const key of NOTION_STATE_KEYS) {
    const property = page.properties[key];
    if (!isRecord(property)) continue;
    if (property.type === "status" || property.type === "select")
      return { key, type: property.type, databaseId };
  }
  return null;
}

/**
 * 在 GET /databases/{id} 的 schema 里找目标选项的原名（匹配规则同 Linear）。找不到返回 null：
 * select 属性写入未知名字时 Notion 会静默新建选项，所以必须先校验。
 */
export function pickNotionStateName(
  database: unknown,
  property: NotionStateProperty,
  targetStates: readonly string[],
): string | null {
  const properties = isRecord(database) && isRecord(database.properties) ? database.properties : {};
  const schema = properties[property.key];
  const config = isRecord(schema) ? schema[property.type] : undefined;
  const options = isRecord(config) && Array.isArray(config.options) ? config.options : [];
  const states: LinearWorkflowState[] = [];
  for (const option of options) {
    if (isRecord(option) && typeof option.name === "string")
      states.push({ id: option.name, name: option.name });
  }
  for (const target of targetStates) {
    const name = pickLinearStateId(states, target);
    if (name !== null) return name;
  }
  return null;
}
