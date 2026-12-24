import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  aggregateSlashCommands,
  CONNECTOR_IDS,
  ConnectorRegistry,
  createConnectorAdapter,
  DEFAULT_PRECEDENCE,
  DEFAULT_PROBE_RETRY_INITIAL_MS,
  defaultAdapterDeps,
  hasRetryableFailure,
  nextProbeDelayMs,
  parseConnectorLock,
} from "@kanbanos/connectors";
import type {
  AdapterDeps,
  AggregateResult,
  ConnectorId,
  ConnectorManifest,
  ConnectorSnapshot,
  ConnectorWarning,
} from "@kanbanos/connectors";
import type { CustomCommandRoot, Logger, SkillRoot } from "@kanbanos/contracts";
import { stripPrototypeMutatorEnvKeys, stripRealmDisableEnvKeys } from "@kanbanos/realm-client";

/**
 * Boot wiring for the five built-in connectors (specs/connectors/boot-wiring.md).
 *
 * The protocol entrypoint calls `startConnectorBoot` once per process. Registration is
 * synchronous; the first registry refresh runs in the background so a slow or broken
 * connector can never block agent startup. Health gates capabilities, never boot.
 *
 * Seam note: the startup seam is the exported `runKanbanOSProtocolAgent` in the
 * protocol entrypoint module, and the per-session assembly seam is the exported
 * `createKanbanOSApp`. Refer to seams by exported symbol, not by source filename,
 * so this note cannot drift when modules move.
 */

export const CONNECTORS_ROOT_ENV = "KANBANOS_CONNECTORS_ROOT";
export const CONNECTORS_LOCK_RELATIVE_PATH = "connectors/connectors.lock.json";

/**
 * Connector roots sort ahead of every root the adapters assign themselves: configured
 * roots start at priority 10 and user roots at 30 (`adapters/src/commands/roots.ts`,
 * `adapters/src/skills/roots.ts`), and discovery is first-discovered-wins by ascending
 * priority. Negative priorities therefore make connector commands/skills unshadowable
 * by user or project files no matter where the roots are merged into the root list.
 */
export const CONNECTOR_ROOT_PRIORITY_BASE = -1000;
const ROOT_PRIORITY_STEP = 10;

/**
 * Skill directories shipped inside each connector checkout, relative to the submodule
 * root. The lock file declares command directories but no skill directories, so this
 * table is the one hand-maintained list; every entry was verified present in the
 * pinned checkouts. Directories that disappear in a future bump surface as
 * `skill_root_not_found` diagnostics from the skill adapter, never as a boot failure.
 */
export const CONNECTOR_SKILL_DIRS: Readonly<Record<ConnectorId, readonly string[]>> = {
  core: ["gsd-core/skills", "omp-plugin/skills"],
  ultrathink: ["skills"],
  swarm: ["skills", "omp/skills"],
  substrate: ["packages/miner/skills"],
  realm: ["adapters/prime-agent/skills"],
};

const UNAVAILABLE_REMEDIATION =
  "Set KANBANOS_CONNECTORS_ROOT to a KanbanOS checkout, or run from a source checkout; packaged builds must bundle the connectors/ tree.";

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
  if (ultrathinkEnabled) {
    result[ULTRATHINK_HOST_ENV_KEY] = ULTRATHINK_HOST_ID;
  }
  return result;
}

export type ConnectorBootState =
  | { readonly kind: "starting" }
  | { readonly kind: "active"; readonly snapshot: ConnectorSnapshot }
  | { readonly kind: "unavailable"; readonly reason: string; readonly remediation: string };

export interface ConnectorDisableAttempt {
  readonly id: string;
  readonly source: string;
}

export interface ConnectorBootDeps {
  /** Filesystem/exec deps handed to `createConnectorAdapter` (fakeable in tests). */
  readonly adapterDeps: AdapterDeps;
  readonly readTextFile: (path: string) => Promise<string>;
  readonly pathExists: (path: string) => Promise<boolean>;
}

const defaultBootDeps: ConnectorBootDeps = {
  adapterDeps: defaultAdapterDeps,
  readTextFile: (path) => readFile(path, "utf8"),
  pathExists: async (path) => {
    try {
      await stat(path);
      return true;
    } catch {
      return false;
    }
  },
};

export interface ConnectorBootOptions {
  /** Explicit connectors root (a directory containing `connectors/`). Wins over env and discovery. */
  readonly connectorsRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly argv?: readonly string[];
  /** Directory of this module; root discovery walks up from here (never from the working directory). */
  readonly moduleDir?: string;
  readonly logger: Logger;
  /** Disable requests already collected from a config file by the caller (see `collectConnectorDisableAttempts`); each is applied as a user toggle. */
  readonly disabledConnectors?: readonly ConnectorDisableAttempt[];
  readonly probeTimeoutMs?: number;
  /** Deadline for root resolution + lock read (the pre-probe phase of rootsReady). Defaults to probeTimeoutMs ?? 15_000. */
  readonly resolutionTimeoutMs?: number;
  /** Steady background re-probe cadence after the first refresh round. Defaults to 30_000; 0 disables. */
  readonly refreshIntervalMs?: number;
  /**
   * Delay before the first retry while a tool is retryably failing; it doubles per failing round up to
   * `refreshIntervalMs` (see `nextProbeDelayMs`). Defaults to 2_000.
   */
  readonly failureRetryInitialMs?: number;
  readonly deps?: Partial<ConnectorBootDeps>;
}

/** Surfaces derived from a single ConnectorSnapshot (see ConnectorBootHandle.sessionSurfaces). */
export interface ConnectorSessionSurfaces {
  readonly aggregate?: AggregateResult;
  readonly commandRoots: readonly CustomCommandRoot[];
  readonly skillRoots: readonly SkillRoot[];
  readonly qualifiedNamesByRoot: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly withheldNamesByRoot: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface ConnectorBootHandle {
  /** Latest snapshot, or `undefined` while starting / when no registry could be built. */
  snapshot(): ConnectorSnapshot | undefined;
  state(): ConnectorBootState;
  /** Resolves with the state after the first refresh round settles. Never rejects. */
  readonly ready: Promise<ConnectorBootState>;
  /**
   * Resolves when the first refresh round has settled — i.e. a real
   * snapshot exists and health gating in `commandRoots()`/`skillRoots()`
   * is decided by observed state, not by the pre-snapshot window — or when
   * resolution fails (roots stay empty). Session assembly awaits this, so
   * even the first session receives the health-gated roots; the wait is
   * bounded by the per-connector probe timeout, and later refresh rounds
   * never block session creation. Never rejects.
   */
  readonly rootsReady: Promise<void>;
  /** Runs another refresh round. Resolves `undefined` when no registry exists. Never rejects. */
  refresh(): Promise<ConnectorSnapshot | undefined>;
  /** Stops the background re-probe timer. Idempotent; the handle stays readable afterwards. */
  close(): void;
  /** Resolved directory that contains `connectors/`; `undefined` until resolution succeeds (or when it cannot). */
  connectorsRoot(): string | undefined;
  /** Built-in command roots derived from the lock, ahead of all user/project roots. Empty until the lock is loaded. */
  commandRoots(): readonly CustomCommandRoot[];
  /** Built-in skill roots (see `CONNECTOR_SKILL_DIRS`), ahead of all user/project roots. Empty until the lock is loaded. */
  skillRoots(): readonly SkillRoot[];
  /** Aggregated slash-command table for the latest snapshot; `undefined` before the first snapshot exists. */
  aggregate(builtinNames: ReadonlySet<string>): AggregateResult | undefined;
  /**
   * Per-root qualified renames from the aggregate: for every aggregated
   * command that lost its bare name to another connector (collision
   * losers only — builtin-shadowed names are withheld outright, never
   * renamed), maps root path -> bare name -> qualified
   * `<connector>:<name>`. Discovery renames those markdown copies to the
   * qualified name instead of dropping them, so they stay reachable
   * exactly as the aggregate table promises. Empty before the first
   * snapshot exists.
   */
  qualifiedNamesByRoot(
    builtinNames: ReadonlySet<string>,
  ): ReadonlyMap<string, ReadonlyMap<string, string>>;
  /**
   * Per-root withheld names from the aggregate: names whose aggregate entry
   * is a CODE command. The connector surface hides a same-named markdown
   * file behind its code command, so that file must be withheld in
   * discovery — renamed or not, it can never represent the qualified name
   * (which resolves to the code command) nor claim the bare name.
   */
  withheldNamesByRoot(builtinNames: ReadonlySet<string>): ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * All session/listing surfaces derived from ONE snapshot capture, so a
   * refresh landing mid-assembly cannot mix roots, shadowed names and the
   * collision map from different snapshots. `aggregate` is absent only
   * when no snapshot exists yet (roots are then empty too).
   */
  sessionSurfaces(builtinNames: ReadonlySet<string>): ConnectorSessionSurfaces;
  /**
   * Applies a user toggle (slash command, config reload, flag) to the registry. A disable takes effect on the
   * snapshot immediately; an enable triggers a refresh round so the connector is probed again.
   */
  setEnabled(id: string, enabled: boolean, source: string): void;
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
  const attempts: ConnectorDisableAttempt[] = [...(input.configDisabled ?? [])];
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

/**
 * The highest directory the lock walk may inspect. In a dev checkout that
 * is the filesystem root (depth-capped below). When the module lives
 * under a `node_modules` directory, the trusted tree ends at the owning
 * package's root: everything above `node_modules` is the consuming
 * workspace, and a lock planted there must never be adopted as
 * scope:"system" roots.
 */
function trustedWalkCeiling(startDir: string): string {
  const resolved = resolve(startDir);
  const segments = resolved.split(sep);
  const nodeModulesIndex = segments.lastIndexOf("node_modules");
  if (nodeModulesIndex === -1) return resolve(sep);
  const scoped = segments[nodeModulesIndex + 1]?.startsWith("@") ?? false;
  const packageSegments = segments.slice(0, nodeModulesIndex + (scoped ? 3 : 2));
  return packageSegments.join(sep) || resolve(sep);
}

async function walkUpForLock(
  startDir: string,
  pathExists: (path: string) => Promise<boolean>,
): Promise<string | undefined> {
  const ceiling = trustedWalkCeiling(startDir);
  let current = resolve(startDir);
  for (let depth = 0; depth < 16; depth++) {
    if (await pathExists(join(current, CONNECTORS_LOCK_RELATIVE_PATH))) return current;
    if (current === ceiling) return undefined;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

/**
 * Resolves the directory that contains `connectors/connectors.lock.json`.
 * An explicit `KANBANOS_CONNECTORS_ROOT` that does not contain the lock is an error
 * (reported, never silently ignored); without an override, ONLY the CLI module's
 * own tree is walked up to the checkout root. The working directory is never
 * walked: resolved roots become scope:"system" command/skill roots, so a lock
 * planted in an untrusted workspace must not be adopted — a packaged build
 * that fails to bundle `connectors/` degrades to `unavailable` with the
 * remediation instead of trusting whatever checkout the user happens to open.
 */
export async function resolveConnectorsRoot(input: {
  readonly env?: NodeJS.ProcessEnv;
  readonly moduleDir: string;
  readonly pathExists: (path: string) => Promise<boolean>;
}): Promise<{ readonly root?: string; readonly reason?: string }> {
  const override = input.env?.[CONNECTORS_ROOT_ENV]?.trim();
  if (override !== undefined && override.length > 0) {
    const root = resolve(override);
    if (await input.pathExists(join(root, CONNECTORS_LOCK_RELATIVE_PATH))) return { root };
    return {
      reason: `${CONNECTORS_ROOT_ENV}=${override} does not contain ${CONNECTORS_LOCK_RELATIVE_PATH}`,
    };
  }
  const root = await walkUpForLock(input.moduleDir, input.pathExists);
  if (root !== undefined) return { root };
  return { reason: `no ${CONNECTORS_LOCK_RELATIVE_PATH} found above the CLI module` };
}

function isWithinDir(base: string, candidate: string): boolean {
  return candidate === base || candidate.startsWith(`${base}${sep}`);
}

/**
 * Joins segments under `root`, returning undefined when the result escapes
 * it. The check is separator-aware (Windows-safe) and, when both paths exist
 * on disk, repeated on their real paths so a symlinked segment cannot
 * escape either. The lexical joined path is returned, not the real path.
 */
function containedJoin(root: string, ...segments: string[]): string | undefined {
  const base = resolve(root);
  const joined = resolve(base, ...segments);
  if (!isWithinDir(base, joined)) return undefined;
  // Symlink-aware recheck: resolve the longest EXISTING ancestor of the
  // joined path (the leaf itself may not exist yet) and require its real
  // path to stay inside the real base — a symlinked intermediate segment
  // escaping the root is detected even for not-yet-existing leaves.
  try {
    const realBase = realpathSync(base);
    let ancestor = joined;
    const rest: string[] = [];
    for (;;) {
      try {
        const realAncestor = realpathSync(ancestor);
        if (!isWithinDir(realBase, realAncestor)) return undefined;
        break;
      } catch {
        const parent = dirname(ancestor);
        if (parent === ancestor) break;
        rest.unshift(ancestor.slice(parent.length + 1));
        ancestor = parent;
      }
    }
  } catch {
    // The base itself does not exist (yet); the lexical check above stands.
  }
  return joined;
}

/** Races a promise against an explicit deadline; the loser keeps running in the background but its result is discarded. */
async function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  // An exhausted budget fails deterministically instead of racing the work
  // against setTimeout(0), which could spuriously lose to a readable result.
  if (!(ms > 0)) throw new Error(`${label} timed out after ${ms}ms`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolvePromise, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function startConnectorBoot(options: ConnectorBootOptions): ConnectorBootHandle {
  const deps: ConnectorBootDeps = { ...defaultBootDeps, ...options.deps };
  const env = options.env ?? process.env;
  const logger = options.logger.child({ module: "bootstrap.connectors_boot" });
  const attempts = collectConnectorDisableAttempts({
    env,
    argv: options.argv,
    configDisabled: options.disabledConnectors,
  });

  let state: ConnectorBootState = { kind: "starting" };
  let registry: ConnectorRegistry | undefined;
  let manifests: readonly ConnectorManifest[] = [];
  let repoRoot: string | undefined;
  const pendingToggles: { id: string; enabled: boolean; source: string }[] = attempts.map(
    (attempt) => ({
      id: attempt.id,
      enabled: false,
      source: attempt.source,
    }),
  );

  const applyToggles = (): void => {
    if (registry === undefined) return;
    for (const toggle of pendingToggles.splice(0)) {
      const { applied } = registry.setEnabled(toggle.id, toggle.enabled, toggle.source);
      // 启用一个此前被禁用的连接器后需要重新探测，否则快照会一直停在 disabled。
      if (applied && toggle.enabled) void registry.refresh();
    }
  };

  const steadyRefreshMs = options.refreshIntervalMs ?? 30_000;
  const retryInitialMs = options.failureRetryInitialMs ?? DEFAULT_PROBE_RETRY_INITIAL_MS;

  // 连续失败轮数：只有可重试的失败（探测抛错/超时）才计数，其余状态一律清零。
  const noteRound = (snapshot: ConnectorSnapshot): void => {
    failureStreak = hasRetryableFailure(snapshot) ? failureStreak + 1 : 0;
  };

  // One self-rescheduling timer instead of a fixed interval: the next delay depends on the latest snapshot
  // (backoff while a tool is retryably failing) and rounds can never overlap. The timer is unref'd, so it
  // never keeps the process alive; close() stops it even while a round is in flight.
  const scheduleNextRefresh = (): void => {
    if (steadyRefreshMs <= 0 || bootClosed) return;
    const snapshot = registry?.snapshot();
    if (snapshot === undefined) return;
    const delay = nextProbeDelayMs(snapshot, failureStreak, {
      steadyMs: steadyRefreshMs,
      retryInitialMs,
    });
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      void runRefresh().then(scheduleNextRefresh);
    }, delay);
    refreshTimer.unref();
  };

  const logSnapshot = (snapshot: ConnectorSnapshot): void => {
    for (const id of CONNECTOR_IDS) {
      const entry = snapshot[id];
      const context = {
        connectorId: id,
        event: "kanbanos.connectors.state",
        state: entry.status.state,
        ...(entry.status.version === undefined ? {} : { version: entry.status.version }),
        ...(entry.status.reasons.length === 0 ? {} : { reasons: [...entry.status.reasons] }),
        ...(entry.status.remediation === undefined
          ? {}
          : { remediation: entry.status.remediation }),
      };
      if (entry.status.state === "ready") logger.info("Connector ready", context);
      else if (entry.status.state === "disabled")
        logger.info("Connector disabled by user toggle", context);
      else logger.warn("Connector not ready", context);
    }
  };

  const onWarning = (warning: ConnectorWarning): void => {
    switch (warning.kind) {
      case "toggle_applied":
        logger.info("Connector toggle applied", {
          connectorId: warning.id,
          event: "kanbanos.connectors.toggle_applied",
          enabled: warning.enabled,
          source: warning.source,
        });
        return;
      case "toggle_refused":
        logger.warn("Connector toggle refused; this connector is not user-toggleable", {
          connectorId: warning.id,
          event: "kanbanos.connectors.toggle_refused",
          source: warning.source,
        });
        return;
      case "unknown_connector_in_config":
        logger.warn("Unknown connector named in a toggle request; ignored", {
          connectorId: warning.id,
          event: "kanbanos.connectors.unknown_connector",
          source: warning.source,
        });
        return;
      case "probe_failed":
        logger.warn("Connector health probe failed", {
          connectorId: warning.id,
          event: "kanbanos.connectors.probe_failed",
          message: warning.message,
        });
        return;
      case "probe_timeout":
        logger.warn("Connector health probe timed out", {
          connectorId: warning.id,
          event: "kanbanos.connectors.probe_timeout",
          timeoutMs: warning.timeoutMs,
        });
        return;
    }
  };

  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let failureStreak = 0;
  let bootClosed = false;
  let settleRootsReady!: () => void;
  const rootsReady = new Promise<void>((resolvePromise) => {
    settleRootsReady = resolvePromise;
  });

  const resolutionTimeoutMs = options.resolutionTimeoutMs ?? options.probeTimeoutMs ?? 15_000;
  // ONE deadline shared by root resolution and the lock read: the two
  // steps together — never each — are bounded by resolutionTimeoutMs.
  const resolutionDeadline = Date.now() + resolutionTimeoutMs;
  const resolutionRemainingMs = (): number => Math.max(0, resolutionDeadline - Date.now());
  const ready = (async (): Promise<ConnectorBootState> => {
    try {
      // The resolution phase has no natural bound (a hung mount or slow FS
      // would stall pathExists/readTextFile forever), so it runs under an
      // explicit deadline: on expiry the catch path settles rootsReady in
      // the unavailable state instead of hanging session assembly.
      const resolved: { root?: string; reason?: string } =
        options.connectorsRoot !== undefined
          ? { root: resolve(options.connectorsRoot) }
          : await withDeadline(
              resolveConnectorsRoot({
                env,
                moduleDir: options.moduleDir ?? dirname(fileURLToPath(import.meta.url)),
                pathExists: deps.pathExists,
              }),
              resolutionRemainingMs(),
              "connectors root resolution",
            );
      if (resolved.root === undefined) {
        // State first, then settle: a caller awaiting rootsReady must
        // observe the final state, never a stale "starting".
        state = {
          kind: "unavailable",
          reason: resolved.reason ?? "connectors root could not be resolved",
          remediation: UNAVAILABLE_REMEDIATION,
        };
        settleRootsReady();
        logger.warn("Connectors unavailable; agent startup continues without them", {
          event: "kanbanos.connectors.unavailable",
          reason: state.kind === "unavailable" ? state.reason : "",
          remediation: UNAVAILABLE_REMEDIATION,
        });
        return state;
      }
      repoRoot = resolved.root;
      const lockText = await withDeadline(
        deps.readTextFile(join(repoRoot, CONNECTORS_LOCK_RELATIVE_PATH)),
        resolutionRemainingMs(),
        "connectors lock read",
      );
      manifests = parseConnectorLock(lockText);
      registry = new ConnectorRegistry({
        adapters: manifests.map((manifest) => createConnectorAdapter(manifest, deps.adapterDeps)),
        repoRoot,
        ...(options.probeTimeoutMs === undefined ? {} : { probeTimeoutMs: options.probeTimeoutMs }),
        onWarning,
      });
      applyToggles();
      logger.info("Connectors registered", {
        connectorIds: [...CONNECTOR_IDS],
        event: "kanbanos.connectors.registered",
      });
      // First refresh round: `ready` resolves with it, and rootsReady
      // settles with it too — session assembly awaits rootsReady (bounded
      // by the per-connector probe timeout), while agent startup itself
      // never awaits either promise. Later rounds run in the background.
      const snapshot = await registry.refresh();
      state = { kind: "active", snapshot };
      logSnapshot(snapshot);
      // The first snapshot now exists: health gating is meaningful, so
      // session assembly may proceed (see the rootsReady contract above).
      settleRootsReady();
      // Background re-probes: health is not frozen at the first round. A
      // connector that recovers (or breaks) after startup changes the
      // roots of subsequent sessions and per-call listings, as documented.
      // The timer is unref'd: it never keeps the process alive.
      noteRound(snapshot);
      scheduleNextRefresh();
      return state;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      state = { kind: "unavailable", reason: message, remediation: UNAVAILABLE_REMEDIATION };
      settleRootsReady();
      logger.warn("Connectors unavailable; agent startup continues without them", {
        event: "kanbanos.connectors.unavailable",
        reason: message,
        remediation: UNAVAILABLE_REMEDIATION,
      });
      return state;
    }
  })();

  const manifestById = (id: ConnectorId): ConnectorManifest | undefined =>
    manifests.find((manifest) => manifest.id === id);

  // Health gating: a connector contributes roots only while its latest
  // snapshot state is ready or degraded. Before the first snapshot lands
  // (states "starting" / no registry yet) NO roots are contributed: a
  // connector whose health is unknown — or known bad (unavailable /
  // version_mismatch) — must not inject system-scope roots. Session
  // assembly awaits rootsReady, which settles only once the first
  // snapshot exists, so the pre-snapshot window cannot leak empty roots
  // into a session; roots are re-read per session, so connectors join
  // later sessions as soon as a snapshot marks them ready.
  const isRootEligible = (id: ConnectorId, snapshot: ConnectorSnapshot | undefined): boolean => {
    if (snapshot === undefined) return false;
    const entryState = snapshot[id]?.status.state;
    return entryState === "ready" || entryState === "degraded";
  };

  const buildCommandRoots = (
    snapshot: ConnectorSnapshot | undefined,
  ): readonly CustomCommandRoot[] => {
    if (repoRoot === undefined) return [];
    const roots: CustomCommandRoot[] = [];
    let priority = CONNECTOR_ROOT_PRIORITY_BASE;
    for (const id of DEFAULT_PRECEDENCE) {
      const manifest = manifestById(id);
      if (manifest === undefined || !isRootEligible(id, snapshot)) continue;
      for (const commandDir of manifest.commandDirs) {
        const path = containedJoin(repoRoot, manifest.submodulePath, commandDir);
        if (path === undefined) continue;
        roots.push({
          path,
          scope: "system",
          // The contracts have no "connector" command source; externally provided
          // roots enter discovery through the plugin channel, so "plugin" is the
          // honest existing value. See delivery notes.
          source: "plugin",
          priority,
        });
        priority += ROOT_PRIORITY_STEP;
      }
    }
    return roots;
  };

  const buildSkillRoots = (snapshot: ConnectorSnapshot | undefined): readonly SkillRoot[] => {
    if (repoRoot === undefined) return [];
    const roots: SkillRoot[] = [];
    let priority = CONNECTOR_ROOT_PRIORITY_BASE;
    for (const id of DEFAULT_PRECEDENCE) {
      const manifest = manifestById(id);
      if (manifest === undefined || !isRootEligible(id, snapshot)) continue;
      for (const skillDir of CONNECTOR_SKILL_DIRS[id]) {
        const path = containedJoin(repoRoot, manifest.submodulePath, skillDir);
        if (path === undefined) continue;
        roots.push({ path, scope: "system", source: "bundled", priority });
        priority += ROOT_PRIORITY_STEP;
      }
    }
    return roots;
  };

  const buildWithheldNamesByRoot = (
    snapshot: ConnectorSnapshot,
    result: AggregateResult,
  ): ReadonlyMap<string, ReadonlySet<string>> => {
    const byRoot = new Map<string, Set<string>>();
    if (repoRoot === undefined) return byRoot;
    for (const command of result.commands) {
      if (command.source !== "code") continue;
      const name = command.qualified.slice(command.connector.length + 1);
      const manifest = manifestById(command.connector);
      if (manifest === undefined) continue;
      for (const commandDir of manifest.commandDirs) {
        const path = containedJoin(repoRoot, manifest.submodulePath, commandDir);
        if (path === undefined) continue;
        const existing = byRoot.get(path) ?? new Set<string>();
        existing.add(name);
        byRoot.set(path, existing);
      }
    }
    return byRoot;
  };

  const buildQualifiedNamesByRoot = (
    snapshot: ConnectorSnapshot,
    result: AggregateResult,
  ): ReadonlyMap<string, ReadonlyMap<string, string>> => {
    const byRoot = new Map<string, Map<string, string>>();
    if (repoRoot === undefined) return byRoot;
    const shadowed = new Set(result.shadowedBuiltins);
    const claimedBare = new Set(
      result.commands.flatMap((command) => (command.bare === undefined ? [] : [command.bare])),
    );
    for (const command of result.commands) {
      if (command.bare !== undefined) continue;
      const name = command.qualified.slice(command.connector.length + 1);
      // Builtin-shadowed names are NOT renamed: they are withheld outright
      // through the caller's connectorShadowedCommandNames channel, so a
      // connector copy can never occupy a builtin name in any spelling.
      if (shadowed.has(name)) continue;
      // Only a genuine MARKDOWN collision loser is renamed: the bare name
      // must actually be claimed by another command (a sole-provider
      // unavailable command has no winner and keeps its bare discovery),
      // the command must be available, and its aggregate entry must be the
      // markdown file itself — for a code-command loser the qualified name
      // resolves to the code command, so renaming a same-named markdown
      // file would make discovery's qualified copy shadow the real one.
      if (!claimedBare.has(name) || !command.available || command.source === "code") continue;
      const manifest = manifestById(command.connector);
      if (manifest === undefined) continue;
      for (const commandDir of manifest.commandDirs) {
        const path = containedJoin(repoRoot, manifest.submodulePath, commandDir);
        if (path === undefined) continue;
        const existing = byRoot.get(path) ?? new Map<string, string>();
        existing.set(name, command.qualified);
        byRoot.set(path, existing);
      }
    }
    return byRoot;
  };

  // Contract: never rejects. A failed refresh round keeps the last known
  // snapshot and state; the failure is logged, not propagated.
  const runRefresh = async (): Promise<ConnectorSnapshot | undefined> => {
    try {
      if (registry === undefined) await ready;
      const activeRegistry = registry;
      if (activeRegistry === undefined) return undefined;
      const snapshot = await activeRegistry.refresh();
      state = { kind: "active", snapshot };
      noteRound(snapshot);
      logSnapshot(snapshot);
      return snapshot;
    } catch (error) {
      logger.warn("Connector refresh failed; keeping the last known snapshot", {
        event: "kanbanos.connectors.refresh_failed",
        reason: error instanceof Error ? error.message : String(error),
      });
      return registry?.snapshot();
    }
  };

  return {
    ready,
    rootsReady,
    snapshot: () => registry?.snapshot(),
    state: () => state,
    refresh: runRefresh,
    close: () => {
      // Flag first: a close() landing while the first refresh round is
      // still pending must also stop that round from arming the timer
      // afterwards.
      bootClosed = true;
      if (refreshTimer !== undefined) {
        clearTimeout(refreshTimer);
        refreshTimer = undefined;
      }
    },
    commandRoots: () => buildCommandRoots(registry?.snapshot()),
    skillRoots: () => buildSkillRoots(registry?.snapshot()),
    aggregate: (builtinNames) => {
      const snapshot = registry?.snapshot();
      return snapshot === undefined
        ? undefined
        : aggregateSlashCommands(snapshot, { builtinNames });
    },
    qualifiedNamesByRoot: (builtinNames) => {
      const snapshot = registry?.snapshot();
      if (snapshot === undefined) return new Map();
      return buildQualifiedNamesByRoot(
        snapshot,
        aggregateSlashCommands(snapshot, { builtinNames }),
      );
    },
    withheldNamesByRoot: (builtinNames) => {
      const snapshot = registry?.snapshot();
      if (snapshot === undefined) return new Map();
      return buildWithheldNamesByRoot(snapshot, aggregateSlashCommands(snapshot, { builtinNames }));
    },
    sessionSurfaces: (builtinNames) => {
      // ONE snapshot capture for every surface: a refresh landing between
      // separate reads would otherwise mix roots, shadowed names and the
      // collision map from different snapshots in a single session/listing.
      const snapshot = registry?.snapshot();
      if (snapshot === undefined) {
        return {
          commandRoots: [],
          skillRoots: [],
          qualifiedNamesByRoot: new Map(),
          withheldNamesByRoot: new Map(),
        };
      }
      const aggregate = aggregateSlashCommands(snapshot, { builtinNames });
      return {
        aggregate,
        commandRoots: buildCommandRoots(snapshot),
        skillRoots: buildSkillRoots(snapshot),
        qualifiedNamesByRoot: buildQualifiedNamesByRoot(snapshot, aggregate),
        withheldNamesByRoot: buildWithheldNamesByRoot(snapshot, aggregate),
      };
    },
    connectorsRoot: () => repoRoot,
    setEnabled: (id, enabled, source) => {
      pendingToggles.push({ id, enabled, source });
      applyToggles();
    },
  };
}
