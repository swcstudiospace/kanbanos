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

/** Draft → overrides: empty trimmed values and default-name case variants are unmapped (F-25). */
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
 * Mount trusts persisted overrides (F-6/F-26): the reopened window must display
 * and execute the saved mapping. Values are normalized (default-name case
 * variants dropped); the TaskWindow path shows the target before any mutation.
 */
export function initialTrustedOverrides(
  persisted?: LinearColumnStateOverrides,
): LinearColumnStateOverrides {
  return normalizeLinearColumnStateOverrides(persisted ?? {});
}

/**
 * External prop change: a clean draft is reseeded from the persisted prop,
 * so trust must adopt it too — otherwise a no-edit Save persists only the
 * old trusted base and silently discards the mapping shown in the inputs
 * (F-3). A dirty draft keeps in-session trust (the external unedited
 * columns are not adopted under the user's edits); scope change always
 * adopts the new scope's persisted map (F-17/F-27).
 */
export function trustedOverridesAfterExternalChange(params: {
  scopeChanged: boolean;
  dirty: boolean;
  persisted: LinearColumnStateOverrides | undefined;
  currentTrusted: LinearColumnStateOverrides;
}): LinearColumnStateOverrides {
  if (params.scopeChanged || !params.dirty)
    return normalizeLinearColumnStateOverrides(params.persisted ?? {});
  return normalizeLinearColumnStateOverrides(params.currentTrusted);
}

/**
 * After an explicit Save, fail closed (F-2/F-9/F-12/F-18/F-28): with no edited
 * set or an empty edited set, only the prior trusted base is trusted. With a
 * non-empty edited set, edited columns take draft values (cleared = removed);
 * unedited columns keep only prior trusted — a draft seed is never adopted
 * wholesale. The mount/scope seed is safe precisely because
 * initialTrustedOverrides already put it in the trusted base; an externally
 * changed seed arriving while dirty never enters trusted
 * (trustedOverridesAfterExternalChange preserves in-session trust), so it
 * must not be re-trusted here either.
 */
export function trustedOverridesAfterSave(
  saved: LinearColumnStateOverrides,
  editedColumns: Iterable<string> | undefined,
  // F-20: required (pass {} explicitly when there is none) so no caller can
  // silently drop the trusted base a no-edit/draft-seed save depends on.
  currentTrusted: LinearColumnStateOverrides,
): LinearColumnStateOverrides {
  const normalizedSaved = normalizeLinearColumnStateOverrides(saved);
  const trusted: Record<string, string> = {
    ...normalizeLinearColumnStateOverrides(currentTrusted),
  };
  if (!editedColumns) return normalizeLinearColumnStateOverrides(trusted);
  const edited = new Set(editedColumns);
  if (edited.size === 0) return normalizeLinearColumnStateOverrides(trusted);
  for (const column of MOVABLE_LINEAR_COLUMNS) {
    if (!edited.has(column)) continue;
    const value = normalizedSaved[column];
    if (value !== undefined) trusted[column] = value;
    else delete trusted[column];
  }
  return normalizeLinearColumnStateOverrides(trusted);
}

export function persistedOverridesAfterSave(
  draft: Readonly<Record<string, string>>,
  editedColumns: Iterable<string> | undefined,
  // F-20: required trusted base ({} explicitly when none) — see above.
  currentTrusted: LinearColumnStateOverrides,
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
