import { RealmRefusal } from "./errors.js";

/**
 * RealmMode resolution (spec rule 7). Pure: it reads only the env record it is given and
 * the provision outcome, and it writes nothing — the dev-only off switch is never
 * persisted, by construction (this module has no filesystem access at all).
 */
export type RealmMode = "on" | "read_only" | "off";

/** Mirrors `KanbanOSRuntimeEnv` in `packages/shared/src/runtimeEnv.ts`. */
export type RuntimeEnvName = "development" | "production" | "test";

export const REALM_ENV_KEY = "KANBANOS_REALM";
export const RUNTIME_ENV_KEY = "KANBANOS_RUNTIME_ENV";

/**
 * Parses a raw `KANBANOS_REALM` value. This module is the single owner of the
 * env mapping (specs/five-tools-boot-runtime.md amendment item 2:
 * `on|read_only|off`): unknown or empty values parse to `undefined` (treated
 * as unset by callers, reported by `resolveRealmMode`).
 */
export function parseRealmModeEnv(value: string | undefined): RealmMode | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "on" || normalized === "read_only" || normalized === "off") {
    return normalized;
  }
  return undefined;
}

/** The canonical `KANBANOS_REALM` env value for a mode; callers never spell the literals. */
export function realmModeEnvValue(mode: RealmMode): string {
  return mode;
}

/** Shown for the whole session while the dev-only off switch is honoured. */
export const REALM_OFF_BANNER =
  "Realm isolation is OFF for this development session (KANBANOS_REALM=off). " +
  "Tool execution is NOT isolated. This override applies to this session only and is never saved.";

/** Why provisioning did or did not produce an active Realm for this session. */
export type ProvisionOutcome =
  | { readonly kind: "active" }
  | { readonly kind: "creation_failed"; readonly reason: string }
  | { readonly kind: "non_git_workspace" }
  | { readonly kind: "unsupported_platform"; readonly reason: string };

export interface RealmModeResolution {
  readonly mode: RealmMode;
  /** Present exactly when `mode === "off"`: the banner the UI must keep on screen. */
  readonly banner?: string;
  /** True when `KANBANOS_REALM=off` was present and honoured. */
  readonly offHonoured: boolean;
  /** Human-readable notes for the log (e.g. an off request that was ignored, and why). */
  readonly notes: readonly string[];
}

/** Mirrors `resolveKanbanOSRuntimeEnv`: unknown/unset values fall back to `production`. */
export function normalizeRuntimeEnv(value: string | undefined): RuntimeEnvName {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "development" || normalized === "test") return normalized;
  return "production";
}

export function resolveRealmMode(
  env: Readonly<Record<string, string | undefined>>,
  provision: ProvisionOutcome,
): RealmModeResolution {
  const notes: string[] = [];
  const rawRequested = env[REALM_ENV_KEY];
  const requested = parseRealmModeEnv(rawRequested);
  const runtime = normalizeRuntimeEnv(env[RUNTIME_ENV_KEY]);

  if (requested === undefined && rawRequested !== undefined && rawRequested.trim().length > 0) {
    notes.push(
      `KANBANOS_REALM=${rawRequested.trim()} ignored: expected on, read_only or off`,
    );
  }

  if (requested === "off" && runtime === "development") {
    // The one and only path to `off`. It outranks the provision outcome because the
    // operator has explicitly accepted un-isolated execution for this dev session.
    return { mode: "off", banner: REALM_OFF_BANNER, offHonoured: true, notes };
  }
  if (requested === "off") {
    notes.push(
      `KANBANOS_REALM=off ignored: honoured only when KANBANOS_RUNTIME_ENV=development (current: ${runtime})`,
    );
  }

  // Explicit `read_only` only ever narrows: honoured in every runtime, whatever
  // provisioning produced, and never wider than the fail-closed outcome below.
  if (requested === "read_only") {
    notes.push("read-only session: KANBANOS_REALM=read_only requested");
    return { mode: "read_only", offHonoured: false, notes };
  }

  // Fail closed: anything but a proven-active Realm is read-only. A failed or impossible
  // provision can never become `off` here — there is no code path from failure to host
  // execution, and an explicit `on` request cannot widen past an unproven provision.
  if (provision.kind === "active") return { mode: "on", offHonoured: false, notes };
  if (requested === "on") {
    notes.push(
      "KANBANOS_REALM=on requested but provisioning did not produce an active Realm; staying read-only (fail closed)",
    );
  }
  notes.push(
    `read-only session: ${provision.kind === "creation_failed" || provision.kind === "unsupported_platform" ? provision.reason : "workspace is not a git work tree"}`,
  );
  return { mode: "read_only", offHonoured: false, notes };
}

export interface RealmEnvOverlayResolution {
  /**
   * Overlay for a child process env: the canonical honoured `KANBANOS_REALM`
   * value, or `undefined` to strip the key (unset, unknown, or an `off` that
   * this runtime does not honour).
   */
  readonly envOverlay: Readonly<Record<string, string | undefined>>;
  /** True exactly when a development-only `off` was honoured (see `resolveRealmMode`). */
  readonly offHonoured: boolean;
  /** Present exactly when `offHonoured`: the banner the caller must surface at `warn`. */
  readonly banner?: string;
  /** Human-readable notes for the log (ignored values and why). */
  readonly notes: readonly string[];
}

/**
 * Startup routing for `KANBANOS_REALM` (spec rule 7): decides which honoured
 * value, if any, may reach a child process env. The dev-only `off` survives
 * only in development; elsewhere it is stripped and reported ignored, so no
 * caller can widen policy by forwarding the raw operator value. Pure: reads
 * only the env record it is given and writes nothing.
 */
export function resolveRealmEnvOverlay(
  env: Readonly<Record<string, string | undefined>>,
): RealmEnvOverlayResolution {
  const notes: string[] = [];
  const rawRequested = env[REALM_ENV_KEY];
  const requested = parseRealmModeEnv(rawRequested);
  const runtime = normalizeRuntimeEnv(env[RUNTIME_ENV_KEY]);

  if (requested === "off" && runtime === "development") {
    return {
      envOverlay: { [REALM_ENV_KEY]: realmModeEnvValue("off") },
      offHonoured: true,
      banner: REALM_OFF_BANNER,
      notes,
    };
  }
  if (requested === "off") {
    notes.push(
      `KANBANOS_REALM=off ignored: honoured only when KANBANOS_RUNTIME_ENV=development (current: ${runtime})`,
    );
  } else if (requested === undefined && rawRequested !== undefined && rawRequested.trim().length > 0) {
    notes.push(
      `KANBANOS_REALM=${rawRequested.trim()} ignored: expected on, read_only or off`,
    );
  }
  if (requested === "read_only") {
    notes.push("KANBANOS_REALM=read_only: Realm session starts read-only");
  }
  const honoured =
    requested === "on" || requested === "read_only" ? realmModeEnvValue(requested) : undefined;
  return { envOverlay: { [REALM_ENV_KEY]: honoured }, offHonoured: false, notes };
}

/** Guard for port construction: Realm ports must never be built for an `off` session. */
export function assertRealmPortsAllowed(mode: RealmMode): void {
  if (mode === "off") {
    throw new RealmRefusal({
      code: "unsupported_sandbox_disable",
      message:
        "Realm ports cannot be constructed when Realm mode is off; the host ports own that session",
    });
  }
}
