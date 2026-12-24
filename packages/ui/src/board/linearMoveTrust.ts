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

/**
 * An intended-but-invalid override value (F-22): trimmed non-empty yet
 * rejected by normalizeLinearColumnStateOverrides for control characters or
 * length > 100. Distinct from an intentional clear (blank) and from a
 * default-name case variant (validly unmapped, resolves to the default).
 */
function isInvalidOverrideValue(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed === "") return false;
  return trimmed.length > 100 || /[\u0000-\u001F\u007F-\u009F]/.test(trimmed);
}

/**
 * True when an edited draft column holds an invalid-but-intended name
 * (F-22). Saving must fail validation instead of silently deleting the
 * previously persisted override and reporting success.
 */
export function hasInvalidEditedDraftOverrides(
  draft: Readonly<Record<string, string>>,
  editedColumns: Iterable<string> | undefined,
): boolean {
  if (!editedColumns) return false;
  for (const column of new Set(editedColumns)) {
    if (isInvalidOverrideValue(draft[column])) return true;
  }
  return false;
}

/**
 * F-22: true when ANY draft column holds an invalid-but-intended name,
 * edited or not. An invalid value seeded into the draft by a clean
 * external reseed (never edited) must fail Save visibly instead of being
 * silently dropped by trusted-base normalization while reporting success.
 */
export function hasInvalidDraftOverrides(
  draft: Readonly<Record<string, unknown>>,
): boolean {
  for (const column of MOVABLE_LINEAR_COLUMNS) {
    if (isInvalidOverrideValue(draft[column])) return true;
  }
  return false;
}

/**
 * F-22: true when an externally seeded (prop) value for an UNEDITED column
 * is invalid. Such a seed is normalized away from the draft/trusted base,
 * so it is invisible there; a later no-edit/unrelated Save must surface
 * the failure rather than claim success while silently dropping it.
 * Editing that column to a valid value exempts it (its draft value is
 * what gets validated/saved).
 */
export function hasInvalidUneditedSeedOverrides(
  seed: LinearColumnStateOverrides | undefined,
  editedColumns: Iterable<string> | undefined,
): boolean {
  if (!seed) return false;
  const edited = new Set(editedColumns ?? []);
  for (const column of MOVABLE_LINEAR_COLUMNS) {
    if (edited.has(column)) continue;
    if (isInvalidOverrideValue((seed as Record<string, unknown>)[column])) return true;
  }
  return false;
}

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
    // F-22: an edited column whose raw saved value is present but invalid
    // (>100 chars / control chars, dropped by normalization) is NOT a clear:
    // keep the prior trusted override instead of silently deleting it. The
    // UI additionally rejects the save as a validation failure.
    if (isInvalidOverrideValue((saved as Record<string, unknown>)[column])) continue;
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
  // F-22: overridesFromDraft normalizes invalid names away, which would look
  // like a clear; exclude invalid edited columns so their prior trusted
  // override is preserved (the UI rejects such saves outright).
  if (!editedColumns) return trustedOverridesAfterSave(overridesFromDraft(draft), editedColumns, currentTrusted);
  const validEdited = [...new Set(editedColumns)].filter(
    (column) => !isInvalidOverrideValue(draft[column]),
  );
  return trustedOverridesAfterSave(overridesFromDraft(draft), validEdited, currentTrusted);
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
