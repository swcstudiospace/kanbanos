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
 * 挂载即采信已持久化映射（规范化后）：落盘值只能由任务窗口内显式保存写入，
 * 重挂载后须继续生效，否则已保存映射在重开窗口时形同不存在、目标展示与
 * move() 都回退列默认，无编辑保存还会把已存映射删掉（F-6）。
 */
export function initialTrustedOverrides(
  persisted?: LinearColumnStateOverrides,
): LinearColumnStateOverrides {
  return normalizeLinearColumnStateOverrides(persisted ?? {});
}

/**
 * 外部 prop 变化不得清掉本会话已保存的可信映射（F-17）：未换 scope 时原样
 * 保留 currentTrusted（后续保存仍以它为基底，未编辑列不会被外部变化静默
 * 丢弃）；换 scope 则旧 scope 的信任一律丢弃，改采新 scope 的已持久化映射
 * （规范化后），与挂载即采信已保存映射一致（F-6）。
 */
export function trustedOverridesAfterExternalChange(params: {
  scopeChanged: boolean;
  dirty: boolean;
  persisted: LinearColumnStateOverrides | undefined;
  currentTrusted: LinearColumnStateOverrides;
}): LinearColumnStateOverrides {
  if (params.scopeChanged) return normalizeLinearColumnStateOverrides(params.persisted ?? {});
  return normalizeLinearColumnStateOverrides(params.currentTrusted);
}

/**
 * 保存成功后的可信值：编辑过的列取本次保存值（清掉则移除）；未编辑列保留
 * 已持久化草稿种子（saved 中该列的值）——无编辑保存因此原样保留已存映射，
 * 保存无关列也不会静默丢弃其他已持久化列（F-6）。先前可信基底中已有值且
 * 与本次草稿种子冲突的未编辑列以可信基底为准（外部变化保留的本会话已保存
 * 值优先，F-17）。
 * 未提供编辑列集合、或编辑集合为空时无从证明任何列在本窗口被编辑过，只保留
 * 先前可信基底，不采纳整份草稿（空集合不得把陈旧/外部变更过的草稿种子整份
 * 重新采信落盘，F-9）。组件挂载时可信基底已由已持久化映射播种，故无编辑保存
 * 仍保留已存映射。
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
    return normalizeLinearColumnStateOverrides(currentTrusted);
  }
  const edited = new Set(editedColumns);
  if (edited.size === 0) {
    return normalizeLinearColumnStateOverrides(currentTrusted);
  }
  for (const column of MOVABLE_LINEAR_COLUMNS) {
    if (edited.has(column)) {
      const value = normalizedSaved[column];
      if (value !== undefined) trusted[column] = value;
      else delete trusted[column];
    } else if (trusted[column] === undefined && normalizedSaved[column] !== undefined) {
      trusted[column] = normalizedSaved[column];
    }
  }
  return normalizeLinearColumnStateOverrides(trusted);
}

/**
 * 保存时真正落盘的覆盖：编辑列取草稿值（清掉则移除该列），未编辑列保留
 * 草稿中的已持久化种子（无编辑保存不删映射、无关列保存不丢其他列，F-6），
 * 先前可信基底已有的未编辑列优先（F-17）。与 trustedOverridesAfterSave
 * 同算法：落盘值即保存后可信值。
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
