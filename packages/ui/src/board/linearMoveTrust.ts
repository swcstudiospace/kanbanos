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
 * 挂载时信任已持久化的规范化映射：值已由 normalize 清洗（只认可移动列、
 * trim 非空、默认名大小写变体丢弃），跨列同名冲突由 planLinearColumnMove
 * 以 state-conflict 拒绝。先前永不信任落盘值会让上一会话保存的映射在重开
 * 窗口后只显示在草稿里、实际移动却回退默认列（F-6）。
 */
export function initialTrustedOverrides(
  persisted?: LinearColumnStateOverrides,
): LinearColumnStateOverrides {
  return normalizeLinearColumnStateOverrides(persisted ?? {});
}

/**
 * 外部 prop 变化后的可信值：即新持久化值的规范化结果（换 scope 亦然，
 * 新 scope 未保存映射时自然回退默认）。未保存草稿只存在于草稿 state、
 * 不进 trusted，故脏草稿期间采纳落盘值不会把半截输入用于移动（F-6）。
 */
export function trustedOverridesAfterExternalChange(params: {
  scopeChanged: boolean;
  dirty: boolean;
  persisted: LinearColumnStateOverrides | undefined;
  currentTrusted: LinearColumnStateOverrides;
}): LinearColumnStateOverrides {
  void params.scopeChanged;
  void params.dirty;
  void params.currentTrusted;
  return normalizeLinearColumnStateOverrides(params.persisted ?? {});
}

/**
 * 保存成功后的可信值：仅编辑过的列取本次保存值（清掉则移除）；未编辑列
 * 只保留先前可信基底（本窗口已编辑保存过的值），草稿中源自已持久化 prop
 * 的未编辑种子条目一律丢弃，不得借一次无关列的保存重新确认被污染的值（F-1）。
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
  for (const column of MOVABLE_LINEAR_COLUMNS) {
    if (!edited.has(column)) continue;
    const value = normalizedSaved[column];
    if (value !== undefined) trusted[column] = value;
    else delete trusted[column];
  }
  return normalizeLinearColumnStateOverrides(trusted);
}

/**
 * 保存时真正落盘的覆盖：仅编辑列取草稿值（清掉则移除该列），未编辑列
 * 只保留先前可信基底；未编辑种子条目随本次保存从 localStorage 丢弃。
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
