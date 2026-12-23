import {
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

/** Draft → overrides: empty trimmed values are unmapped; explicit default names kept (F-19). */
export function overridesFromDraft(
  draft: Readonly<Record<string, string>>,
): LinearColumnStateOverrides {
  const next: Record<string, string> = {};
  for (const column of MOVABLE_LINEAR_COLUMNS) {
    const value = (draft[column] ?? "").trim();
    if (value !== "") next[column] = value;
  }
  return normalizeLinearColumnStateOverrides(next);
}

/**
 * Mount never trusts persisted overrides (F-16): localStorage is origin-wide and
 * unauthenticated, and a colliding/polluted entry must not drive a real mutation
 * with the user's token. Persisted values only seed the visible draft; they become
 * trusted after an explicit in-window save (see trustedOverridesAfterSave).
 */
export function initialTrustedOverrides(
  _persisted?: LinearColumnStateOverrides,
): LinearColumnStateOverrides {
  return {};
}

/** External prop change keeps in-session trust; scope change adopts nothing (F-16/F-17). */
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
 * After an explicit Save: edited columns take draft values (cleared = removed);
 * unedited columns keep prior trusted, else the visible draft seed. An empty
 * edited set is an explicit no-op save of the displayed draft, so it confirms
 * the seed instead of deleting the workspace key (F-18) — e.g. after a scope
 * switch where trusted was reset but the draft was reseeded from storage.
 * Prior trusted wins per unedited column over the seed.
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
    // No edited-set info: explicit save confirms draft seed where not already trusted.
    for (const column of MOVABLE_LINEAR_COLUMNS) {
      if (trusted[column] === undefined && normalizedSaved[column] !== undefined)
        trusted[column] = normalizedSaved[column];
    }
    return normalizeLinearColumnStateOverrides(trusted);
  }
  const edited = new Set(editedColumns);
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

export function persistedOverridesAfterSave(
  draft: Readonly<Record<string, string>>,
  editedColumns?: Iterable<string>,
  currentTrusted: LinearColumnStateOverrides = {},
): LinearColumnStateOverrides {
  return trustedOverridesAfterSave(overridesFromDraft(draft), editedColumns, currentTrusted);
}

export function editedColumnsAfterExternalChange(params: {
  scopeChanged: boolean;
  dirty: boolean;
  editedColumns: Iterable<string>;
}): Set<string> {
  if (params.scopeChanged || !params.dirty) return new Set();
  return new Set(params.editedColumns);
}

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
  if (opts?.isComposing || opts?.keyCode === 229) return false;
  return key === "Enter";
}
