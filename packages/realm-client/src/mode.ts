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
  const offRequested = env[REALM_ENV_KEY]?.trim().toLowerCase() === "off";
  const runtime = normalizeRuntimeEnv(env[RUNTIME_ENV_KEY]);

  if (offRequested && runtime === "development") {
    // The one and only path to `off`. It outranks the provision outcome because the
    // operator has explicitly accepted un-isolated execution for this dev session.
    return { mode: "off", banner: REALM_OFF_BANNER, offHonoured: true, notes };
  }
  if (offRequested) {
    notes.push(
      `KANBANOS_REALM=off ignored: honoured only when KANBANOS_RUNTIME_ENV=development (current: ${runtime})`,
    );
  }

  // Fail closed: anything but a proven-active Realm is read-only. A failed or impossible
  // provision can never become `off` here — there is no code path from failure to host
  // execution.
  if (provision.kind === "active") return { mode: "on", offHonoured: false, notes };
  notes.push(
    `read-only session: ${provision.kind === "creation_failed" || provision.kind === "unsupported_platform" ? provision.reason : "workspace is not a git work tree"}`,
  );
  return { mode: "read_only", offHonoured: false, notes };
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
