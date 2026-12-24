import {
  applyRealmEnvOverlay,
  parseRealmModeEnv,
  realmModeEnvValue,
  resolveRealmEnvOverlay,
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
  // F-5: realm-owning keys are re-derived value-based, not spelling-based:
  // delete every case variant, then restore only the canonical values the
  // overlay honours for this env (`resolveRealmEnvOverlay` over the raw
  // env). A canonical `KANBANOS_REALM=off` beside a variant
  // `kanbanos_runtime_env=development` therefore survives only when the
  // overlay itself honours that off, and a raw env reaching this helper
  // without the overlay (mis-ordered/bypassed pipeline) cannot resurrect
  // an unhonoured off. Already-overlaid envs are idempotent here.
  const overlay = applyRealmEnvOverlay(env, resolveRealmEnvOverlay(env), {
    hasStartupRealmPlugin: false,
  });
  for (const key of Object.keys(result)) {
    const lower = key.toLowerCase();
    if (lower !== "kanbanos_realm" && lower !== "kanbanos_runtime_env") continue;
    // Keep a canonical spelling only when its (normalised) value is exactly
    // the value the overlay honours for this env; never invent new keys.
    // F-6: the runtime value must parse to a recognised name, not merely
    // normalise to the honoured one (`normalizeRuntimeEnv('staging')` is
    // `production`, which would keep the unknown verbatim value alive for
    // downstream readers that do not normalise the same way).
    const runtimeValue = result[key]?.trim().toLowerCase();
    // Preserve a honoured `off` as well as routed `on`/`read_only` when the
    // overlay honours exactly that value: already-overlaid envs are
    // idempotent here, so a honoured canonical `off` survives and downstream
    // children re-derive `off` instead of `on`/`read_only`. An unhonoured
    // `off` (overlay does not emit `off`) still drops.
    const parsedRealm = parseRealmModeEnv(result[key]);
    const honoured =
      lower === "kanbanos_realm"
        ? parsedRealm !== undefined &&
          parseRealmModeEnv(overlay["KANBANOS_REALM"]) === parsedRealm
        : (runtimeValue === "development" ||
            runtimeValue === "production" ||
            runtimeValue === "test") &&
          runtimeValue === overlay["KANBANOS_RUNTIME_ENV"];
    if (!(key === (lower === "kanbanos_realm" ? "KANBANOS_REALM" : "KANBANOS_RUNTIME_ENV") && honoured)) {
      delete result[key];
    } else {
      // F-4: emit the overlay's canonical value, never the raw spelling
      // (`' Development '`): readers that do not trim/lower-case must not
      // diverge from the honoured value.
      result[key] =
        lower === "kanbanos_realm"
          ? realmModeEnvValue(parsedRealm!)
          : overlay["KANBANOS_RUNTIME_ENV"];
    }
  }
  if (ultrathinkEnabled) {
    result[ULTRATHINK_HOST_ENV_KEY] = ULTRATHINK_HOST_ID;
  }
  return result;
}
