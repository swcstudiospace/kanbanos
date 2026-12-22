import {
  LINEAR_COLUMN_STATE,
  normalizeLinearColumnStateOverrides,
  type BoardColumnId,
  type LinearColumnStateOverrides,
} from "@kanbanos/shared";

export const MOVABLE_LINEAR_COLUMNS: readonly Exclude<BoardColumnId, "unclassified">[] = [
  "backlog",
  "running",
  "blocked",
  "done",
  "failed",
];

/** 草稿 → 规范化覆盖：空/默认名（含大小写变体）视为未覆盖。 */
export function overridesFromDraft(
  draft: Readonly<Record<string, string>>,
): LinearColumnStateOverrides {
  const next: Record<string, string> = {};
  for (const column of MOVABLE_LINEAR_COLUMNS) {
    const value = (draft[column] ?? "").trim();
    if (
      value !== "" &&
      value.toLowerCase() !== LINEAR_COLUMN_STATE[column].toLowerCase()
    )
      next[column] = value;
  }
  return normalizeLinearColumnStateOverrides(next);
}

/**
 * 挂载不信任已持久化映射（fail-closed，F-7）：normalize 只校验形状，任意
 * 非空字符串（如污染写入的 {done:'Duplicate'}）都能通过，与上一会话用户
 * 在窗口内显式保存的值无法靠取值区分。落盘值只作草稿种子显示，只有本会话
 * 内在窗口里编辑+保存（trustedOverridesAfterSave）才进可信映射。
 */
export function initialTrustedOverrides(
  persisted?: LinearColumnStateOverrides,
): LinearColumnStateOverrides {
  void persisted;
  return {};
}

/**
 * 外部 prop 变化不采纳落盘值为可信值（F-7），但也不得清掉本会话已保存的
 * 可信映射（F-17）：未换 scope 时原样保留 currentTrusted（后续保存仍以它
 * 为基底，未编辑列不会被外部变化静默丢弃）；换 scope 则旧 scope 的信任
 * 一律丢弃，新 scope 的落盘值只作草稿种子，须显式保存才确立（F-7）。
 * 外部写入/被污染的持久化值只能更新草稿种子供用户查看与清除，不得直接用于移动。
 */
export function trustedOverridesAfterExternalChange(params: {
  scopeChanged: boolean;
  dirty: boolean;
  persisted: LinearColumnStateOverrides | undefined;
  currentTrusted: LinearColumnStateOverrides;
}): LinearColumnStateOverrides {
  if (params.scopeChanged) return {};
  return normalizeLinearColumnStateOverrides(params.currentTrusted);
}

/**
 * 保存成功后的可信值：仅编辑过的列取本次保存值（清掉则移除）；未编辑列
 * 只保留先前可信基底（本窗口已编辑保存过的值），草稿中源自已持久化 prop
 * 的未编辑种子条目一律丢弃，不得借一次无关列的保存重新确认被污染的值（F-1）。
 * 无编辑保存（editedColumns 为空集）是例外：用户在窗口里看到草稿后显式点
 * 保存即确认它，故合并可信基底+草稿种子原样落盘，不删持久化映射（F-16）。
 * 未提供编辑列集合时无从证明任何列在本窗口被编辑过，按 fail-closed
 * 只保留先前可信基底，不采纳整份草稿。
 */
export function trustedOverridesAfterSave(
  saved: LinearColumnStateOverrides,
  editedColumns?: Iterable<string>,
  currentTrusted: LinearColumnStateOverrides = {},
): LinearColumnStateOverrides {
  const normalizedSaved = normalizeLinearColumnStateOverrides(saved);
  const trusted: Record<string, string> = {
    ...normalizeLinearColumnStateOverrides(currentTrusted),
  };
  if (!editedColumns) {
    // 无编辑列信息时无从证明任何列在本窗口被编辑过：只保留先前可信基底，
    // 绝不采纳整份 saved 草稿（fail-closed，与上方 docstring 一致）。
    return normalizeLinearColumnStateOverrides(currentTrusted);
  }
  const edited = new Set(editedColumns);
  if (edited.size === 0) {
    // 无编辑保存即显式确认当前草稿：保留持久化种子（合并可信基底），
    // 不得误删 workspace 映射（F-16）。
    return normalizeLinearColumnStateOverrides({ ...trusted, ...normalizedSaved });
  }
  for (const column of MOVABLE_LINEAR_COLUMNS) {
    if (!edited.has(column)) continue;
    const value = normalizedSaved[column];
    if (value !== undefined) trusted[column] = value;
    else delete trusted[column];
  }
  return normalizeLinearColumnStateOverrides(trusted);
}

/**
 * 保存时真正落盘的覆盖：有编辑时仅编辑列取草稿值（清掉则移除该列），
 * 未编辑列只保留先前可信基底，未编辑种子条目随本次保存从 localStorage 丢弃；
 * 无编辑保存则确认并保留草稿种子（即持久化映射），不再误删 workspace 键（F-16）。
 * 与 trustedOverridesAfterSave 同算法：落盘值即保存后可信值（F-1）。
 */
export function persistedOverridesAfterSave(
  draft: Readonly<Record<string, string>>,
  editedColumns?: Iterable<string>,
  currentTrusted: LinearColumnStateOverrides = {},
): LinearColumnStateOverrides {
  return trustedOverridesAfterSave(overridesFromDraft(draft), editedColumns, currentTrusted);
}

/**
 * 外部 prop 变化时编辑列集合的去留：仅当草稿实际被重置（换 scope 或本来就
 * 不脏）才清空；脏草稿被保留时必须同步保留已编辑列，否则后续保存会把
 * 外部变化前做的编辑从 persistedOverridesAfterSave 中丢掉还报已保存。
 */
export function editedColumnsAfterExternalChange(params: {
  scopeChanged: boolean;
  dirty: boolean;
  editedColumns: Iterable<string>;
}): Set<string> {
  if (params.scopeChanged || !params.dirty) return new Set();
  return new Set(params.editedColumns);
}

/** 规范序列化：先 normalize（shared 固定列序）再按同一列序建对象，JSON.stringify 比较与键序无关。 */
export function serializeLinearColumnStateOverrides(
  overrides: LinearColumnStateOverrides | undefined,
): string {
  const normalized = normalizeLinearColumnStateOverrides(overrides ?? {});
  const canonical: Record<string, string> = {};
  for (const column of ["failed", "blocked", "running", "done", "backlog"] as const) {
    const value = normalized[column];
    if (value !== undefined) canonical[column] = value;
  }
  return JSON.stringify(canonical);
}

export function shouldSaveMappingOnKey(
  key: string,
  opts?: { readonly isComposing?: boolean; readonly keyCode?: number },
): boolean {
  // IME 组词中按 Enter 确认候选（keyCode 229）不得触发保存（F-7）。
  if (opts?.isComposing || opts?.keyCode === 229) return false;
  return key === "Enter";
}
