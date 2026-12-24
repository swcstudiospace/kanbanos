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
export function isInvalidOverrideValue(value: unknown): boolean {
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
export function hasInvalidDraftOverrides(draft: Readonly<Record<string, unknown>>): boolean {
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
 * Mount never trusts persisted overrides (F-23): a localStorage entry for
 * this scope may have been written by another tab, a stale copied profile,
 * or any local script, and must not be executed with the user's Linear
 * token merely because it is persisted. The persisted map is still shown
 * in the mapping inputs (draft seeding); it becomes trusted only when the
 * user explicitly saves in this session (persistedOverridesAfterSave /
 * saveMapping), which is the in-session confirmation. The parameter is
 * retained for call-site compatibility and deliberately ignored.
 */
export function initialTrustedOverrides(
  _persisted?: LinearColumnStateOverrides,
): LinearColumnStateOverrides {
  return {};
}

/**
 * External/scope prop change: never wholesale-adopt the persisted map as
 * trusted (F-23) — a clean external change or scope change drops trust to
 * {} until an in-session Save confirms the (reseeded) visible draft. A
 * dirty draft keeps in-session trust established by an earlier save in
 * this session; the external unedited columns are not adopted under the
 * user's edits (F-9/F-17).
 */
export function trustedOverridesAfterExternalChange(params: {
  scopeChanged: boolean;
  dirty: boolean;
  persisted: LinearColumnStateOverrides | undefined;
  currentTrusted: LinearColumnStateOverrides;
}): LinearColumnStateOverrides {
  if (params.scopeChanged || !params.dirty) return {};
  return normalizeLinearColumnStateOverrides(params.currentTrusted);
}

/**
 * After an explicit Save, fail closed (F-2/F-9/F-12/F-18/F-28): with no edited
 * set or an empty edited set, only the prior trusted base is trusted. With a
 * non-empty edited set, edited columns take draft values (cleared = removed);
 * unedited columns keep only prior trusted — a draft seed is never adopted
 * wholesale by this low-level helper. Persisted overrides become trusted
 * only via an explicit in-session Save (persistedOverridesAfterSave expands
 * the apply set to the visible draft on Save); mount/scope/external seeds
 * never enter trusted on their own (F-23).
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
  if (!editedColumns)
    return trustedOverridesAfterSave(overridesFromDraft(draft), editedColumns, currentTrusted);
  const validEdited = [...new Set(editedColumns)].filter(
    (column) => !isInvalidOverrideValue(draft[column]),
  );
  // F-23: an explicit Save confirms the whole visible draft, so persisted
  // values shown in the inputs (including an as-yet unedited persisted
  // column, and a no-edit Save) become trusted/persisted here — and only
  // here. Valid edited columns apply even when blank/default (clear);
  // invalid edited columns are excluded above and keep prior trusted.
  const saved = overridesFromDraft(draft);
  const applyColumns = new Set<string>([...validEdited, ...Object.keys(saved)]);
  return trustedOverridesAfterSave(saved, applyColumns, currentTrusted);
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
