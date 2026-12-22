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
 * 挂载时已持久化覆盖即用户的已保存偏好（localStorage，读取时已 normalize）：
 * 直接成为可信移动依据，否则重载后草稿显示的已保存映射永不生效（F-11）。
 */
export function initialTrustedOverrides(
  persisted: LinearColumnStateOverrides | undefined,
): LinearColumnStateOverrides {
  return normalizeLinearColumnStateOverrides(persisted ?? {});
}

/**
 * 外部 prop 变化后的可信值：换 scope 采纳新 scope 的已持久化值；同 scope 且
 * 草稿不脏时同步采纳（与草稿重置为 persisted 一致）；草稿脏时保留当前可信值，
 * 不冲掉正在编辑的列所依据的映射。
 */
export function trustedOverridesAfterExternalChange(params: {
  scopeChanged: boolean;
  dirty: boolean;
  persisted: LinearColumnStateOverrides | undefined;
  currentTrusted: LinearColumnStateOverrides;
}): LinearColumnStateOverrides {
  if (params.scopeChanged || !params.dirty) {
    return normalizeLinearColumnStateOverrides(params.persisted ?? {});
  }
  return normalizeLinearColumnStateOverrides(params.currentTrusted);
}

/**
 * 保存成功后的可信值：编辑过的列取本次保存值（清掉则移除）；未编辑列保留
 * 草稿中的种子条目（源自已持久化映射），先前可信基底中草稿未提及的列保留。
 * 未提供编辑列集合时按整份已保存草稿应用（不删除任何列）。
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
    for (const column of MOVABLE_LINEAR_COLUMNS) {
      const value = normalizedSaved[column];
      if (value !== undefined) trusted[column] = value;
    }
    return normalizeLinearColumnStateOverrides(trusted);
  }
  const edited = new Set(editedColumns);
  for (const column of MOVABLE_LINEAR_COLUMNS) {
    const value = normalizedSaved[column];
    if (edited.has(column)) {
      if (value !== undefined) trusted[column] = value;
      else delete trusted[column];
    } else if (value !== undefined) {
      // 未编辑的种子条目原样保留，未重新编辑每列直接保存不得删掉已保存映射（F-11）。
      trusted[column] = value;
    }
  }
  return normalizeLinearColumnStateOverrides(trusted);
}

/**
 * 保存时真正落盘的覆盖：编辑列取草稿值（清掉则移除该列），未编辑列保留
 * 草稿种子条目，故不重编辑直接点保存不会把已保存映射从 localStorage 删掉（F-11）。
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
