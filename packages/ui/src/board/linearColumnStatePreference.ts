import {
  normalizeLinearColumnStateOverrides,
  type LinearColumnStateOverrides,
} from "@kanbanos/shared";
import { useSyncExternalStore } from "react";
import {
  getSafeLocalStorage,
  readSafeLocalStorage,
  writeSafeLocalStorage,
} from "@/lib/browserEnvironment.js";
import { isInvalidOverrideValue, MOVABLE_LINEAR_COLUMNS } from "@/board/linearMoveTrust.js";

/** 看板列→Linear 状态名覆盖表（按 workspace 存于 localStorage；渲染端本地偏好，非服务端事实）。 */
const STORAGE_KEY = "kanbanos-board-linear-column-states";

function parseAllDetailed(raw: string | null): {
  all: Record<string, LinearColumnStateOverrides>;
  // Raw persisted values kept verbatim (may be non-strings/objects): typed
  // unknown so no consumer can display/log them as strings by accident;
  // only invalidity/column-name checks may read this map.
  invalidAll: Record<string, Readonly<Record<string, unknown>>>;
} {
  // Null-prototype record: a workspace key of "__proto__" (attacker-influenced
  // remote identity) must be an own property, not trigger the prototype setter.
  const emptyAll = (): Record<string, LinearColumnStateOverrides> =>
    Object.create(null) as Record<string, LinearColumnStateOverrides>;
  const emptyInvalid = (): Record<string, Readonly<Record<string, unknown>>> =>
    Object.create(null) as Record<string, Readonly<Record<string, unknown>>>;
  if (!raw) return { all: emptyAll(), invalidAll: emptyInvalid() };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return { all: emptyAll(), invalidAll: emptyInvalid() };
    const result = emptyAll();
    const invalidResult = emptyInvalid();
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      result[key] = Object.freeze(normalizeLinearColumnStateOverrides(value));
      // F-22: retain invalid-but-intended persisted values (normalized away
      // above) per scope so the real TaskWindow path can fail a later Save
      // visibly instead of silently discarding them.
      const invalid: Record<string, unknown> = {};
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        for (const column of MOVABLE_LINEAR_COLUMNS) {
          const v = (value as Record<string, unknown>)[column];
          // F-24/F-28: retain present non-strings too (aligned with
          // isInvalidOverrideValue/shared); runtime value is kept verbatim
          // so save validation fails closed instead of silently dropping it.
          // Consumers only test invalidity / column names, never display it.
          if (v !== undefined && isInvalidOverrideValue(v)) invalid[column] = v;
        }
      }
      invalidResult[key] = Object.freeze(invalid);
    }
    return { all: result, invalidAll: invalidResult };
  } catch {
    return { all: emptyAll(), invalidAll: emptyInvalid() };
  }
}

/**
 * Scope key (F-7): BOTH the trimmed identity and the path, JSON-encoded as a
 * pair. Identity alone (the previous key) let distinct paths sharing a
 * copied/colliding identity — or a blank identity whose path text equals
 * another workspace's identity — share one override map, so one workspace's
 * saved Linear state name could be executed for another's tasks. The pair
 * also namespaces the two fields, so no identity/path text can collide
 * across the boundary. (Maps saved under the old identity-only/path-only
 * keys are simply no longer read; the user re-saves under the paired key.)
 */
function workspaceKey(workspacePath: string, workspaceIdentity?: string): string {
  const identity = workspaceIdentity?.trim() ?? "";
  return JSON.stringify([identity, workspacePath]);
}

/** 作用域键与 storage key 同源（trim 后 identity 与 path 的配对），避免 ' ws-1 ' 与 'ws-1' 误判为不同 scope。 */
export function linearColumnStateScopeKey(
  workspacePath: string,
  workspaceIdentity?: string,
): string {
  return workspaceKey(workspacePath, workspaceIdentity);
}

/** Stored record sanitized on write (null-prototype): every scope is
 * rewritten through normalizeLinearColumnStateOverrides, so invalid-but-
 * intended seeds (which parseAllDetailed normalizes away of the valid
 * map) are dropped instead of preserved forever; a scope left with no
 * valid entries is deleted. The scope being written is then overwritten/
 * deleted by the caller. */
function readRawAll(): Record<string, unknown> {
  const empty = (): Record<string, unknown> =>
    Object.create(null) as Record<string, unknown>;
  const raw = readSafeLocalStorage(STORAGE_KEY);
  if (!raw) return empty();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return empty();
    const result = empty();
    // F-4: preserve every other scope verbatim — sanitizing all scopes here
    // dropped invalid-but-intended seeds (and empty-normalized scopes) in
    // unrelated workspaces, silently removing their invalid-seed warnings.
    // Only the scope being written is normalized/replaced by the caller;
    // parseAllDetailed re-normalizes on read.
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      result[key] = value;
    }
    return result;
  } catch {
    return empty();
  }
}

// F-23: frozen — this singleton is handed to every scope/consumers via
// snapshotFor, readLinearColumnStateOverrides and the server snapshot; a
// mutation must never corrupt it.
const EMPTY_OVERRIDES: LinearColumnStateOverrides = Object.freeze({});
const EMPTY_INVALID: Readonly<Record<string, unknown>> = Object.freeze({});

export function readLinearColumnStateOverrides(
  workspacePath: string,
  workspaceIdentity?: string,
): LinearColumnStateOverrides {
  // F-29: cached snapshot (stable reference) instead of fresh parse per call.
  return snapshotFor(workspacePath, workspaceIdentity);
}

/** F-22: invalid-but-intended persisted values for a scope (normalized away from the valid map). */
export function readInvalidLinearColumnStateOverrides(
  workspacePath: string,
  workspaceIdentity?: string,
): Readonly<Record<string, unknown>> {
  return snapshotInvalidFor(workspacePath, workspaceIdentity);
}

export function writeLinearColumnStateOverrides(
  workspacePath: string,
  workspaceIdentity: string | undefined,
  overrides: LinearColumnStateOverrides,
): boolean {
  // F-28: fail closed on invalid intended values bypassing LinearMoveControl.
  for (const column of MOVABLE_LINEAR_COLUMNS) {
    const v = (overrides as Record<string, unknown>)[column];
    if (v !== undefined && (typeof v !== "string" || isInvalidOverrideValue(v))) return false;
  }
  // F-6 (review round 2): this caller requires persistence — the SSR/
  // no-storage no-op success of writeSafeLocalStorage must not be
  // reported as "saved" (trusted overrides + saved feedback) when
  // nothing was persisted and the mapping would vanish on reload.
  if (getSafeLocalStorage() === null) return false;
  const all = readRawAll();
  const key = workspaceKey(workspacePath, workspaceIdentity);
  const normalized = normalizeLinearColumnStateOverrides(overrides);
  if (Object.keys(normalized).length === 0) delete all[key];
  else all[key] = normalized;
  const raw = JSON.stringify(all);
  // F-3: only an explicit false is failure; undefined (legacy void
  // fire-and-forget mocks/wrappers) keeps the pre-existing no-op success.
  // No-storage already failed closed above via getSafeLocalStorage().
  const ok = writeSafeLocalStorage(STORAGE_KEY, raw) !== false;
  if (ok) {
    // F-29: refresh cached snapshot before notifying so listeners observe it.
    ensureParsed(raw);
    notifyLinearColumnStateOverridesListeners();
  }
  return ok;
}

// F-21: localStorage is an external mutable store — subscribe via
// useSyncExternalStore (cached snapshot per raw value) instead of reading
// it impurely in render. Same-tab writes notify directly; other tabs
// arrive via the window "storage" event.
// Refcounted by subscription, not by distinct callback: the same
// callback subscribed twice (StrictMode/harness) must keep the store
// attached until BOTH subscriptions unsubscribe.
const listeners = new Map<() => void, number>();
let cachedRaw: string | null | undefined;
let cachedAll: Record<string, LinearColumnStateOverrides> | undefined;
let cachedInvalidAll: Record<string, Readonly<Record<string, unknown>>> | undefined;
function ensureParsed(raw: string | null): void {
  if (raw !== cachedRaw || cachedAll === undefined || cachedInvalidAll === undefined) {
    cachedRaw = raw;
    const detailed = parseAllDetailed(raw);
    cachedAll = detailed.all;
    cachedInvalidAll = detailed.invalidAll;
  }
}
/** Re-read the raw value on every snapshot call: ensureParsed reparses
 * only when the raw string changed, so unchanged reads return the stable
 * cached references (no getSnapshot loop), while a same-tab direct
 * setItem (or storage-object swap) bypassing the writer is picked up by
 * the next read instead of serving a permanently stale cached snapshot. */
function ensureCurrentSnapshot(): void {
  ensureParsed(readSafeLocalStorage(STORAGE_KEY));
}
function refreshSnapshotFromStorage(): void {
  ensureParsed(readSafeLocalStorage(STORAGE_KEY));
}
function notifyLinearColumnStateOverridesListeners(): void {
  for (const listener of [...listeners.keys()]) listener();
}
// F-22: one shared window "storage" listener, refcounted by the subscriber
// set — attached on the first subscription, detached (by its stable module
// identity) when the last one leaves, instead of a fresh closure per subscribe.
let storageListenerAttached = false;
const onStorageEvent = (event: StorageEvent): void => {
  if (event.key === null || event.key === STORAGE_KEY) {
    refreshSnapshotFromStorage();
    notifyLinearColumnStateOverridesListeners();
  }
};
function attachStorageListener(): void {
  if (storageListenerAttached) return;
  try {
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("storage", onStorageEvent);
      storageListenerAttached = true;
    }
  } catch {
    /* storage-less env: same-tab notify still works */
  }
}
function detachStorageListener(): void {
  if (!storageListenerAttached) return;
  storageListenerAttached = false;
  try {
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("storage", onStorageEvent);
    }
  } catch {
    /* ignore */
  }
}
export function subscribeLinearColumnStateOverrides(onStoreChange: () => void): () => void {
  // F-1: refresh outside render before attaching the storage listener — a
  // write that landed while detached (last subscriber unmounted) would
  // otherwise leave the cached snapshot stale for the remounting hook.
  refreshSnapshotFromStorage();
  listeners.set(onStoreChange, (listeners.get(onStoreChange) ?? 0) + 1);
  attachStorageListener();
  return () => {
    const remaining = (listeners.get(onStoreChange) ?? 0) - 1;
    if (remaining <= 0) listeners.delete(onStoreChange);
    else listeners.set(onStoreChange, remaining);
    if (listeners.size === 0) detachStorageListener();
  };
}
function snapshotFor(
  workspacePath: string,
  workspaceIdentity?: string,
): LinearColumnStateOverrides {
  ensureCurrentSnapshot();
  return cachedAll![workspaceKey(workspacePath, workspaceIdentity)] ?? EMPTY_OVERRIDES;
}
function snapshotInvalidFor(
  workspacePath: string,
  workspaceIdentity?: string,
): Readonly<Record<string, unknown>> {
  ensureCurrentSnapshot();
  return cachedInvalidAll![workspaceKey(workspacePath, workspaceIdentity)] ?? EMPTY_INVALID;
}
// F-5: hook snapshots re-read storage exactly like the imperative readers
// (snapshotFor): ensureCurrentSnapshot reparses only when the raw string
// changed, so unchanged reads return the stable cached references (no
// getSnapshot loop) while a same-tab direct setItem bypassing the writer
// is picked up on the next render instead of serving stale overrides.
function hookSnapshotFor(
  workspacePath: string,
  workspaceIdentity?: string,
): LinearColumnStateOverrides {
  // F-4: re-read storage on every snapshot call exactly like the
  // imperative readers — ensureCurrentSnapshot reparses only when the
  // raw string changed (stable refs otherwise, no getSnapshot loop), so
  // a same-tab direct setItem bypassing the writer is picked up instead
  // of serving a permanently stale cached snapshot.
  ensureCurrentSnapshot();
  return cachedAll![workspaceKey(workspacePath, workspaceIdentity)] ?? EMPTY_OVERRIDES;
}
function hookSnapshotInvalidFor(
  workspacePath: string,
  workspaceIdentity?: string,
): Readonly<Record<string, unknown>> {
  ensureCurrentSnapshot();
  return cachedInvalidAll![workspaceKey(workspacePath, workspaceIdentity)] ?? EMPTY_INVALID;
}
export function useLinearColumnStateOverrides(
  workspacePath: string,
  workspaceIdentity?: string,
): LinearColumnStateOverrides {
  return useSyncExternalStore(
    subscribeLinearColumnStateOverrides,
    () => hookSnapshotFor(workspacePath, workspaceIdentity),
    () => EMPTY_OVERRIDES,
  );
}
export function useInvalidLinearColumnStateOverrides(
  workspacePath: string,
  workspaceIdentity?: string,
): Readonly<Record<string, unknown>> {
  return useSyncExternalStore(
    subscribeLinearColumnStateOverrides,
    () => hookSnapshotInvalidFor(workspacePath, workspaceIdentity),
    () => EMPTY_INVALID,
  );
}
