import { normalizeCommandName } from "./adapter.js";
import { CONNECTOR_IDS } from "./contract.js";
import type {
  ConnectorAdapter,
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
 * Invariants enforced here (not in UI): every connector is registered at construction, there is no
 * API to disable, remove or replace one, and a failing connector yields an `unavailable` status instead
 * of an exception. Health gates capabilities; it never blocks boot.
 */
export class ConnectorRegistry {
  readonly #adapters: ReadonlyMap<ConnectorId, ConnectorAdapter>;
  readonly #repoRoot: string;
  readonly #timeoutMs: number;
  readonly #now: () => Date;
  readonly #warn: (warning: ConnectorWarning) => void;
  #snapshot: ConnectorSnapshot;
  #inflight: Promise<ConnectorSnapshot> | undefined;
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
    if (this.#inflight === undefined) {
      this.#inflight = this.#refreshOnce(undefined).finally(() => {
        this.#inflight = undefined;
      });
    }
    return this.#inflight;
  }

  async #refreshOnce(signal: AbortSignal | undefined): Promise<ConnectorSnapshot> {
    const generation = ++this.#startedRounds;
    const entries = await Promise.all(
      CONNECTOR_IDS.map(async (id): Promise<[ConnectorId, ConnectorSnapshotEntry]> => {
        const adapter = this.#adapters.get(id);
        if (adapter === undefined) throw new Error(`unreachable: adapter ${id} missing after construction`);
        return [id, await this.#probeOne(adapter, signal)];
      }),
    );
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

  /**
   * Records a request (UI, config file, env var or CLI flag) to disable a connector. The request is never
   * honored; it is logged and reported to `onWarning`. Unknown ids are reported separately.
   */
  requestDisable(id: string, source: string): { readonly honored: false } {
    this.#warn(
      isConnectorId(id)
        ? { kind: "disable_attempt_ignored", id, source }
        : { kind: "unknown_connector_in_config", id, source },
    );
    return { honored: false };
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
        reasons: [reason],
        remediation: "Retry; if it persists check the connector checkout and prerequisites.",
        checkedAt: this.#now().toISOString(),
      },
      surface,
    };
  }
}
