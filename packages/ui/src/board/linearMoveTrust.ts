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
 * 挂载时不可信已持久化覆盖：prop 源自 localStorage，可被共享画像/扩展污染
 * （如 done='Duplicate' 这类非默认真实状态名，plan 的跨列冲突拦不住），
 * 故仅进草稿供查看，绝不直接成为移动依据——须在本窗口内逐列编辑并保存后才可信。
 */
export function initialTrustedOverrides(
  _persisted: LinearColumnStateOverrides | undefined,
): LinearColumnStateOverrides {
  return {};
}

/**
 * 外部 prop 变化后不采纳新的已持久化值（另一窗口/标签页或 workspace 切换带来的
 * 污染值不得静默成为移动依据）：同 scope 保留当前可信值，scope 变更则重置为空。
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
 * 保存成功后仅逐列授权的列可信：本窗口内编辑过的列取本次保存值（清掉则移除），
 * 其余列保留先前已可信值——未编辑的已持久化列（仅种子进草稿）不因一次无关保存被洗白。
 * 未提供编辑列集合时不新增任何信任（fail-closed）。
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
  if (!editedColumns) return normalizeLinearColumnStateOverrides(trusted);
  const edited = new Set(editedColumns);
  for (const column of MOVABLE_LINEAR_COLUMNS) {
    if (!edited.has(column)) continue;
    const value = normalizedSaved[column];
    if (value !== undefined) trusted[column] = value;
    else delete trusted[column];
  }
  return normalizeLinearColumnStateOverrides(trusted);
}

/**
 * 保存时真正落盘的覆盖：仅本窗口编辑列合并到先前可信基底（清掉则移除该列），
 * 未编辑的种子已持久化条目直接丢弃——不因一次无关保存被写回 localStorage
 * 重新确认（可能被污染的值如 done='Duplicate' 不得靠保存续命）。
 * 与 trustedOverridesAfterSave 同算法：落盘值即保存后可信值。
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

export function shouldSaveMappingOnKey(key: string): boolean {
  return key === "Enter";
}
