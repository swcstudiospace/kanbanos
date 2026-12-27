import { normalizeCommandName } from "./adapter.js";
import { CONNECTOR_IDS, resolveConnectorEnabled } from "./contract.js";
import type {
  ConnectorAdapter,
  ConnectorEnabledOverride,
  ConnectorId,
  ConnectorSnapshot,
  ConnectorSnapshotEntry,
  ConnectorStatus,
  ConnectorSurface,
  ConnectorWarning,
} from "./contract.js";

export interface ConnectorRegistryOptions {
  readonly adapters: readonly ConnectorAdapter[];
  /** Absolute repo root containing `connectors/`. */
  readonly repoRoot: string;
  readonly probeTimeoutMs?: number;
  readonly now?: () => Date;
  readonly onWarning?: (warning: ConnectorWarning) => void;
}

const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
const EMPTY_SURFACE: ConnectorSurface = { slashCommands: [] };
const SURFACE_FALLBACK_TIMEOUT_MS = 1000;

function isConnectorId(value: string): value is ConnectorId {
  return (CONNECTOR_IDS as readonly string[]).includes(value);
}

/**
 * Registry of the five built-in connectors.
 *
 * Invariants enforced here (not in UI): every connector is registered at construction, none can be removed
 * or replaced, a user toggle only flips enablement (a disabled connector is never probed), and a failing
 * connector yields an `unavailable` status instead of an exception. Health gates capabilities; it never
 * blocks boot.
 */
export class ConnectorRegistry {
  readonly #adapters: ReadonlyMap<ConnectorId, ConnectorAdapter>;
  readonly #repoRoot: string;
  readonly #timeoutMs: number;
  readonly #now: () => Date;
  readonly #warn: (warning: ConnectorWarning) => void;
  readonly #overrides = new Map<ConnectorId, ConnectorEnabledOverride>();
  #snapshot: ConnectorSnapshot;
  #inflight: { readonly promise: Promise<ConnectorSnapshot>; readonly enableEpoch: number } | undefined;
  /** Bumped whenever a toggle turns a disabled connector back on. */
  #enableEpoch = 0;
  #startedRounds = 0;
  #appliedRound = 0;

  constructor(options: ConnectorRegistryOptions) {
    const adapters = new Map<ConnectorId, ConnectorAdapter>();
    for (const adapter of options.adapters) {
      const { id } = adapter.manifest;
      if (adapters.has(id)) throw new Error(`duplicate connector adapter: ${id}`);
      if (!adapter.manifest.builtin || adapter.manifest.removable) {
        throw new Error(`connector ${id} must be builtin and non-removable`);
      }
      adapters.set(id, adapter);
    }
    const missing = CONNECTOR_IDS.filter((id) => !adapters.has(id));
    if (missing.length > 0) throw new Error(`missing connector adapters: ${missing.join(", ")}`);

    this.#adapters = adapters;
    this.#repoRoot = options.repoRoot;
    this.#timeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.#now = options.now ?? (() => new Date());
    const onWarning = options.onWarning ?? (() => undefined);
    // A throwing host callback must never break health reporting.
    this.#warn = (warning) => {
      try {
        onWarning(warning);
      } catch {
        // ignored: warnings are advisory
      }
    };
    this.#snapshot = this.#initialSnapshot();
  }

  /** Latest snapshot. Before the first `refresh()` every connector is `starting`. */
  snapshot(): ConnectorSnapshot {
    return this.#snapshot;
  }

  /**
   * Probes every connector concurrently. Never rejects: a probe that throws or exceeds the timeout
   * produces an `unavailable` status with the reason, and the other connectors are unaffected.
   */
  refresh(signal?: AbortSignal): Promise<ConnectorSnapshot> {
    // A caller-supplied signal belongs to that caller alone, so such calls never join (or lead) a shared round.
    if (signal !== undefined) return this.#refreshOnce(signal);
    // Signal-less callers share one probe round.
    // 修复：在途轮次开始后才启用的连接器不会被它探测到，复用它会让启用结果停在 disabled，
    // 因此启用代次变化后必须另起一轮；旧轮次由 generation 检查保证不会覆盖新结果。
    if (this.#inflight?.enableEpoch === this.#enableEpoch) return this.#inflight.promise;
    const promise = this.#refreshOnce(undefined).finally(() => {
      if (this.#inflight?.promise === promise) this.#inflight = undefined;
    });
    this.#inflight = { promise, enableEpoch: this.#enableEpoch };
    return promise;
  }

  async #refreshOnce(signal: AbortSignal | undefined): Promise<ConnectorSnapshot> {
    const generation = ++this.#startedRounds;
    const entries = await Promise.all(
      CONNECTOR_IDS.map(async (id): Promise<[ConnectorId, ConnectorSnapshotEntry]> => {
        const adapter = this.#adapters.get(id);
        if (adapter === undefined) throw new Error(`unreachable: adapter ${id} missing after construction`);
        if (!this.isEnabled(id)) return [id, this.#disabledEntry(adapter)];
        return [id, await this.#probeOne(adapter, signal)];
      }),
    );
    // 修复：轮次进行中被禁用的连接器，其探测结果已过期；按当前开关覆盖，避免应用时把它重新启用。
    for (const [index, [id]] of entries.entries()) {
      const adapter = this.#adapters.get(id);
      if (adapter !== undefined && !this.isEnabled(id)) entries[index] = [id, this.#disabledEntry(adapter)];
    }
    const snapshot = Object.fromEntries(entries) as ConnectorSnapshot;
    // An aborted round measured nothing meaningful, and a round that started earlier than one already applied
    // must not overwrite the newer snapshot.
    const applied = signal?.aborted !== true && generation > this.#appliedRound;
    if (applied) {
      this.#appliedRound = generation;
      this.#snapshot = snapshot;
    }
    // 修复：被更新一代取代的轮次不得把自己的旧快照返回给调用方，否则并发 refresh() 的调用方
    // 会拿到与 registry.snapshot() 不一致的过期结果。未应用的轮次统一返回当前快照。
    return applied ? snapshot : this.#snapshot;
  }

  /** Effective enablement of one connector (default plus the user's override). */
  isEnabled(id: ConnectorId): boolean {
    const adapter = this.#adapters.get(id);
    if (adapter === undefined) return false;
    return resolveConnectorEnabled(adapter.manifest, this.#overrides.get(id));
  }

  /** The user's current toggles, for persistence by the host. */
  overrides(): ReadonlyMap<ConnectorId, ConnectorEnabledOverride> {
    return new Map(this.#overrides);
  }

  /**
   * Applies a user toggle (slash command, config file, env var or CLI flag). Disabling takes effect on the
   * snapshot immediately and survives any probe round still in flight; enabling takes effect on the next
   * `refresh()` (the caller re-probes), which never joins a round started before the toggle. Unknown ids
   * and non-toggleable connectors are reported and refused. Returns whether the toggle was applied.
   */
  setEnabled(id: string, enabled: boolean, source: string): { readonly applied: boolean } {
    if (!isConnectorId(id)) {
      this.#warn({ kind: "unknown_connector_in_config", id, source });
      return { applied: false };
    }
    const adapter = this.#adapters.get(id);
    if (adapter === undefined || !adapter.manifest.userToggleable) {
      this.#warn({ kind: "toggle_refused", id, source });
      return { applied: false };
    }
    if (enabled && !this.isEnabled(id)) this.#enableEpoch++;
    this.#overrides.set(id, { enabled, source });
    this.#warn({ kind: "toggle_applied", id, enabled, source });
    if (!enabled) {
      this.#snapshot = { ...this.#snapshot, [id]: this.#disabledEntry(adapter) } as ConnectorSnapshot;
    }
    return { applied: true };
  }

  #disabledEntry(adapter: ConnectorAdapter): ConnectorSnapshotEntry {
    const { manifest } = adapter;
    const source = this.#overrides.get(manifest.id)?.source ?? "default";
    const status: ConnectorStatus = {
      state: "disabled",
      code: "disabled",
      toggleSource: source,
      reasons: [`disabled by ${source}`],
      checkedAt: this.#now().toISOString(),
    };
    // Statically known commands stay listed (as unavailable) so the aggregate never loses a command name.
    const surface: ConnectorSurface = {
      slashCommands: manifest.codeCommands.map(({ name }) => ({ name: normalizeCommandName(name), source: "code" as const })),
    };
    return { manifest, status, surface };
  }

  #initialSnapshot(): ConnectorSnapshot {
    const checkedAt = this.#now().toISOString();
    const status: ConnectorStatus = { state: "starting", reasons: [], checkedAt };
    return Object.fromEntries(
      CONNECTOR_IDS.map((id) => {
        const adapter = this.#adapters.get(id);
        if (adapter === undefined) throw new Error(`unreachable: adapter ${id} missing`);
        return [id, { manifest: adapter.manifest, status, surface: EMPTY_SURFACE }];
      }),
    ) as ConnectorSnapshot;
  }

  async #probeOne(adapter: ConnectorAdapter, outer?: AbortSignal): Promise<ConnectorSnapshotEntry> {
    const { manifest } = adapter;
    const controller = new AbortController();
    const onOuterAbort = (): void => controller.abort(outer?.reason);
    if (outer?.aborted === true) controller.abort(outer.reason);
    outer?.addEventListener("abort", onOuterAbort, { once: true });
    const ctx = { repoRoot: this.#repoRoot, signal: controller.signal };
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), this.#timeoutMs);
      });
      const work = (async (): Promise<ConnectorSnapshotEntry> => {
        const status = await adapter.probe(ctx);
        // Always discover: an unavailable connector's commands stay listed (as unavailable) in the aggregate.
        const surface = await adapter.surface(ctx);
        return { manifest, status, surface };
      })();
      work.catch(() => undefined); // the race below observes failures; avoid an unhandled rejection after a timeout
      const result = await Promise.race([work, timeout]);
      if (result === "timeout") {
        controller.abort(new Error("probe timeout"));
        this.#warn({ kind: "probe_timeout", id: manifest.id, timeoutMs: this.#timeoutMs });
        return await this.#failed(adapter, `health probe timed out after ${this.#timeoutMs} ms`);
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#warn({ kind: "probe_failed", id: manifest.id, message });
      return await this.#failed(adapter, `health probe failed: ${message}`);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      outer?.removeEventListener("abort", onOuterAbort);
    }
  }

  /**
   * Status for a connector whose probe failed. The surface is still discovered (bounded, isolated) so its
   * commands stay listed as unavailable; if that also fails, only statically known code commands remain.
   */
  async #failed(adapter: ConnectorAdapter, reason: string): Promise<ConnectorSnapshotEntry> {
    const { manifest } = adapter;
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let surface: ConnectorSurface = {
      slashCommands: manifest.codeCommands.map(({ name }) => ({
        name: normalizeCommandName(name),
        source: "code" as const,
      })),
    };
    try {
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), SURFACE_FALLBACK_TIMEOUT_MS);
      });
      const discovery = adapter.surface({ repoRoot: this.#repoRoot, signal: controller.signal });
      discovery.catch(() => undefined);
      const discovered = await Promise.race([discovery, timeout]);
      if (discovered !== "timeout") surface = discovered;
      else controller.abort(new Error("surface timeout"));
    } catch {
      // keep the static fallback
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return {
      manifest,
      status: {
        state: "unavailable",
        code: "probe-failed",
        reasons: [reason],
        remediation: "Retry; if it persists check the connector checkout and prerequisites.",
        checkedAt: this.#now().toISOString(),
      },
      surface,
    };
  }
}
