import {
  realmModeEnvValue,
  realmModeClaimFromEnv,
  runtimeEnvClaimFromEnv,
  stripPrototypeMutatorEnvKeys,
  stripRealmDisableEnvKeys,
} from "@kanbanos/realm-client";

/**
 * Ultrathink host identity for KanbanOS sessions (U3c). `kanbanos` is the stable
 * product host id — never a machine name — that upstream Ultrathink registers in
 * its host list alongside `claude-code`/`omp`/`muse`/…; its per-host state dir
 * then holds this app's `control.json`, so `/ultrathink-on|off|…` toggles do not
 * leak into another host's state on the same machine. The pinned build ignores
 * unknown forced ids (ambient host detection is unchanged), so advertising the
 * id now is inert until the upstream registration lands in a connector bump and
 * correct from that bump on. This module is the single owner of the mapping.
 */
export const ULTRATHINK_HOST_ENV_KEY = "ULTRATHINK_HOST";
export const ULTRATHINK_HOST_ID = "kanbanos";

/**
 * Session env identifying KanbanOS-spawned Ultrathink processes. This
 * module owns `ULTRATHINK_HOST` outright: when enabled the returned copy
 * always sets `kanbanos` (overwriting any pre-seeded value, so a per-session
 * env cannot impersonate another host's per-host state), and when disabled
 * it deletes the key from the returned copy (like `applyRealmEnvOverlay`),
 * so a pre-seeded value cannot survive into spawned sessions. Callers must
 * use the returned record as the env itself, not spread it as an overlay
 * over a pre-seeded env (a missing key spread over one would not delete it).
 * Callers must pass `ultrathinkEnabled` only for the active snapshot states
 * (`ready`/`degraded`, the same states that contribute connector roots);
 * starting, unavailable, disabled or any error-like state advertises nothing.
 * No pre-existing host value is ever preserved.
 */
/** Realm-disable env keys owned by `@kanbanos/realm-client` (single source; re-exported for existing callers). */
export { REALM_DISABLE_ENV_KEYS } from "@kanbanos/realm-client";

export function resolveUltrathinkHostEnv(
  env: Readonly<Record<string, string | undefined>>,
  ultrathinkEnabled: boolean,
): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = { ...env };
  // Fail-closed: prototype-mutator keys must not survive into downstream
  // env merges (see `stripPrototypeMutatorEnvKeys` in realm-client).
  stripPrototypeMutatorEnvKeys(result);
  // Remove case variants too: on Windows env names are case-insensitive, so a
  // surviving `ultrathink_host` would resurrect a pre-seeded host. Realm-disable
  // keys (and any `realm` bulk token) are stripped for the same reason via the
  // shared realm-client helper: a per-session env must not let a spawned child
  // disable Realm (see F-5).
  for (const key of Object.keys(result)) {
    if (key.toLowerCase() === ULTRATHINK_HOST_ENV_KEY.toLowerCase()) {
      delete result[key];
    }
  }
  stripRealmDisableEnvKeys(result);
  // F-4: realm-owning keys are sanitised, never re-derived from this same
  // env. Delete every case variant of both owned keys, then restore only:
  // (a) a canonical `read_only` pin when the safest-mode claim over all
  // variants is `read_only` (the only pin that survives this helper), and
  // (b) a canonical runtime env when a recognised canonical value equals
  // the safest runtime claim. `on` and `off` never survive — raw or
  // already-overlaid — so a raw dev `off` cannot be legitimised here and
  // a routed `on` is deleted (recovered by callers via the startup plan /
  // pre-ultrathink env, never by re-deriving a plan from this env).
  const realmClaim = realmModeClaimFromEnv(env);
  const runtimeClaim = runtimeEnvClaimFromEnv(env);
  const canonicalRuntime = env["KANBANOS_RUNTIME_ENV"]?.trim().toLowerCase();
  const keepRuntime =
    (canonicalRuntime === "development" ||
      canonicalRuntime === "production" ||
      canonicalRuntime === "test") &&
    canonicalRuntime === runtimeClaim;
  for (const key of Object.keys(result)) {
    const lower = key.toLowerCase();
    if (lower !== "kanbanos_realm" && lower !== "kanbanos_runtime_env") continue;
    delete result[key];
  }
  if (realmClaim === "read_only") {
    result["KANBANOS_REALM"] = realmModeEnvValue("read_only");
  }
  if (keepRuntime) {
    result["KANBANOS_RUNTIME_ENV"] = runtimeClaim;
  }
  if (ultrathinkEnabled) {
    result[ULTRATHINK_HOST_ENV_KEY] = ULTRATHINK_HOST_ID;
  }
  return result;
}
