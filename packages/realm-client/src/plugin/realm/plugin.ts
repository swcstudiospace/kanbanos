import { readFileSync } from "node:fs";

import {
  RealmCliClient,
  type RealmToolCall,
  type RealmToolCaller,
  type RealmToolOutcome,
} from "../../client.js";
import { isRealmRefusal } from "../../errors.js";
import { resolveRealmMode, type ProvisionOutcome, type RealmMode } from "../../mode.js";
import { defaultExec } from "../../exec.js";
import { PluginBus } from "../contract/bus.js";
import { computeCatalogueFingerprint, diffCatalogues } from "../contract/fingerprint.js";
import { negotiateContractVersion, validatePluginManifest } from "../contract/manifest.js";
import {
  PLUGIN_CONTRACT_VERSION,
  type HostContractDeclaration,
  type InvocationCaller,
  type InvocationRequest,
  type PluginDiscoveryRecord,
  type PluginErrorCode,
  type PluginHealth,
  type PluginHealthDetail,
  type PluginInvocationResult,
  type PluginLifecycleState,
  type PluginManifest,
  type PluginReceipt,
  type SurfaceCatalogue,
} from "../contract/types.js";
import { validateToolArguments } from "./arguments.js";
import {
  commandProbe,
  defaultRealmManifestPath,
  isRecord,
  normalizeEnvelope,
  toolOutcomeFromSurface,
  type DaemonProbe,
  type RealmPluginOptions,
  type RealmPluginRecord,
  type RealmPluginRefreshRound,
} from "./config.js";
import { dispatchClientTool, dispatchRaw, type DispatchContext } from "./dispatch.js";
import { mapClientRefusal, mapSurfaceRefusal, type RefusalMapping } from "./taxonomy.js";
import { HeldRealmMcpTransport, RealmTransportError } from "./transport.js";

export class RealmPlugin {
  readonly #manifest: PluginManifest;
  readonly #hostContract: HostContractDeclaration;
  readonly #bus: PluginBus;
  readonly #now: () => Date;
  readonly #ttlMs: number;
  readonly #transport: HeldRealmMcpTransport | NonNullable<RealmPluginOptions["transport"]>;
  readonly #ownsTransport: boolean;
  readonly #client: RealmCliClient;
  readonly #statusProbe: () => Promise<DaemonProbe>;
  readonly #blocked: Set<string>;
  readonly #blockedReasons: Map<string, string>;
  readonly #pinned: Set<string>;
  readonly #hostLabel: string;
  #lifecycle: PluginLifecycleState;
  #health: PluginHealth;
  #healthReason: string;
  #disabledReason: string | null = null;
  #trusted: PluginDiscoveryRecord | null = null;
  #lastRefreshAt: string | null = null;
  #lastBootFailure: { readonly code: string; readonly detail: string } | null = null;
  #rounds: RealmPluginRefreshRound[] = [];
  #disableAttempts: { readonly source: string; readonly at: string }[] = [];
  readonly #realmEnv: Readonly<Record<string, string | undefined>>;
  readonly #honourExplicitReadOnly: boolean;
  #mode: RealmMode | undefined = undefined;
  #started = false;
  #closed = false;
  #refreshInflight: Promise<void> | undefined;
  #readyPromise: Promise<void>;

  constructor(options: RealmPluginOptions) {
    const rawManifest =
      options.manifest ??
      (JSON.parse(
        readFileSync(options.manifestPath ?? defaultRealmManifestPath(), "utf8"),
      ) as unknown);
    const validated = validatePluginManifest(rawManifest);
    if (!validated.ok) {
      throw new Error(`Realm plugin manifest is invalid:\n- ${validated.errors.join("\n- ")}`);
    }
    this.#manifest = validated.manifest;
    this.#hostLabel = this.#manifest.surface.identity.host_label;
    this.#hostContract = options.hostContract ?? {
      version: PLUGIN_CONTRACT_VERSION,
      supportedMajors: [1],
    };
    this.#now = options.now ?? (() => new Date());
    // F-5: mode() resolves from an env snapshot taken at creation.
    // Mutating the caller's env (or process.env when env is omitted)
    // afterwards must not change mode() on refresh/close; the transport
    // below still receives the caller's live record for spawns.
    this.#realmEnv = { ...(options.env ?? process.env) };
    // Honour explicit `read_only` only on the explicit opt-in; the
    // default (undefined) falls through to the provision-derived mode,
    // preserving the pre-existing contract for direct embedders with a
    // raw env (mirrors `resolveRealmMode`). The protocol entrypoint
    // passes `true` for overlay-produced envs.
    this.#honourExplicitReadOnly = options.honourExplicitReadOnly === true;
    this.#ttlMs = (options.ttlSeconds ?? this.#manifest.capabilities.ttl_seconds) * 1000;
    this.#blocked = new Set(this.#manifest.blocked_surfaces.map((entry) => entry.tool));
    this.#blockedReasons = new Map(
      this.#manifest.blocked_surfaces.map((entry) => [
        entry.tool,
        `${entry.reason} (${entry.source})`,
      ]),
    );
    this.#pinned = new Set(this.#manifest.capabilities.pinned_tools);
    this.#bus = new PluginBus({
      pluginId: this.#manifest.id,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
      ...(options.sink === undefined ? {} : { sink: options.sink }),
      now: this.#now,
      getLastRefreshAt: () => this.#lastRefreshAt,
    });
    this.#transport =
      options.transport ??
      new HeldRealmMcpTransport({
        workspaceRoot: options.workspaceRoot,
        hostLabel: this.#hostLabel,
        ...(options.repoRoot === undefined ? {} : { repoRoot: options.repoRoot }),
        ...(options.realmCliPath === undefined ? {} : { realmCliPath: options.realmCliPath }),
        ...(options.realmCommand === undefined ? {} : { realmCommand: options.realmCommand }),
        ...(options.nodeCommand === undefined ? {} : { nodeCommand: options.nodeCommand }),
        // F-10 round-3: pass the caller's LIVE env record to the
        // transport (omitting `env` lets it default to live
        // `process.env` at spawn time, as before), while `mode()` above
        // uses only the creation snapshot. Post-creation mutations by
        // the embedder are thus seen by spawns but never change mode().
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.settleTimeoutMs === undefined
          ? {}
          : { settleTimeoutMs: options.settleTimeoutMs }),
        ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
        ...(options.requestTimeoutMs === undefined
          ? {}
          : { requestTimeoutMs: options.requestTimeoutMs }),
        now: () => this.#now().getTime(),
      });
    this.#ownsTransport = options.transport === undefined;
    const caller: RealmToolCaller = {
      call: async (call) => {
        const withCall = this.#transport as {
          call?: (c: RealmToolCall) => Promise<RealmToolOutcome>;
        };
        if (typeof withCall.call === "function") return await withCall.call(call);
        return toolOutcomeFromSurface(
          call,
          await this.#transport.callRaw(
            call.tool,
            call.input as unknown as Record<string, unknown>,
          ),
        );
      },
    };
    this.#client =
      options.client ??
      new RealmCliClient({
        repoRoot: options.repoRoot ?? options.workspaceRoot,
        exec: options.exec ?? defaultExec,
        toolCaller: caller,
      });
    this.#statusProbe = options.statusProbe ?? commandProbe(options);

    const negotiated = negotiateContractVersion(
      this.#manifest.contract.version_range,
      this.#hostContract,
    );
    if (!negotiated.ok) {
      this.#lifecycle = "DISABLED";
      // F-6/F-8: a DISABLED plugin will never probe, so resolve mode() from
      // the env snapshot exactly like close()/#runRefresh do, instead of
      // hardcoding read_only (a honoured dev-off env must report off).
      this.#mode = resolveRealmMode(
        this.#realmEnv,
        { kind: "creation_failed", reason: negotiated.reason },
        { honourExplicitReadOnly: this.#honourExplicitReadOnly },
      ).mode;
      this.#health = "DISABLED";
      this.#healthReason = negotiated.reason;
      this.#disabledReason = negotiated.reason;
      this.#bus.emitEvent("lifecycle.attempt", {
        type: "VERSION_NEGOTIATION",
        outcome: "failed",
        code: "VERSION_MISMATCH",
        reason: negotiated.reason,
        host_version: negotiated.hostVersion,
        host_supported_majors: negotiated.hostSupportedMajors,
        manifest_contract_version_range: negotiated.versionRange,
        manifest_version: this.#manifest.version,
      });
      this.#readyPromise = Promise.resolve();
    } else {
      this.#lifecycle = "REGISTERED";
      this.#health = "REGISTERED";
      this.#healthReason = "discovery pending";
      this.#bus.emitEvent("lifecycle.attempt", {
        type: "REGISTRATION",
        outcome: "ok",
        host_version: negotiated.hostVersion,
        contract_major: negotiated.hostMajor,
        manifest_version: this.#manifest.version,
      });
      this.#readyPromise = Promise.resolve();
      if (options.autoDiscover !== false) this.start();
    }
  }

  manifest(): PluginManifest {
    return this.#manifest;
  }

  get ready(): Promise<void> {
    return this.#readyPromise;
  }

  health(): PluginHealthDetail {
    return {
      health: this.#health,
      reason: this.#healthReason,
      fingerprint: this.#trusted?.fingerprint ?? null,
      last_refresh_at: this.#lastRefreshAt,
    };
  }

  /**
   * Mode resolved from this plugin's env + latest probe (see
   * `resolveRealmMode`); `undefined` until the first refresh round settles.
   * With `honourExplicitReadOnly: true` an overlay `read_only` pin resolves
   * to `read_only` even over an active provision, matching the env the
   * session advertises instead of falling through to `on`.
   */
  mode(): RealmMode | undefined {
    return this.#mode;
  }

  state(): {
    readonly lifecycle: PluginLifecycleState;
    readonly health: PluginHealth;
    readonly reason: string;
    readonly fingerprint: string | null;
  } {
    return {
      lifecycle: this.#lifecycle,
      health: this.#health,
      reason: this.#healthReason,
      fingerprint: this.#trusted?.fingerprint ?? null,
    };
  }

  start(): void {
    if (this.#started || this.#closed || this.#lifecycle === "DISABLED") return;
    this.#started = true;
    this.#readyPromise = this.#runRefresh("registration").catch(() => undefined);
  }

  async refresh(): Promise<void> {
    if (this.#closed || this.#lifecycle === "DISABLED") return;
    if (this.#refreshInflight !== undefined) return await this.#refreshInflight;
    this.#refreshInflight = this.#runRefresh("refresh")
      .catch(() => undefined)
      .finally(() => {
        this.#refreshInflight = undefined;
      });
    return await this.#refreshInflight;
  }

  async close(): Promise<void> {
    this.#closed = true;
    // F-6: closing before the first probe settles must still leave a
    // defined (fail-closed, env-aware) mode, not `undefined` forever.
    this.#mode ??= resolveRealmMode(
      this.#realmEnv,
      { kind: "creation_failed", reason: "plugin closed before first probe" },
      { honourExplicitReadOnly: this.#honourExplicitReadOnly },
    ).mode;
    if (this.#ownsTransport && this.#transport.close !== undefined) await this.#transport.close();
  }

  /** Records a host disable attempt (existing repo seams); the plugin lifecycle stays unchanged. */
  recordDisableAttempt(source: string): void {
    const at = this.#now().toISOString();
    this.#disableAttempts.push({ source, at });
    this.#bus.emitEvent("lifecycle.attempt", {
      type: "DISABLE_ATTEMPT",
      source,
      honored_by_plugin: false,
      note: "registry applies the repo's user-toggle semantics (setEnabled); plugin lifecycle unchanged",
    });
  }

  record(): RealmPluginRecord {
    const trusted = this.#trusted;
    const negotiated = negotiateContractVersion(
      this.#manifest.contract.version_range,
      this.#hostContract,
    );
    return {
      plugin_id: this.#manifest.id,
      manifest_version: this.#manifest.version,
      contract: {
        host_version: this.#hostContract.version,
        host_supported_majors: [...this.#hostContract.supportedMajors],
        version_range: this.#manifest.contract.version_range,
        negotiated: negotiated.ok,
        reason: negotiated.ok ? null : negotiated.reason,
      },
      lifecycle: this.#lifecycle,
      health: this.#health,
      health_reason: this.#healthReason,
      fingerprint: trusted?.fingerprint ?? null,
      last_refresh_at: this.#lastRefreshAt,
      discovered_at: trusted?.discoveredAt ?? null,
      ttl_seconds: Math.round(this.#ttlMs / 1000),
      invocable: trusted?.invocable ?? [],
      blocked_surfaces: [...this.#blocked].sort(),
      blocked_discovered: trusted?.blockedDiscovered ?? [],
      unpinned_discovered: trusted?.unpinnedDiscovered ?? [],
      missing_pinned: trusted?.missingPinned ?? [],
      catalogue:
        trusted === null
          ? null
          : {
              name: trusted.catalogue.name,
              version: trusted.catalogue.version,
              tools: trusted.catalogue.tools.map((tool) => ({
                name: tool.name,
                inputSchema: tool.inputSchema,
              })),
            },
      last_boot_failure: this.#lastBootFailure,
      spawns: this.#transport.spawnLog?.() ?? [],
      dispatches: this.#transport.dispatchLog?.() ?? [],
      refresh_rounds: [...this.#rounds],
      disable_attempts: [...this.#disableAttempts],
    };
  }

  async #runRefresh(trigger: "registration" | "refresh"): Promise<void> {
    if (this.#closed || this.#lifecycle === "DISABLED") return;
    const probe = await this.#statusProbe();
    const provision: ProvisionOutcome =
      probe.kind === "active"
        ? { kind: "active" }
        : {
            kind: "creation_failed",
            reason: `${probe.kind}: ${probe.detail ?? "daemon status unavailable"}`,
          };
    // F-7: guard before assigning #mode so a close() that stamped the
    // fail-closed mode while the probe was in flight is not overwritten.
    if (this.#closed || this.#lifecycle === "DISABLED") return;
    // F-5: resolve from the creation-time env snapshot (see constructor).
    this.#mode = resolveRealmMode(this.#realmEnv, provision, {
      honourExplicitReadOnly: this.#honourExplicitReadOnly,
    }).mode;
    // F-6: closed/disabled while the probe was in flight — mode above is
    // the defined outcome; do not discover into a terminal lifecycle.
    if (this.#closed || this.#lifecycle === "DISABLED") return;
    if (probe.kind === "absent" || probe.kind === "unreachable") {
      const detail = `${probe.kind}: ${probe.detail ?? "daemon status unavailable"}`;
      this.#lastBootFailure = { code: probe.kind.toUpperCase(), detail };
      this.#finishRound(trigger, "SURFACE_DOWN", detail);
      return;
    }
    let catalogue: SurfaceCatalogue;
    try {
      catalogue = await this.#transport.discover();
    } catch (error) {
      const failure = this.#classifyDiscoveryFailure(error);
      this.#lastBootFailure = { code: failure.code, detail: failure.detail };
      this.#finishRound(trigger, failure.health, failure.detail);
      this.#emitLifecycle("DISCOVERY", "failed", failure.detail, { health: failure.health });
      return;
    }
    this.#lastBootFailure = null;
    const fingerprint = this.#applyCatalogue(catalogue);
    const reason = `daemon ${probe.state ?? probe.kind}; designated session held; discovery settled`;
    this.#lastRefreshAt = this.#now().toISOString();
    this.#setHealth("READY", reason);
    this.#rounds.push({
      trigger,
      at: this.#lastRefreshAt,
      outcome: "ok",
      health: "READY",
      reason,
      fingerprint,
    });
    this.#trimRounds();
  }

  #finishRound(trigger: "registration" | "refresh", health: PluginHealth, detail: string): void {
    this.#lastRefreshAt = this.#now().toISOString();
    this.#setHealth(health, detail);
    this.#rounds.push({
      trigger,
      at: this.#lastRefreshAt,
      outcome: "failed",
      health,
      reason: detail,
      fingerprint: this.#trusted?.fingerprint ?? null,
    });
    this.#trimRounds();
  }

  #trimRounds(): void {
    if (this.#rounds.length > 100) this.#rounds = this.#rounds.slice(-100);
  }

  #classifyDiscoveryFailure(error: unknown): {
    readonly code: string;
    readonly health: PluginHealth;
    readonly detail: string;
  } {
    if (error instanceof RealmTransportError) {
      if (error.kind === "binding") {
        const mapping = mapSurfaceRefusal({
          code: error.code,
          reason: error.detail,
          phase: "boot",
          hostLabel: this.#hostLabel,
        });
        return {
          code: mapping.code,
          health: mapping.health ?? "SESSION_REQUIRED",
          detail: mapping.detail,
        };
      }
      return {
        code: "SURFACE_UNREACHABLE",
        health: "SURFACE_DOWN",
        detail: `${error.code}: ${error.detail}`,
      };
    }
    if (isRealmRefusal(error)) {
      const mapping = mapClientRefusal({
        code: error.code,
        upstreamCode: error.upstreamCode,
        message: error.message,
      });
      return {
        code: mapping.code,
        health: mapping.health ?? "SURFACE_DOWN",
        detail: mapping.detail,
      };
    }
    return {
      code: "SURFACE_UNREACHABLE",
      health: "SURFACE_DOWN",
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  #applyCatalogue(catalogue: SurfaceCatalogue): string {
    const fingerprint = computeCatalogueFingerprint(catalogue);
    const names = catalogue.tools.map((tool) => tool.name);
    const discovered = new Set(names);
    const invocable = names
      .filter((name) => this.#pinned.has(name) && !this.#blocked.has(name))
      .sort();
    const blockedDiscovered = names.filter((name) => this.#blocked.has(name)).sort();
    const unpinnedDiscovered = names
      .filter((name) => !this.#pinned.has(name) && !this.#blocked.has(name))
      .sort();
    const missingPinned = [...this.#pinned].filter((name) => !discovered.has(name)).sort();
    const previous = this.#trusted;
    const next: PluginDiscoveryRecord = {
      catalogue,
      fingerprint,
      discoveredAt: this.#now().toISOString(),
      invocable,
      blockedDiscovered,
      unpinnedDiscovered,
      missingPinned,
    };
    if (previous !== null && previous.fingerprint !== fingerprint) {
      const diff = diffCatalogues(previous.catalogue, catalogue);
      this.#bus.emitEvent("capability.drift", {
        old_fingerprint: previous.fingerprint,
        new_fingerprint: fingerprint,
        added_tools: diff.added,
        dropped_tools: diff.dropped,
        changed_tools: diff.changed,
        old_version: previous.catalogue.version,
        new_version: catalogue.version,
      });
      this.#emitLifecycle("DISCOVERY", "drift", undefined, {
        old_fingerprint: previous.fingerprint,
        new_fingerprint: fingerprint,
        added_tools: diff.added,
        dropped_tools: diff.dropped,
      });
    } else if (previous === null) {
      this.#emitLifecycle("DISCOVERY", "ok", undefined, {
        fingerprint,
        catalogue_version: catalogue.version,
        invocable,
        blocked_discovered: blockedDiscovered,
        unpinned_discovered: unpinnedDiscovered,
        missing_pinned: missingPinned,
      });
    }
    this.#trusted = next;
    return fingerprint;
  }

  #setHealth(next: PluginHealth, reason: string): void {
    const changed = next !== this.#health;
    this.#health = next;
    this.#healthReason = reason;
    if (changed) {
      this.#bus.emitEvent("health.changed", {
        state: next,
        fingerprint: this.#trusted?.fingerprint ?? null,
        reason,
      });
    }
  }

  #emitLifecycle(
    type: string,
    outcome: string,
    detail?: string,
    extra: Record<string, unknown> = {},
  ): void {
    this.#bus.emitEvent("lifecycle.attempt", {
      type,
      outcome,
      ...(detail === undefined ? {} : { detail }),
      ...extra,
    });
  }

  #receipt(
    tool: string,
    caller: InvocationCaller,
    correlationId: string,
    startedAtMs: number,
    outcome: PluginReceipt["outcome"],
    errorCode: PluginErrorCode | null,
    detail: string | null,
  ): PluginReceipt {
    return {
      correlation_id: correlationId,
      caller,
      plugin_id: this.#manifest.id,
      tool,
      outcome,
      duration_ms: Math.max(0, Math.round(this.#now().getTime() - startedAtMs)),
      error_code: errorCode,
      detail,
    };
  }

  #refuse(
    tool: string,
    caller: InvocationCaller,
    correlationId: string,
    startedAtMs: number,
    code: PluginErrorCode,
    detail: string,
    healthEffect?: RefusalMapping["health"],
  ): PluginInvocationResult {
    if (healthEffect !== undefined && healthEffect !== null) this.#setHealth(healthEffect, detail);
    const receipt = this.#receipt(
      tool,
      caller,
      correlationId,
      startedAtMs,
      "refused",
      code,
      detail,
    );
    this.#bus.emitReceipt(receipt);
    return { outcome: "refused", tool, code, detail, receipt };
  }

  #ok(
    tool: string,
    caller: InvocationCaller,
    correlationId: string,
    startedAtMs: number,
    value: unknown,
  ): PluginInvocationResult {
    const receipt = this.#receipt(tool, caller, correlationId, startedAtMs, "ok", null, null);
    this.#bus.emitReceipt(receipt);
    return { outcome: "ok", tool, value, receipt };
  }

  #dispatchContext(): DispatchContext {
    return { transport: this.#transport, client: this.#client, hostLabel: this.#hostLabel };
  }

  async invoke(request: InvocationRequest): Promise<PluginInvocationResult> {
    const startedAtMs = this.#now().getTime();
    const parsed = normalizeEnvelope(request);
    if (!parsed.ok) {
      return this.#refuse(
        parsed.tool,
        parsed.caller,
        parsed.correlation_id || "invalid-correlation",
        startedAtMs,
        "GATE_REFUSAL",
        parsed.detail,
      );
    }
    const req = parsed.value;
    if (req.contract_version !== undefined) {
      const version = req.contract_version.trim();
      const major = Number(version.split(".")[0]);
      if (
        !/^\d+\.\d+\.\d+/.test(version) ||
        !this.#hostContract.supportedMajors.includes(major) ||
        !this.#manifest.contract.version_range.startsWith(`^${String(major)}.`)
      ) {
        return this.#refuse(
          req.tool,
          req.caller,
          req.correlation_id,
          startedAtMs,
          "VERSION_MISMATCH",
          `envelope contract_version ${version} is outside manifest range ${this.#manifest.contract.version_range}`,
        );
      }
    }
    if (req.plugin_id !== undefined && req.plugin_id !== this.#manifest.id) {
      return this.#refuse(
        req.tool,
        req.caller,
        req.correlation_id,
        startedAtMs,
        "GATE_REFUSAL",
        `envelope plugin_id ${req.plugin_id} does not match manifest id ${this.#manifest.id}`,
      );
    }
    if (this.#blocked.has(req.tool)) {
      return this.#refuse(
        req.tool,
        req.caller,
        req.correlation_id,
        startedAtMs,
        "BLOCKED_SURFACE_ATTEMPT",
        `tool "${req.tool}" is declared in the manifest blocked_surfaces: ${this.#blockedReasons.get(req.tool) ?? "blocked"}`,
      );
    }
    if (this.#lifecycle === "DISABLED" || this.#health === "DISABLED") {
      return this.#refuse(
        req.tool,
        req.caller,
        req.correlation_id,
        startedAtMs,
        "VERSION_MISMATCH",
        this.#disabledReason ?? this.#healthReason,
      );
    }
    if (this.#health === "REGISTERED") {
      return this.#refuse(
        req.tool,
        req.caller,
        req.correlation_id,
        startedAtMs,
        "SURFACE_UNREACHABLE",
        "discovery pending",
      );
    }
    if (this.#health === "SESSION_REQUIRED") {
      return this.#refuse(
        req.tool,
        req.caller,
        req.correlation_id,
        startedAtMs,
        "BINDING_REQUIRED",
        this.#healthReason,
      );
    }
    if (this.#health === "SURFACE_DOWN") {
      return this.#refuse(
        req.tool,
        req.caller,
        req.correlation_id,
        startedAtMs,
        "SURFACE_UNREACHABLE",
        this.#healthReason,
      );
    }
    if (this.#closed) {
      return this.#refuse(
        req.tool,
        req.caller,
        req.correlation_id,
        startedAtMs,
        "SURFACE_UNREACHABLE",
        "plugin is closed",
      );
    }
    if (req.deadline_ms !== undefined && this.#now().getTime() - startedAtMs > req.deadline_ms) {
      return this.#refuse(
        req.tool,
        req.caller,
        req.correlation_id,
        startedAtMs,
        "GATE_REFUSAL",
        "deadline_ms exceeded before dispatch",
      );
    }

    let trusted = this.#trusted;
    if (trusted === null) {
      return this.#refuse(
        req.tool,
        req.caller,
        req.correlation_id,
        startedAtMs,
        "SURFACE_UNREACHABLE",
        "discovery pending",
      );
    }
    const discoveredAtMs = Date.parse(trusted.discoveredAt);
    if (!Number.isFinite(discoveredAtMs) || this.#now().getTime() - discoveredAtMs > this.#ttlMs) {
      try {
        const catalogue = await this.#transport.discover();
        const previous = trusted;
        const fingerprint = this.#applyCatalogue(catalogue);
        trusted = this.#trusted ?? trusted;
        if (previous.fingerprint !== fingerprint) {
          return this.#refuse(
            req.tool,
            req.caller,
            req.correlation_id,
            startedAtMs,
            "CAPABILITY_DRIFT",
            `capability drift: ${previous.fingerprint} -> ${fingerprint}`,
          );
        }
      } catch (error) {
        const failure = this.#classifyDiscoveryFailure(error);
        this.#lastBootFailure = { code: failure.code, detail: failure.detail };
        this.#lastRefreshAt = this.#now().toISOString();
        this.#rounds.push({
          trigger: "invoke-expiry",
          at: this.#lastRefreshAt,
          outcome: "failed",
          health: failure.health,
          reason: failure.detail,
          fingerprint: this.#trusted?.fingerprint ?? null,
        });
        this.#trimRounds();
        return this.#refuse(
          req.tool,
          req.caller,
          req.correlation_id,
          startedAtMs,
          failure.code === "SURFACE_UNREACHABLE" || failure.code === "SURFACE_DOWN"
            ? "SURFACE_UNREACHABLE"
            : failure.code === "MALFORMED_RESULT"
              ? "MALFORMED_RESULT"
              : failure.health === "SESSION_REQUIRED"
                ? "BINDING_REQUIRED"
                : "SURFACE_UNREACHABLE",
          failure.detail,
          failure.health,
        );
      }
      trusted = this.#trusted ?? trusted;
      this.#lastRefreshAt = this.#now().toISOString();
      this.#rounds.push({
        trigger: "invoke-expiry",
        at: this.#lastRefreshAt,
        outcome: "ok",
        health: "READY",
        reason: "rediscovered after TTL expiry",
        fingerprint: trusted.fingerprint,
      });
      this.#trimRounds();
    }

    if (!trusted.invocable.includes(req.tool)) {
      const pinned = this.#pinned.has(req.tool);
      const discovered = trusted.catalogue.tools.some((tool) => tool.name === req.tool);
      const detail = !pinned
        ? `tool "${req.tool}" is discovered but not pinned in the manifest (unadmitted); refused until reviewed`
        : discovered
          ? `tool "${req.tool}" is blocked`
          : `pinned tool "${req.tool}" is not in the discovered catalogue (dropped at refresh)`;
      return this.#refuse(
        req.tool,
        req.caller,
        req.correlation_id,
        startedAtMs,
        "BLOCKED_SURFACE_ATTEMPT",
        detail,
      );
    }
    const discoveredTool = trusted.catalogue.tools.find((tool) => tool.name === req.tool);
    const validation = validateToolArguments(req.tool, req.arguments, discoveredTool?.inputSchema);
    if (!validation.ok) {
      return this.#refuse(
        req.tool,
        req.caller,
        req.correlation_id,
        startedAtMs,
        "GATE_REFUSAL",
        validation.detail,
      );
    }
    const ctx = this.#dispatchContext();
    let dispatched;
    if (req.tool === "status" || req.tool === "retry" || req.tool === "git") {
      dispatched = await dispatchRaw(ctx, req.tool, validation.normalized);
    } else {
      if (validation.realmCall === undefined) {
        return this.#refuse(
          req.tool,
          req.caller,
          req.correlation_id,
          startedAtMs,
          "GATE_REFUSAL",
          `tool "${req.tool}" has no client call shape`,
        );
      }
      dispatched = await dispatchClientTool(ctx, validation.realmCall);
    }
    if (dispatched.outcome === "refused") {
      return this.#refuse(
        req.tool,
        req.caller,
        req.correlation_id,
        startedAtMs,
        dispatched.mapping.code,
        dispatched.mapping.detail,
        dispatched.mapping.health,
      );
    }
    if (!isRecord(dispatched.value)) {
      return this.#refuse(
        req.tool,
        req.caller,
        req.correlation_id,
        startedAtMs,
        "MALFORMED_RESULT",
        `Realm ${req.tool} result is not an object; refused rather than passed on as data`,
      );
    }
    return this.#ok(req.tool, req.caller, req.correlation_id, startedAtMs, dispatched.value);
  }
}

export function createRealmPlugin(options: RealmPluginOptions): RealmPlugin {
  return new RealmPlugin(options);
}

export { defaultRealmManifestPath };
export type { DaemonProbe, RealmPluginOptions, RealmPluginRecord, RealmPluginRefreshRound };
