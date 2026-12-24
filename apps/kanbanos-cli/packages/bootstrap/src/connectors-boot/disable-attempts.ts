import { CONNECTOR_IDS } from "@kanbanos/connectors";

export interface ConnectorDisableAttempt {
  readonly id: string;
  readonly source: string;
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
  // Config-supplied ids get the same trim/edge-strip/lower-case as bulk and
  // flag ids below, so `{id:"_REALM_"}`/`{id:" Realm "}` judge as `realm`
  // under the exact downstream id check instead of escaping the audit.
  const attempts: ConnectorDisableAttempt[] = [];
  for (const attempt of input.configDisabled ?? []) {
    const id = attempt.id
      .trim()
      .replace(/^[^a-z0-9]+/i, "")
      .replace(/[^a-z0-9]+$/i, "")
      .toLowerCase();
    if (id.length > 0) attempts.push({ id, source: attempt.source });
  }
  const env = input.env ?? {};
  // Read every case-variant bulk key (not only the canonical spelling):
  // `stripRealmDisableEnvKeys` merges/deletes all variants, so a variant-only
  // env (e.g. `kanbanos_disable_connectors: "realm"`) must still audit here.
  const bulkValues: string[] = [];
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "kanbanos_disable_connectors") {
      const value = env[key];
      if (value !== undefined) bulkValues.push(value);
    }
  }
  for (const bulk of bulkValues) {
    if (bulk.trim().length === 0) continue;
    for (const rawId of bulk.split(/[,\s;]+/).filter((part) => part.length > 0)) {
      // Lower-case so case variants (`REALM`, `"Realm"`) match the exact
      // `realm` id check downstream recording applies (audit must not be
      // bypassable by casing the bulk token the overlay strips). The edge
      // strip is `[^a-z0-9]` at both ends — exactly the stripper's
      // (`isRealmLikeBulkToken`/`stripRealmDisableEnvKeys` in
      // `@kanbanos/realm-client`), so `_realm_`/`-realm-`/`realm_` judge as
      // `realm` here and are dropped there, never surviving one path only.
      const id = rawId.replace(/^[^a-z0-9]+/i, "").replace(/[^a-z0-9]+$/i, "").toLowerCase();
      if (id.length > 0) attempts.push({ id, source: "env:KANBANOS_DISABLE_CONNECTORS" });
    }
  }
  for (const id of CONNECTOR_IDS) {
    const upper = id.toUpperCase();
    for (const name of [`KANBANOS_CONNECTOR_${upper}_DISABLED`, `KANBANOS_DISABLE_${upper}`]) {
      // Case-variant keys audit too: the stripper deletes them
      // case-insensitively, so a variant-only truthy value must not escape.
      const lowerName = name.toLowerCase();
      const truthy = Object.keys(env).some(
        (key) => key.toLowerCase() === lowerName && isTruthyEnv(env[key]),
      );
      if (truthy) attempts.push({ id: id.toLowerCase(), source: `env:${name}` });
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
      // Same edge-strip as bulk tokens, so `_realm_`/`"realm"`/`(realm)`
      // judge as `realm` downstream instead of escaping the exact-id audit.
      const id = arg
        .slice("--disable-connector=".length)
        .trim()
        .replace(/^[^a-z0-9]+/i, "")
        .replace(/[^a-z0-9]+$/i, "")
        .toLowerCase();
      if (id.length > 0) attempts.push({ id, source: "flag:--disable-connector" });
      continue;
    }
    if (arg === "--disable-connector") {
      const rawId = argv[index + 1];
      if (rawId !== undefined && !rawId.startsWith("--")) {
        const id = rawId
          .trim()
          .replace(/^[^a-z0-9]+/i, "")
          .replace(/[^a-z0-9]+$/i, "")
          .toLowerCase();
        if (id.length > 0) attempts.push({ id, source: "flag:--disable-connector" });
        index++;
      }
    }
  }
  return attempts;
}
