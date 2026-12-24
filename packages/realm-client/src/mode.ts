import { RealmRefusal } from "./errors.js";

/**
 * RealmMode resolution (spec rule 7). Pure: it reads only the env record it is given and
 * the provision outcome, and it writes nothing — the dev-only off switch is never
 * persisted, by construction (this module has no filesystem access at all).
 */
export type RealmMode = "on" | "read_only" | "off";

/** Mirrors the shared runtime-env names owned by `@kanbanos/shared`. */
export type RuntimeEnvName = "development" | "production" | "test";

export const REALM_ENV_KEY = "KANBANOS_REALM";
export const RUNTIME_ENV_KEY = "KANBANOS_RUNTIME_ENV";

/**
 * Env keys that request disabling Realm as a connector. Startup treats them
 * as Realm disable attempts (`collectConnectorDisableAttempts`), so a
 * per-session/child env must never carry them verbatim: the overlay strips
 * them (case-insensitively) instead of letting a spawned child honour them
 * and escape the parent session's Realm isolation.
 */
export const REALM_DISABLE_ENV_KEYS = [
  "KANBANOS_DISABLE_REALM",
  "KANBANOS_CONNECTOR_REALM_DISABLED",
] as const;
export const REALM_DISABLE_CONNECTORS_ENV_KEY = "KANBANOS_DISABLE_CONNECTORS";

const REALM_DISABLE_ENV_KEY_SET = new Set<string>(
  REALM_DISABLE_ENV_KEYS.map((key) => key.toLowerCase()),
);

/**
 * Removes Realm-disable keys (and any `realm` token of the bulk disable list)
 * from `result` in place. The rewrite is limited to removing Realm tokens:
 * every other token is preserved verbatim (spelling, case, duplicates and
 * surrounding punctuation) with its original separator, so a child parsing
 * the emitted value with the downstream grammar (`[,\s]+` split + edge
 * strip) records exactly the non-Realm attempts the parent recorded.
 * `;` is not a separator in the downstream grammar (`[,\s]+` split), so a
 * bulk token containing `;` is judged whole (F-5 round-4): a non-Realm token
 * such as `swarm;realm` is preserved verbatim as the same single token the
 * parent collector recorded, never dropped whole or rewritten to a sibling
 * sub-token. Only a whole token whose edge-stripped form is exactly `realm`
 * (e.g. `;realm`, `realm;`) drops. A bulk key whose tokens all drop is
 * deleted (never left present-but-empty, which callers distinguishing unset
 * from empty would read differently).
 */
/**
 * Realm-token test for one bulk token, aligned with the downstream parser
 * (`collectConnectorDisableAttempts`): only a token that is exactly `realm`
 * (case-insensitive) once surrounding punctuation/quotes are stripped
 * (`"realm"`, `(realm)`, `realm_`) is Realm-like. Tokens merely containing
 * `realm` (`realm2`, `myrealmtool`) do not normalise to the `realm`
 * connector id downstream, so they are kept rather than silently losing
 * non-Realm disable tokens. The judgement is exactly the downstream
 * edge-strip (`[^a-z0-9]` at both ends, as in
 * `collectConnectorDisableAttempts`): an alphanumeric-only normalisation
 * (`re-alm`, `r"ealm`) is NOT Realm-like here, because the downstream
 * collector does not record it as `realm` — dropping it would silently
 * lose a non-Realm token with no audit record. A token containing `;` is
 * judged as a whole token here, exactly as the collector records it.
 */
function isRealmLikeBulkToken(token: string): boolean {
  // Strip edges FIRST, then lower-case — exactly the collector's order
  // (`collectConnectorDisableAttempts`). Lower-casing first breaks on
  // U+0130 (`İ` lowercases to `i` + combining dot): `İrealm` would keep a
  // leading `i` and survive, while the collector judges it `realm`.
  const stripped = token.replace(/^[^a-z0-9]+/i, "").replace(/[^a-z0-9]+$/i, "");
  return stripped.toLowerCase() === "realm";
}

/**
 * Prototype-mutator env keys, matched case-insensitively. A spread copy
 * (`{ ...env }`) preserves an own `__proto__` key without polluting, but a
 * later `Object.assign`/spread into a plain object by downstream env
 * handling can then set the prototype. On Windows env names are
 * case-insensitive, so variants like `__Proto__`/`Constructor` would also
 * survive a case-sensitive check and resurrect under a later
 * case-insensitive merge into a lower-cased env record. The sanitiser that
 * owns spawned-child envs therefore deletes these keys fail-closed
 * (case-insensitively, like the neighbouring Realm/ULTRATHINK_HOST keys)
 * instead of passing every non-owned key through.
 */
// F-4: `constructor`/`prototype` (any case) are stripped too: on
// case-insensitive envs a `Constructor`/`Prototype` variant survives a
// case-sensitive check and can shadow/pollute via downstream merges that
// lower-case keys into a prototype chain, even though a plain own
// assignment would only shadow.
const PROTOTYPE_MUTATOR_ENV_KEYS = new Set(
  [
    "__proto__",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
    "constructor",
    "prototype",
  ].map((key) => key.toLowerCase()),
);

export function stripPrototypeMutatorEnvKeys(result: Record<string, string | undefined>): void {
  for (const key of Object.keys(result)) {
    if (PROTOTYPE_MUTATOR_ENV_KEYS.has(key.toLowerCase())) delete result[key];
  }
}

export function stripRealmDisableEnvKeys(result: Record<string, string | undefined>): void {
  stripPrototypeMutatorEnvKeys(result);
  let bulkValue = "";
  // Separator that followed the last kept token of the accumulated value
  // (join separator for the next key, instead of a hardcoded ",").
  // No cross-key dedup: every variant's non-Realm tokens are preserved
  // verbatim, exactly as duplicates within one key are, so a child parses
  // the same toggle attempts the parent applied (a variant-only `SWARM`
  // after a canonical `swarm` must not silently drop).
  let bulkTrailingSeparator = "";
  let sawBulkDisableList = false;
  const undefinedBulkKeys: string[] = [];
  // F-6 round-2: deterministic merge order independent of Object.keys
  // insertion order — canonical bulk key first, then variants sorted by
  // (lower-cased, exact) key spelling.
  const orderedKeys = Object.keys(result).sort((a, b) => {
    const rank = (k: string): number => (k === REALM_DISABLE_CONNECTORS_ENV_KEY ? 0 : 1);
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    return rank(a) - rank(b) || (la < lb ? -1 : la > lb ? 1 : a < b ? -1 : a > b ? 1 : 0);
  });
  for (const key of orderedKeys) {
    const lower = key.toLowerCase();
    if (REALM_DISABLE_ENV_KEY_SET.has(lower)) {
      delete result[key];
    } else if (lower === REALM_DISABLE_CONNECTORS_ENV_KEY.toLowerCase()) {
      if (result[key] === undefined) {
        // F-7: a present-but-undefined bulk key carries no tokens and is
        // indistinguishable from unset for consumers; delete it uniformly
        // (never resurrect it as a canonical present-but-empty key).
        undefinedBulkKeys.push(key);
        continue;
      }
      sawBulkDisableList = true;
      const parts = (result[key] ?? "").split(/([,\s]+)/);
      // F-5 round-4: rebuild per primary token (`[,\s]+`-delimited), kept
      // verbatim. A token containing `;` is one token parent-side (`;` is
      // not a separator there), so a non-Realm `;` token survives whole and
      // verbatim (`swarm;realm,core` -> `swarm;realm,core`, `swarm;` ->
      // `swarm;`), receiving in the child exactly the single verbatim token
      // the parent applied; only a whole Realm-like token drops.
      const keptClusters: {
        text: string;
        clusterSeparator: string;
        leadingSeparator: string;
      }[] = [];
      let previousSeparator = "";
      for (let index = 0; index < parts.length; index += 2) {
        const token = parts[index] ?? "";
        const separator = parts[index + 1] ?? "";
        const leadingSeparator = previousSeparator;
        previousSeparator = separator;
        if (token.length === 0) continue;
        // F-5 round-4: judge the whole `[,\s]+` token (including any `;`)
        // exactly as the parent collector recorded it; a non-Realm token
        // is kept verbatim below, a whole Realm-like token drops.
        if (isRealmLikeBulkToken(token)) continue;
        keptClusters.push({ text: token, clusterSeparator: separator, leadingSeparator });
      }
      // No cross-key dedup (see `bulkTrailingSeparator`): tokens from every
      // bulk variant are merged verbatim, duplicates included.
      let rebuilt = "";
      for (let keptIndex = 0; keptIndex < keptClusters.length; keptIndex++) {
        if (keptIndex > 0) {
          rebuilt += keptClusters[keptIndex - 1]!.clusterSeparator || ",";
        }
        rebuilt += keptClusters[keptIndex]!.text;
      }
      if (rebuilt.length > 0) {
        const lastKept = keptClusters[keptClusters.length - 1]!;
        if (bulkValue.length > 0) {
          // F-6 round-2: join with an original separator (the one leading
          // this key's first kept token, else the separator that followed
          // the accumulated value's last kept token), never a hardcoded
          // "," regardless of the originals. A trailing intra-cluster ";"
          // is not a cross-key separator (downstream splits only on
          // `[,\s]+`): it is dropped from `bulkTrailingSeparator` below, so
          // this join falls back to "," instead of merging the next key's
          // first token into the previous token (`swarm;core`). The next
          // key's rebuilt cluster keeps its own leading/trailing `;`
          // (F-6 above), so `swarm;` + `core` joins as `swarm;,core`.
          // F-10: a rebuilt value ending in an intra-cluster `;` must join
          // with `,` regardless of the next key's leading separator, so the
          // next token never merges into the previous cluster; otherwise
          // prefer the next key's leading separator, then the trailing one.
          // F-5 round-3: a `;`-leading next key (e.g. variant `;core`) also
          // forces "," so its cluster is never merged/promoted standalone
          // regardless of any leading separator that key carried.
          const joinSeparator =
            bulkValue.endsWith(";") || rebuilt.startsWith(";")
              ? ","
              : keptClusters[0]!.leadingSeparator ||
                (bulkTrailingSeparator && bulkTrailingSeparator !== ";"
                  ? bulkTrailingSeparator
                  : ",");
          bulkValue += joinSeparator + rebuilt;
        } else {
          bulkValue = rebuilt;
        }
        bulkTrailingSeparator = lastKept.clusterSeparator || "";
      }
      delete result[key];
    }
  }
  if (sawBulkDisableList && bulkValue.length > 0) {
    // Delete undefined bulk keys (incl. a present-but-undefined canonical
    // key) BEFORE assigning the canonical value, else the delete would
    // remove the just-assigned kept tokens.
    for (const key of undefinedBulkKeys) delete result[key];
    // Rebuilt values never end in a `[,\s]` separator (separators are only
    // emitted between kept tokens), so no trailing strip is needed; a
    // trailing `;` is part of a kept verbatim token (`swarm;`, `;swarm;`)
    // and stays (F-5 round-4).
    result[REALM_DISABLE_CONNECTORS_ENV_KEY] = bulkValue;
  } else {
    // F-7: no kept token (realm-only, empty/whitespace/separator-only,
    // or undefined-only): delete every bulk key uniformly. `''` is not
    // equivalent to unset downstream, and assigning it would resurrect a
    // canonical key the input never carried under that name. Defined
    // values (including separator-only `,,`, whose tokens are all empty
    // so `keptClusters`/`bulkValue` stay empty despite
    // `sawBulkDisableList`) were already deleted per-key above; only
    // present-but-undefined keys remain for this loop.
    for (const key of undefinedBulkKeys) delete result[key];
  }
}

/**
 * Audit normalisation for one disable-attempt id: trim, edge-strip
 * `[^a-z0-9]` at both ends, then lower-case — exactly the stripper's realm
 * judgement (`isRealmLikeBulkToken`). Applied only at recording checks
 * (F-8), never to ids returned to toggle consumers, so `_REALM_` audits
 * as `realm` while remaining a harmless no-op toggle verbatim.
 */
export function normalizeConnectorDisableAttemptId(id: string): string {
  return id
    .trim()
    .replace(/^[^a-z0-9]+/i, "")
    .replace(/[^a-z0-9]+$/i, "")
    .toLowerCase();
}

/**
 * Parses a raw `KANBANOS_REALM` value. This module is the single owner of the
 * env mapping (`on|read_only|off`): unknown or empty values parse to
 * `undefined` (treated as unset by callers, reported by `resolveRealmMode`).
 */
export function parseRealmModeEnv(value: string | undefined): RealmMode | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "on" || normalized === "read_only" || normalized === "off") {
    return normalized;
  }
  return undefined;
}

/**
 * The mode an env claims (case-insensitive over ALL `KANBANOS_REALM` key
 * variants), safest-mode precedence `read_only > off > on`, or `undefined`
 * when unset/unknown. Single shared derivation: `applyRealmEnvOverlay`
 * and the entrypoint's per-session claim/needs checks must not diverge.
 */
export function realmModeClaimFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): RealmMode | undefined {
  const claimed = new Set<RealmMode>();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() !== REALM_ENV_KEY.toLowerCase()) continue;
    const mode = parseRealmModeEnv(env[key]);
    if (mode !== undefined) claimed.add(mode);
  }
  if (claimed.has("read_only")) return "read_only";
  if (claimed.has("off")) return "off";
  if (claimed.has("on")) return "on";
  return undefined;
}

/** True when any `KANBANOS_REALM` case variant parses to `on` (conflict check for an `off` claim). */
function hasOnRealmClaim(env: Readonly<Record<string, string | undefined>>): boolean {
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() !== REALM_ENV_KEY.toLowerCase()) continue;
    if (parseRealmModeEnv(env[key]) === "on") return true;
  }
  return false;
}

/**
 * F-4: true when any `KANBANOS_REALM` variant carries a non-empty value that
 * parses to no recognised mode. Like an unknown runtime variant (which
 * fails closed to production), an unknown realm variant may be an intended
 * widening under a spelling this build does not know, so it must block
 * honouring a sibling `off` claim — otherwise `KANBANOS_REALM=off` +
 * `kanbanos_realm=bogus` + development honours off despite the conflict.
 */
function hasUnknownRealmClaim(env: Readonly<Record<string, string | undefined>>): boolean {
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() !== REALM_ENV_KEY.toLowerCase()) continue;
    const raw = env[key];
    if (raw !== undefined && raw.trim().length > 0 && parseRealmModeEnv(raw) === undefined) {
      return true;
    }
  }
  return false;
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

/**
 * Runtime claimed by an env over ALL `KANBANOS_RUNTIME_ENV` key variants,
 * safest first (`production > test > development`): only `development`
 * unlocks the dev-only `off`, so any non-development variant claim wins.
 * Empty/unknown variants are ignored (as in `realmModeClaimFromEnv`);
 * with no recognised claim the runtime falls back to `production`.
 */
function runtimeEnvClaimFromEnv(env: Readonly<Record<string, string | undefined>>): RuntimeEnvName {
  const claimed = new Set<RuntimeEnvName>();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() !== RUNTIME_ENV_KEY.toLowerCase()) continue;
    const normalized = env[key]?.trim().toLowerCase();
    if (normalized === "development" || normalized === "production" || normalized === "test") {
      claimed.add(normalized);
    } else if (normalized !== undefined && normalized.length > 0) {
      // F-6: an unknown non-empty runtime variant fails closed to
      // production, so it cannot let a sibling `development` claim
      // honour the dev-only off.
      claimed.add("production");
    }
  }
  if (claimed.has("production")) return "production";
  if (claimed.has("test")) return "test";
  if (claimed.has("development")) return "development";
  return "production";
}

/**
 * Explicit `read_only` falls through to the provision-derived mode
 * (`on` when active) by default — the pre-existing contract for direct
 * callers with a raw env. Only an explicit
 * `honourExplicitReadOnly: true` opt-in (the protocol entrypoint, for
 * envs produced by `applyRealmEnvOverlay`/`buildPerSessionRealmEnv`)
 * honours the explicit narrowing over a proven-active provision.
 * `on` always still requires a proven-active provision.
 */
export function resolveRealmMode(
  env: Readonly<Record<string, string | undefined>>,
  provision: ProvisionOutcome,
  options?: { readonly honourExplicitReadOnly?: boolean },
): RealmModeResolution {
  const notes: string[] = [];
  // F-6: only the canonical key honours `off`/`read_only` here (pre-PR
  // contract); case-variant spellings previously read as unset must not
  // expand the dev-only off switch. Variants still fail-close below via
  // the on/unknown conflict checks. The overlay claim remains variant-aware.
  const requested = parseRealmModeEnv(env[REALM_ENV_KEY]);
  // F-5: conflict check on the variant-aware claim, not only canonical-off:
  // canonical on + variant off must also fail closed (canonical on alone
  // would otherwise fall through to the provision-derived mode).
  if (realmModeClaimFromEnv(env) === "off" && (hasOnRealmClaim(env) || hasUnknownRealmClaim(env))) {
    notes.push(
      "KANBANOS_REALM conflicting on/off/unknown claims across case variants: staying read-only (fail closed)",
    );
    return { mode: "read_only", offHonoured: false, notes };
  }
  if (requested === "off") {
    // F-5: an `off` claim beside any `on` variant is a conflict, and the
    // least-isolating value must not win: never honour the dev-only `off`
    // here. Fail closed to `read_only`, matching the overlay's off+on
    // mapping for routed-on plans, instead of widening past a canonical `on`.
    if (hasOnRealmClaim(env) || hasUnknownRealmClaim(env)) {
      notes.push(
        "KANBANOS_REALM conflicting on/off/unknown claims across case variants: staying read-only (fail closed)",
      );
      return { mode: "read_only", offHonoured: false, notes };
    }
  }
  let rawRequested: string | undefined;
  if (requested === undefined) {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() !== REALM_ENV_KEY.toLowerCase()) continue;
      const raw = env[key];
      if (raw !== undefined && raw.trim().length > 0) {
        rawRequested = raw;
        break;
      }
    }
  }
  // F-4 round-4: only canonical `development` unlocks off, matching the
  // canonical-only `requested` above. A case-variant `development` runtime
  // alone must not honour a canonical off; non-development variant claims
  // still fail closed via the safest-mode claim.
  const runtimeClaim = runtimeEnvClaimFromEnv(env);
  const runtime: RuntimeEnvName =
    runtimeClaim === "development" && normalizeRuntimeEnv(env[RUNTIME_ENV_KEY]) === "development"
      ? "development"
      : runtimeClaim === "development"
        ? "production"
        : runtimeClaim;

  if (requested === undefined && rawRequested !== undefined && rawRequested.trim().length > 0) {
    notes.push(`KANBANOS_REALM=${rawRequested.trim()} ignored: expected on, read_only or off`);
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

  // Explicit `read_only` is honoured only on the explicit opt-in
  // (`honourExplicitReadOnly: true`, used by the entrypoint for overlay
  // pins). By default (undefined/false) a direct caller keeps the
  // pre-existing provision-derived contract: fall through below.
  if (requested === "read_only" && options?.honourExplicitReadOnly === true) {
    notes.push("read-only session: KANBANOS_REALM=read_only requested");
    return { mode: "read_only", offHonoured: false, notes };
  }
  if (requested === "read_only") {
    notes.push(
      "KANBANOS_REALM=read_only fall-through (honourExplicitReadOnly not true): provision-derived mode",
    );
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
  /** Canonical runtime from the startup env; per-session env must be rewritten to this value. */
  readonly runtimeEnv: RuntimeEnvName;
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
 * only the env record it is given and writes nothing. Both owned keys are
 * read case-insensitively over ALL variants, via the shared
 * `realmModeClaimFromEnv` safest-mode derivation (`read_only > off > on`)
 * and the analogous runtime claim, so this plan cannot disagree with
 * `applyRealmEnvOverlay` on a case-variant startup env.
 */
export function resolveRealmEnvOverlay(
  env: Readonly<Record<string, string | undefined>>,
): RealmEnvOverlayResolution {
  const notes: string[] = [];
  const requested = realmModeClaimFromEnv(env);
  // Preserve the unknown-value note: the first non-empty variant value
  // that no recognised mode claimed.
  let rawRequested: string | undefined;
  if (requested === undefined) {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() !== REALM_ENV_KEY.toLowerCase()) continue;
      const raw = env[key];
      if (raw !== undefined && raw.trim().length > 0) {
        rawRequested = raw;
        break;
      }
    }
  }
  // Canonical-only development gate (same as `resolveRealmMode`): a
  // variant-only `development` runtime must not honour an `off` claim;
  // non-development variant claims still fail closed via the safest claim.
  const runtimeClaim = runtimeEnvClaimFromEnv(env);
  const runtime: RuntimeEnvName =
    runtimeClaim === "development" && normalizeRuntimeEnv(env[RUNTIME_ENV_KEY]) === "development"
      ? "development"
      : runtimeClaim === "development"
        ? "production"
        : runtimeClaim;

  // F-4: same alsoOn fail-closed guard as `resolveRealmMode`: conflicting
  // on+off variants must not honour the dev-only off through the overlay
  // (the main entrypoint path), so emit canonical read_only instead.
  if (requested === "off" && (hasOnRealmClaim(env) || hasUnknownRealmClaim(env))) {
    notes.push(
      "KANBANOS_REALM conflicting on/off/unknown claims across case variants: staying read-only (fail closed)",
    );
    return {
      envOverlay: { [REALM_ENV_KEY]: realmModeEnvValue("read_only") },
      runtimeEnv: runtime,
      offHonoured: false,
      notes,
    };
  }
  if (requested === "off" && runtime === "development") {
    return {
      envOverlay: { [REALM_ENV_KEY]: realmModeEnvValue("off") },
      runtimeEnv: runtime,
      offHonoured: true,
      banner: REALM_OFF_BANNER,
      notes,
    };
  }
  if (requested === "off") {
    notes.push(
      `KANBANOS_REALM=off ignored: honoured only when KANBANOS_RUNTIME_ENV=development (current: ${runtime})`,
    );
  } else if (
    requested === undefined &&
    rawRequested !== undefined &&
    rawRequested.trim().length > 0
  ) {
    notes.push(`KANBANOS_REALM=${rawRequested.trim()} ignored: expected on, read_only or off`);
  }
  if (requested === "read_only") {
    notes.push("KANBANOS_REALM=read_only: Realm session starts read-only");
  }
  if (requested === "on") {
    // Forward `on` canonically (prior passthrough contract). This cannot widen:
    // downstream `resolveRealmMode` still requires a proven-active provision
    // for `on` and fails closed to `read_only` otherwise.
    notes.push(
      "KANBANOS_REALM=on requested: forwarded canonically; downstream on still requires a proven active Realm (fail closed)",
    );
  }
  const honoured =
    requested === "read_only" || requested === "on" ? realmModeEnvValue(requested) : undefined;
  return {
    envOverlay: { [REALM_ENV_KEY]: honoured },
    runtimeEnv: runtime,
    offHonoured: false,
    notes,
  };
}

/**
 * Applies a startup routing plan to any env record (plugin child env or
 * per-session app env). Both Realm keys are owned by the plan:
 * `KANBANOS_RUNTIME_ENV` is rewritten to the startup runtime (never left
 * verbatim, so a per-session `development` cannot make a downstream `off`
 * honourable), and `KANBANOS_REALM` is rewritten to the honoured value.
 * No caller-supplied widening value is ever preserved — not `on`, `off`,
 * or unknown. The single caller value that survives is a deliberate
 * per-session `read_only` narrowing (safest-mode precedence over ALL
 * case variants — `read_only > off > on`, same as
 * `perSessionRealmClaim`; empty/unknown variants are ignored):
 * `read_only` only
 * ever narrows, so it wins over every plan — a honoured dev-only `off`
 * plan, a routed `on` plan, an unset plan, and the missing-plan
 * fail-closed pin alike — keeping the narrowing visible in the plain
 * app env for non-plugin sessions and downstream env readers, not only
 * in a re-derived per-session plugin env. Otherwise the effective value
 * comes solely from the plan; with no honoured startup value the key is
 * deleted, so downstream mode is re-derived from its own provision.
 * Pins this overlay emits are honoured by `resolveRealmMode` only when
 * the caller opts in with `honourExplicitReadOnly: true` (see there);
 * by default `resolveRealmMode` falls through to the provision-derived
 * mode for a direct startup env.
 * A missing plan (routing threw before computing one) forces `read_only`
 * and deletes `KANBANOS_RUNTIME_ENV` (leaving it unset) fail-closed: the
 * runtime was never proven at startup, so no production claim is fabricated
 * and the per-session/caller value must not be trusted — a caller
 * `development` would open downstream dev-only gates keyed on runtime alone.
 * Omitted-options asymmetry (F-11, intentional): with `hasStartupRealmPlugin`
 * omitted, a caller `read_only` narrowing still wins (`!== true`), but a
 * caller `off` alone does NOT synthesise `read_only` over a routed `on` —
 * that requires explicit `hasStartupRealmPlugin: false`. Omission never honours `off`.
 * Owned keys are removed case-insensitively first (Windows env names are
 * case-insensitive), so a case-variant key cannot resurrect a stripped value.
 * Realm-disable keys (`KANBANOS_DISABLE_REALM`,
 * `KANBANOS_CONNECTOR_REALM_DISABLED`, and any `realm` token in
 * `KANBANOS_DISABLE_CONNECTORS`) are likewise stripped case-insensitively on
 * every path: startup records them as disable attempts, and a per-session
 * env carrying them verbatim would let a spawned child disable Realm while
 * the parent session stays provisioned. Callers that need the audit trail
 * must collect/record attempts from the raw env themselves (the entrypoint
 * does so per-session); this overlay only sanitises.
 */
export function applyRealmEnvOverlay(
  env: Readonly<Record<string, string | undefined>>,
  plan: RealmEnvOverlayResolution | undefined,
  options?: { readonly hasStartupRealmPlugin?: boolean },
): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = { ...env };
  // Strip prototype-mutator keys immediately after the spread (F-7), before
  // any downstream merge of this copy can pollute a prototype.
  stripPrototypeMutatorEnvKeys(result);
  // A caller-supplied `read_only` is a narrowing that must survive every
  // plan (see doc comment); capture it before the owned keys are stripped
  // below. Precedence is the shared safest-mode rule over ALL case
  // variants (`read_only > off > on`, as in `perSessionRealmClaim`):
  // any variant parsing to `read_only` narrows; empty/unknown variants
  // parse to `undefined` and neither narrow nor block narrowing.
  const callerClaim = realmModeClaimFromEnv(env);
  const callerNarrowedToReadOnly = callerClaim === "read_only";
  for (const key of Object.keys(result)) {
    const lower = key.toLowerCase();
    if (lower === REALM_ENV_KEY.toLowerCase() || lower === RUNTIME_ENV_KEY.toLowerCase()) {
      delete result[key];
    }
  }
  stripRealmDisableEnvKeys(result);
  // F-6/F-7 coupling: a caller narrowing survives every plan EXCEPT when
  // a startup plugin already exists (`hasStartupRealmPlugin: true`, the
  // only suppressing case) — then the session must keep the routed value
  // its startup plugin was built with (honoured-off `off` or routed `on`),
  // not diverge to a plugin-less `read_only` claim. With no startup
  // plugin the entrypoint provisions a per-session plugin for the
  // narrowing, so `read_only` stands.
  // F-4: absence (`undefined`, the direct-caller/test default) is NOT the
  // startup-plugin case: only an explicit `hasStartupRealmPlugin: true`
  // suppresses the narrowing. Requiring explicit `false` would ignore
  // caller `read_only` for every omitted-options caller (unset plan
  // deletes it, routed-on yields `on`, honoured dev-off yields `off`),
  // contradicting the documented narrowing-wins contract above.
  if (callerNarrowedToReadOnly && options?.hasStartupRealmPlugin !== true) {
    result[REALM_ENV_KEY] = realmModeEnvValue("read_only");
    // F-5: pin production fail-closed when there is no plan (never leave
    // unset, which non-normalizeRuntimeEnv readers could read differently).
    result[RUNTIME_ENV_KEY] = plan !== undefined ? plan.runtimeEnv : "production";
    return result;
  }
  if (plan === undefined) {
    // Unknown startup intent: force the narrowing mode instead of stripping
    // to unset, which downstream would resolve to `on` for an active
    // provision; pin the runtime to production (never trust the caller
    // runtime, never leave unset — F-5).
    result[REALM_ENV_KEY] = realmModeEnvValue("read_only");
    result[RUNTIME_ENV_KEY] = "production";
    return result;
  }
  result[RUNTIME_ENV_KEY] = plan.runtimeEnv;
  const routed = parseRealmModeEnv(plan.envOverlay[REALM_ENV_KEY]);
  let effective: RealmMode | undefined;
  if (routed === "read_only") effective = "read_only";
  else if (plan.offHonoured || routed === "off")
    // F-4 round-3: an unknown non-empty realm variant coexisting with a
    // caller `off` claim pins read_only here too, not only in
    // `resolveRealmMode`/`resolveRealmEnvOverlay`, so the dev-only off
    // never leaks through this overlay unpinned.
    effective = callerClaim === "off" && hasUnknownRealmClaim(env) ? "read_only" : "off";
  else if (routed === "on")
    // F-5 round-2: a caller `off` synthesises a `read_only` claim here only
    // when the caller explicitly has no startup plugin (`=== false`, which
    // makes the entrypoint provision a backing per-session plugin). With a
    // startup plugin — explicit `true`, or omitted by a direct caller that
    // shares that plugin — the routed `on` stands, so the env never
    // advertises `read_only` backed by a plugin built with routed `on`
    // (mirrors the read_only-narrowing suppression above).
    effective =
      callerClaim === "off" && options?.hasStartupRealmPlugin === false ? "read_only" : "on";
  if (effective === undefined) delete result[REALM_ENV_KEY];
  else result[REALM_ENV_KEY] = realmModeEnvValue(effective);
  return result;
}

/** Sink for Realm connector disable attempts: plugin seam, or an audit-log closure when no plugin is registered. */
export interface RealmDisableAttemptSink {
  record(source: string): void;
}

/**
 * Records every collected Realm disable attempt through `sink`, regardless of
 * how the session was routed (including a honoured-off session with no
 * plugin). Returns the recorded sources. Callers must invoke this
 * unconditionally for every startup, not only when a plugin exists.
 * `options.onRecorded` fires after each successful `sink.record`, before the
 * next attempt: when the sink throws mid-loop the return value is lost, so
 * callers that retry on failure must collect partial progress through it
 * instead of assuming nothing was recorded. It is notification only — a
 * throwing `onRecorded` is isolated (F-3): the source the sink already
 * recorded stays recorded, remaining attempts are still recorded, and the
 * callback error never masquerades as a sink failure.
 */
export function recordRealmDisableAttempts(
  attempts: readonly {
    readonly id: string;
    readonly source: string;
    readonly auditOnly?: boolean;
  }[],
  sink: RealmDisableAttemptSink,
  options?: { readonly onRecorded?: (source: string, id: string) => void },
): string[] {
  const recorded: string[] = [];
  // No dedup by source: every collected Realm attempt is recorded, even
  // when several attempts legitimately share one source (duplicate
  // `--disable-connector` flags, case-variant bulk keys normalised to
  // one source by an older collector). The collector produced each
  // attempt and the toggle was applied each time, so collapsing them
  // here would silently lose attempts from the audit trail.
  for (const attempt of attempts) {
    // F-8: audit normalisation (edge-strip + lower-case) lives here, not
    // in the collector, so verbatim toggle ids cannot escape the audit.
    // Audit-only (case-variant-key) attempts still record: `auditOnly`
    // only bars toggle application (in `startConnectorBoot`), never audit.
    if (normalizeConnectorDisableAttemptId(attempt.id) !== "realm") continue;
    sink.record(attempt.source);
    recorded.push(attempt.source);
    try {
      options?.onRecorded?.(attempt.source, attempt.id);
    } catch {
      // Notification only (F-3): sink already recorded this source; do not
      // abort the loop or treat the callback throw as a recording failure.
    }
  }
  return recorded;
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
