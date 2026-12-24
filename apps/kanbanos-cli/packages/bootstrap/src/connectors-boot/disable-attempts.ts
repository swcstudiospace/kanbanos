import { CONNECTOR_IDS } from "@kanbanos/connectors";

export interface ConnectorDisableAttempt {
  readonly id: string;
  readonly source: string;
  /**
   * F-4: true for case-variant env-key spellings. Those audit (the stripper
   * deletes variants case-insensitively) but must not widen toggle scope:
   * on case-sensitive platforms only the canonical key was ever read, so
   * `startConnectorBoot` skips audit-only attempts when applying toggles.
   */
  readonly auditOnly?: boolean;
}

function isTruthyEnv(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

/**
 * Collects connector disable requests from env vars and CLI flags (applied as user toggles). There is no
 * `connectors` key in the CLI config schema (`adapters/src/config/schema.ts`, verified),
 * so config-file attempts can only arrive through the caller-supplied `configDisabled`
 * list; env and flags are the seams that exist today.
 */
export function collectConnectorDisableAttempts(input: {
  readonly env?: NodeJS.ProcessEnv;
  readonly argv?: readonly string[];
  readonly configDisabled?: readonly ConnectorDisableAttempt[];
}): ConnectorDisableAttempt[] {
  // F-8: ids are returned verbatim (trim only) because these attempts are
  // also applied as connector toggles by `startConnectorBoot`. Lower-casing
  // or edge-stripping here would silently turn harmless no-op tokens
  // (`myTOOL`, `_swarm_`, `"swarm"`) into real toggles. Audit
  // normalisation lives at the recording check instead
  // (`normalizeConnectorDisableAttemptId` in `@kanbanos/realm-client`),
  // so `_REALM_` still audits as `realm` without toggling anything extra.
  const attempts: ConnectorDisableAttempt[] = [];
  // F-8: dedupe env attempts by canonical lower-cased env name + id across
  // case-variant spellings (first spelling wins); duplicates under the same
  // spelling (e.g. repeated bulk tokens) are preserved.
  const seenEnvVariant = new Map<string, string>();
  const pushEnvAttempt = (
    id: string,
    key: string,
    canonicalLower: string,
    canonicalExact: string,
  ): void => {
    // F-8: dedupe on the audit-normalised id (edge-strip + lower-case), not
    // the verbatim token: bulk `realm` (canonical key) and `REALM` (variant
    // key) are one logical attempt and must not double-count in the audit,
    // matching the per-connector path whose ids are already canonical.
    // The returned attempt keeps the verbatim id (see above).
    const auditId = id
      .replace(/^[^a-z0-9]+/i, "")
      .replace(/[^a-z0-9]+$/i, "")
      .toLowerCase();
    const dedupKey = `${canonicalLower}\0${auditId}`;
    const firstKey = seenEnvVariant.get(dedupKey);
    // F-6 round-3 (intentional, documented): a later different-spelling
    // duplicate is dropped entirely, so the audit trail records only the
    // first (canonical-first-sorted) spelling for one logical attempt.
    // On case-insensitive platforms the canonical attempt already
    // toggles/audits the same id; the variant spelling adds no second
    // logical toggle, so no toggle-causing attempt is lost.
    if (firstKey !== undefined && firstKey !== key) return;
    if (firstKey === undefined) seenEnvVariant.set(dedupKey, key);
    attempts.push({
      id,
      source: `env:${key}`,
      ...(key === canonicalExact ? {} : { auditOnly: true }),
    });
  };
  for (const attempt of input.configDisabled ?? []) {
    // F-15: verbatim (no trim, no empty-drop) as pre-PR: trimming ` realm `
    // into `realm` widened toggle scope vs the registry's exact match.
    // F-6: preserve auditOnly so an audit-only attempt fed back through
    // configDisabled does not become toggle-capable in startConnectorBoot.
    attempts.push({
      id: attempt.id,
      source: attempt.source,
      ...(attempt.auditOnly === true ? { auditOnly: true } : {}),
    });
  }
  const env = input.env ?? {};
  // Read every case-variant bulk key (not only the canonical spelling):
  // `stripRealmDisableEnvKeys` merges/deletes all variants, so a variant-only
  // env (e.g. `kanbanos_disable_connectors: "realm"`) must still audit here.
  // Keep the actual key spelling: two case-variant bulk keys are two
  // distinct disable requests, so their attempts must not collapse to
  // one canonical source (the canonical key still yields the canonical
  // source, preserving existing source strings for the common case).
  const bulkValues: { readonly key: string; readonly value: string }[] = [];
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "kanbanos_disable_connectors") {
      const value = env[key];
      if (value !== undefined) bulkValues.push({ key, value });
    }
  }
  // Canonical spelling first so first-wins dedupe keeps the toggle-capable
  // canonical attempt when both spellings carry the same id (F-4).
  // F-8: valid total order — canonical first, then (lower-cased, exact)
  // spelling, mirroring `stripRealmDisableEnvKeys`' deterministic merge.
  bulkValues.sort((a, b) => {
    const rank = (k: string): number => (k === "KANBANOS_DISABLE_CONNECTORS" ? 0 : 1);
    const la = a.key.toLowerCase();
    const lb = b.key.toLowerCase();
    return rank(a.key) - rank(b.key) || (la < lb ? -1 : la > lb ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  });
  for (const { key, value: bulk } of bulkValues) {
    if (bulk.trim().length === 0) continue;
    // F-4: split only on the pre-existing grammar (`,`/whitespace). `;` is
    // NOT a separator: `swarm;realm` was one verbatim non-Realm toggle id
    // (no-op) before, and must stay one token so toggle semantics are unchanged.
    for (const rawId of bulk.split(/[,\s]+/).filter((part) => part.length > 0)) {
      // F-8: verbatim token (toggle consumers see the original spelling);
      // case/edge variants audit downstream via
      // `normalizeConnectorDisableAttemptId` at the recording check.
      pushEnvAttempt(rawId, key, "kanbanos_disable_connectors", "KANBANOS_DISABLE_CONNECTORS");
    }
  }
  for (const id of CONNECTOR_IDS) {
    const upper = id.toUpperCase();
    for (const name of [`KANBANOS_CONNECTOR_${upper}_DISABLED`, `KANBANOS_DISABLE_${upper}`]) {
      // Case-variant keys audit too: the stripper deletes them
      // case-insensitively, so a variant-only truthy value must not escape.
      // Emit one attempt per actual truthy key spelling (canonical key
      // yields the canonical source), so duplicate variants cannot
      // collapse into a single audited attempt.
      const lowerName = name.toLowerCase();
      const matchingKeys = Object.keys(env)
        .filter((key) => key.toLowerCase() === lowerName && isTruthyEnv(env[key]))
        .sort((a, b) => {
          const rank = (k: string): number => (k === name ? 0 : 1);
          const la = a.toLowerCase();
          const lb = b.toLowerCase();
          return rank(a) - rank(b) || (la < lb ? -1 : la > lb ? 1 : a < b ? -1 : a > b ? 1 : 0);
        });
      for (const key of matchingKeys) {
        // F-4 round-2: verbatim CONNECTOR_IDS element (F-8 invariant) — toggle
        // consumers must see the same casing as every other source; audit
        // normalisation happens downstream, not here. Case-variant keys are
        // audit-only (see ConnectorDisableAttempt.auditOnly).
        pushEnvAttempt(id, key, lowerName, name);
      }
    }
  }
  const argv = input.argv ?? [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--no-connectors") {
      for (const id of CONNECTOR_IDS) attempts.push({ id, source: "flag:--no-connectors" });
      continue;
    }
    if (arg.startsWith("--disable-connector=")) {
      // F-6: flag ids are trimmed (pre-existing parser contract: ` realm`
      // disabled realm); bulk/env tokens keep verbatim toggle semantics.
      const id = arg.slice("--disable-connector=".length).trim();
      if (id.length > 0) attempts.push({ id, source: "flag:--disable-connector" });
      continue;
    }
    if (arg === "--disable-connector") {
      const rawId = argv[index + 1];
      if (rawId !== undefined && !rawId.startsWith("--")) {
        // F-5: space form pushes the next token verbatim (pre-PR contract);
        // trimming ` realm ` into `realm` would widen toggle scope, and the
        // empty string was pushed rather than dropped. Only the `=` form
        // above trims (its pre-existing contract).
        attempts.push({ id: rawId, source: "flag:--disable-connector" });
        index++;
      }
    }
  }
  return attempts;
}
