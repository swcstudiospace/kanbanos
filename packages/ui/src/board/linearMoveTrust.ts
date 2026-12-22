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
      value.toLocaleLowerCase() !== LINEAR_COLUMN_STATE[column].toLocaleLowerCase()
    )
      next[column] = value;
  }
  return normalizeLinearColumnStateOverrides(next);
}

/**
 * 挂载时可信覆盖 = 已持久化覆盖（F-7）：输入框展示的已保存映射必须就是
 * 移动实际依据，禁止「展示自定义名、实际用默认名」的静默不一致。
 * prop 始终经 normalize 清洗（未知列/非字符串/默认名变体丢弃）。
 */
export function initialTrustedOverrides(
  persisted: LinearColumnStateOverrides | undefined,
): LinearColumnStateOverrides {
  return normalizeLinearColumnStateOverrides(persisted ?? {});
}

/**
 * 外部 prop 变化后的可信覆盖：新任务/workspace（scopeChanged）或本窗口
 * 无未保存草稿时，采用新的已持久化值；有未保存草稿时保留当前可信值，
 * 不让外部变化悄悄替换用户正在编辑窗口的移动依据。
 */
export function trustedOverridesAfterExternalChange(params: {
  scopeChanged: boolean;
  dirty: boolean;
  persisted: LinearColumnStateOverrides | undefined;
  currentTrusted: LinearColumnStateOverrides;
}): LinearColumnStateOverrides {
  if (params.scopeChanged || !params.dirty) return initialTrustedOverrides(params.persisted);
  return params.currentTrusted;
}

/** 保存成功后可信覆盖 = 本次保存的整份草稿（点 Save 即确认所见映射，含未逐列编辑的已持久化列）。 */
export function trustedOverridesAfterSave(
  saved: LinearColumnStateOverrides,
): LinearColumnStateOverrides {
  return normalizeLinearColumnStateOverrides(saved);
}

export function shouldSaveMappingOnKey(key: string): boolean {
  return key === "Enter";
}
