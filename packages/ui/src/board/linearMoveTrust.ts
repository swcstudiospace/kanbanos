import {
  normalizeLinearColumnStateOverrides,
  type BoardColumnId,
  type LinearColumnStateOverrides,
} from "@kanbanos/shared";

/** Canonical key mirroring shared linearStateNameKey (F-2): NFC-normalized,
 * trimmed, lowercased, internal whitespace runs collapsed — so case /
 * whitespace / NFD-only external changes to a trusted name retain trust
 * instead of dropping to the column default while the input shows the
 * canonically-same name. */
export const linearStateNameKey = (value: string): string =>
  value.normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");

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
  // F-24/F-28: align with shared isInvalidRawOverride — a present non-string
  // is an invalid intended override (fail closed), not silently absent.
  // Undefined (column not present) is the only non-string that is not invalid.
  if (value === undefined) return false;
  if (typeof value !== "string") return true;
  const trimmed = value.trim();
  // F-1: blank only via control whitespace ("\t") is invalid-intended, not a clear.
  if (trimmed === "") return /[\u0000-\u001F\u007F-\u009F]/.test(value);
  return trimmed.length > 100 || /[\u0000-\u001F\u007F-\u009F]/.test(trimmed);
}

/** F-34/F-35: movable columns whose externally seeded value is invalid (for visibility).
 * Seed values are raw persisted JSON (unknown on purpose): consumers must
 * only test invalidity / column names, never display the value as a string. */
export function invalidUneditedSeedColumns(
  seed: Readonly<Record<string, unknown>> | undefined,
  editedColumns: Iterable<string> | undefined,
): string[] {
  if (!seed) return [];
  const edited = new Set(editedColumns ?? []);
  return MOVABLE_LINEAR_COLUMNS.filter(
    (column) => !edited.has(column) && isInvalidOverrideValue(seed[column]),
  );
}

/**
 * F-22/F-23: retention base for unedited columns on Save. A clean draft
 * retains the persisted seed (incl. own saves not yet echoed by the parent);
 * a dirty draft must retain from the LATEST persisted prop instead — the
 * seed is stale by definition once an external change landed under edits,
 * and re-saving it would resurrect externally deleted mappings.
 */
export function persistedRetentionBase(params: {
  dirty: boolean;
  persisted: LinearColumnStateOverrides | undefined;
  persistedSeed: LinearColumnStateOverrides;
}): LinearColumnStateOverrides {
  return params.dirty
    ? seededPersistedOverrides(params.persisted)
    : normalizeLinearColumnStateOverrides(params.persistedSeed);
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
  seed: Readonly<Record<string, unknown>> | undefined,
  editedColumns: Iterable<string> | undefined,
): boolean {
  if (!seed) return false;
  const edited = new Set(editedColumns ?? []);
  for (const column of MOVABLE_LINEAR_COLUMNS) {
    if (edited.has(column)) continue;
    if (isInvalidOverrideValue(seed[column])) return true;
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
 * Mount never trusts persisted overrides: localStorage can be shared by a
 * colliding workspace entry or tampered while offline, so adopting it as
 * execution trust on mount would execute an attacker-chosen state name
 * with the user's token without any in-session confirmation. Persisted
 * values are displayed as an (untrusted) seed instead; trust is only
 * established by an explicit edit+Save in this session (the seed warning
 * names the untrusted default fallback). The parameter is kept for
 * call-site compatibility and ignored.
 */
export function initialTrustedOverrides(
  _persisted?: LinearColumnStateOverrides,
): LinearColumnStateOverrides {
  return {};
}

/** Persisted seed for draft display/save-retention only (never execution trust, F-27). */
export function seededPersistedOverrides(
  persisted?: LinearColumnStateOverrides,
): LinearColumnStateOverrides {
  return normalizeLinearColumnStateOverrides(persisted ?? {});
}

/**
 * External/scope prop change: external persisted values never become
 * execution trust wholesale — a colliding or offline-tampered
 * localStorage entry (same paired identity+path) must not silently move
 * issues to an attacker-chosen state name. A scope change clears trust
 * (prior trust belonged to the old scope); otherwise in-session trust
 * established by an earlier explicit Save in this session is kept, and
 * the external map only reseeds the displayed (untrusted) draft/seed.
 * Trust in an externally persisted column is (re-)established only by
 * editing that column and saving in this session.
 */
export function trustedOverridesAfterExternalChange(params: {
  scopeChanged: boolean;
  dirty: boolean;
  persisted: LinearColumnStateOverrides | undefined;
  currentTrusted: LinearColumnStateOverrides;
}): LinearColumnStateOverrides {
  if (params.scopeChanged) return {};
  const trusted = normalizeLinearColumnStateOverrides(params.currentTrusted);
  // Dirty draft: Move is disabled and the draft is preserved, so in-session
  // trust stays until the edit is saved/discarded.
  if (params.dirty) return trusted;
  // Clean reseed: the draft/seed now display the new persisted map, so any
  // trusted column the external change altered/deleted must drop trust —
  // otherwise Move executes the stale trusted name while inputs show the
  // new one (displayed-vs-executed mismatch; the seed warning's effective
  // target must fall back to the column default, as plan.targetState does).
  // Columns whose trusted value still equals the persisted value keep trust.
  // F-2: equality is canonical (NFC/case/whitespace-collapse, as everywhere
  // else), so a case/whitespace/NFD-only external change retains trust
  // instead of falling back to the column default behind the displayed name.
  const persisted = normalizeLinearColumnStateOverrides(params.persisted ?? {});
  const kept: Record<string, string> = {};
  for (const column of MOVABLE_LINEAR_COLUMNS) {
    const value = trusted[column];
    const persistedValue = persisted[column];
    if (
      value !== undefined &&
      persistedValue !== undefined &&
      linearStateNameKey(persistedValue) === linearStateNameKey(value)
    )
      kept[column] = value;
  }
  return normalizeLinearColumnStateOverrides(kept);
}

/**
 * F-23: the persisted seed displayed for `column` when execution trust does
 * not (yet) cover it — the value shown in the input but not what Move will
 * use. Undefined when the seed is trusted or there is no seed.
 */
export function untrustedSeededOverride(
  seeded: LinearColumnStateOverrides,
  trusted: LinearColumnStateOverrides,
  column: string,
): string | undefined {
  const seedValue =
    normalizeLinearColumnStateOverrides(seeded)[column as keyof LinearColumnStateOverrides];
  if (seedValue === undefined) return undefined;
  const trustedValue =
    normalizeLinearColumnStateOverrides(trusted)[column as keyof LinearColumnStateOverrides];
  // F-2: canonical equality, matching trustedOverridesAfterExternalChange —
  // a canonically-equal trusted value covers the seed even if case /
  // whitespace / normalization form differs textually.
  return trustedValue !== undefined &&
    linearStateNameKey(trustedValue) === linearStateNameKey(seedValue)
    ? undefined
    : seedValue;
}

/**
 * After an explicit Save, fail closed (F-2/F-9/F-12/F-18/F-28): with no edited
 * set or an empty edited set, only the prior trusted base is trusted. With a
 * non-empty edited set, edited columns take draft values (cleared = removed);
 * unedited columns keep only prior trusted — a draft seed is never adopted
 * wholesale by this low-level helper. Persisted seeds never enter trusted
 * via mount/external adoption; they become trusted only when their column
 * is edited and saved here in-session. persistedOverridesAfterSave is
 * edited-only.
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
  // F-22/F-23: RETENTION base for unedited columns ({} explicitly when
  // none) — persisted/display data, NOT execution trust. Callers pass
  // persistedRetentionBase(...); execution trust is computed separately
  // via trustedOverridesAfterSave with the real trusted base.
  retentionBase: LinearColumnStateOverrides,
): LinearColumnStateOverrides {
  // F-22: overridesFromDraft normalizes invalid names away, which would look
  // like a clear; exclude invalid edited columns so their prior trusted
  // override is preserved (the UI rejects such saves outright).
  if (!editedColumns)
    return trustedOverridesAfterSave(overridesFromDraft(draft), editedColumns, retentionBase);
  const validEdited = [...new Set(editedColumns)].filter(
    (column) => !isInvalidOverrideValue(draft[column]),
  );
  // Fail-closed edited-only (F-23): only valid edited columns apply (even
  // when blank/default, i.e. a clear); unedited columns keep only the prior
  // trusted base, never the whole draft — a dirty-draft Save must not
  // overwrite externally changed unedited columns with stale draft seeds,
  // and a no-edit Save with an empty trusted base returns {}.
  const saved = overridesFromDraft(draft);
  const applyColumns = new Set<string>(validEdited);
  return trustedOverridesAfterSave(saved, applyColumns, retentionBase);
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
  for (const column of MOVABLE_LINEAR_COLUMNS) {
    const value = normalized[column];
    if (value !== undefined) canonical[column] = value;
  }
  return JSON.stringify(canonical);
}

export function shouldSaveMappingOnKey(
  key: string,
  opts?: { readonly isComposing?: boolean; readonly keyCode?: number },
): boolean {
  // F-33: keyCode 229 alone must not swallow a non-composing Enter (some
  // IMEs report 229 on Enter confirm); block 229 only while composing or
  // when composition state is unknown (legacy browsers without isComposing).
  if (opts?.isComposing) return false;
  if (key !== "Enter") return false;
  if (opts?.keyCode === 229 && opts?.isComposing !== false) return false;
  return true;
}
