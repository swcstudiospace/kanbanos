import { createHash } from "node:crypto";
import { createNodePluginAdapter } from "@kanbanos/adapters/plugins";
import {
  REALM_ENV_KEY,
  REALM_OFF_BANNER,
  applyRealmEnvOverlay,
  parseRealmModeEnv,
  realmModeEnvValue,
  realmModeClaimFromEnv,
  stripPrototypeMutatorEnvKeys,
  normalizeConnectorDisableAttemptId,
  recordRealmDisableAttempts,
  resolveRealmEnvOverlay,
  type RealmEnvOverlayResolution,
  type RealmMode,
} from "@kanbanos/realm-client";
import { createRealmPlugin } from "@kanbanos/realm-client/plugin";
import { createOfficialPluginPreparation } from "./app/bundled-plugins.js";
import { resolveKanbanOSPlugins } from "./plugins.js";
import { createMcpTransportFetch } from "@kanbanos/adapters";
import { createSharedKanbanOSCredentialStore } from "@kanbanos/adapters/auth";
import { createCredentialCipherBridge } from "@kanbanos/shared/credential-security";
import { credentialCipherReplySchema, kanbanosProtocolMethods } from "@kanbanos/shared";
import { createConfig, resolvePath } from "@kanbanos/adapters/config";
import { HookEventName, type McpElicitationPort, type McpNotificationPort } from "@kanbanos/contracts";
import { SUBSTRATE_SERVER_KEY_FINGERPRINT_ENV_VAR, SUBSTRATE_TOKEN_ENV_VAR, SubstrateSessionRegistry } from "@kanbanos/connectors";
import { createMainSubstrateBinding } from "./kanbanos-protocol/toolkit.js";
import { createNodeModelSelectionFacade } from "@kanbanos/provider-node";
import { completeNewModelSelection } from "@kanbanos/provider";
import type { EffectiveModelSelectionResolver } from "@kanbanos/shared/model-selection";
import { createNodeLoggerFactory } from "@kanbanos/adapters/logging";
import {
  createSkillCatalogSourceRegistry,
  type SkillCatalogSourceRegistry,
} from "@kanbanos/adapters/skills/catalog";
import {
  createInMemoryMcpToolCatalog,
  createMcpAdapterConnectionPool,
  createMcpConfigSourceRegistry,
  createMcpTelemetryTracker,
  type McpConfigSourceRegistry,
  type McpConnectionPool,
  type McpTelemetryTracker,
} from "@kanbanos/adapters/mcp";
import {
  kanbanosProtocolNotifications,
  type KanbanOSMcpResourceSample,
  type KanbanOSMcpTelemetryEvent,
} from "@kanbanos/shared";
import { createNodeSessionDataFiles, type SqliteSessionStore } from "@kanbanos/adapters/storage";
import { traceContextToLogContext, createRootTraceContext } from "@kanbanos/contracts";
import type { McpPort, McpToolCatalogPort, ModelSelection } from "@kanbanos/contracts";
import type { HookRegistration, PresentationSurface } from "@kanbanos/core";
import type { RunKanbanOSProtocolAgentOptions, KanbanOSAppOptions } from "./app/types.js";
import { createKanbanOSApp } from "./app/create-app.js";
import { RESERVED_KANBANOS_SLASH_COMMAND_NAMES } from "./slash-command-surface.js";
import {
  createNodeReplBrowserBroker,
  type NodeReplBrowserBroker,
} from "./app/node-repl-browser-broker.js";
import {
  openProtocolStartupStorage,
  prepareProtocolStartupStorage,
} from "./kanbanos-protocol/storage-startup.js";
import { closeSessionStore, getSessionDbPath } from "./app/session-store.js";
import { resolveMcpNodeFallbackProvider } from "./app/mcp-node-fallback.js";
import { getCliStorageRoot, getPluginStorageRoot, getProjectMemoryRoot } from "./app/paths.js";
import { startProcessProviderRegistryRuntime } from "./app/process-provider-registry-runtime.js";
import { scheduleStartupLogRetentionCleanup } from "./log-retention.js";
import { resolveProcessProviderEndpointRoutingPort } from "./provider-endpoint-routing.js";
import { StartupTimer, startupNow } from "./startup-logging.js";
import { installKanbanOSProtocolAiSdkWarningLogger } from "./kanbanos-protocol/ai-sdk-warning-logger.js";
import { createMuseBridgePortFromEnv } from "./muse-bridge-port.js";
import {
  createLoginProviderOriginsFromEnv,
  createProviderLoginPortFromEnv,
  createTemplateProbeTargetResolver,
  materializeLoginProvider,
} from "./provider-login-port.js";
import {
  createOfficialCommandAuthHeadersPort,
  createOfficialMcpAuthHeadersPort,
  type OfficialMcpAuthRequestContext,
} from "./kanbanos-protocol/official-mcp-auth-port.js";
import {
  createOfficialCommandEndpoint,
  type OfficialCommandEndpoint,
} from "./official-command-endpoint/index.js";
import {
  createOfficialMcpTrustedOriginRegistry,
  OFFICIAL_MCP_DEV_TRUSTED_ORIGINS_ENV,
  KANBANOS_WORKSPACE_IDENTITY_ENV,
  resolveRuntimeKanbanOSEndpointOrigin,
} from "@kanbanos/shared";
import { KanbanOSProtocolAgentServer } from "./kanbanos-protocol/server.js";
import { createProductionVerifySteeringSender } from "./kanbanos-protocol/steering-auth.js";
import { KanbanOSProtocolNdjsonConnection } from "./kanbanos-protocol/transport.js";
import { cleanupProtocolRuntime } from "./kanbanos-protocol/runtime-cleanup.js";
import { startProtocolResourceSampler } from "./kanbanos-protocol/resource-sampler.js";
import { acquireProtocolStartupResource } from "./kanbanos-protocol/startup-resource.js";
import {
  collectConnectorDisableAttempts,
  resolveUltrathinkHostEnv,
  startConnectorBoot,
  type ConnectorBootHandle,
} from "./connectors-boot/index.js";
import { createSessionHookAssembler } from "./core-prompt-router.js";
import { createSwarmRuntime, type SwarmRuntime } from "./swarm-runtime.js";
import { prepareKanbanOSTelemetryEnv, shutdownKanbanOSTelemetry } from "./telemetry-bootstrap.js";
import type { KanbanOSProcessResourceSampler } from "./process-resource-sampler.js";

export function applyProtocolPresentationSurface(
  options: Omit<KanbanOSAppOptions, "providerRegistry">,
  presentationSurface: PresentationSurface,
): Omit<KanbanOSAppOptions, "providerRegistry"> {
  return {
    ...options,
    runtimeConfig: {
      ...options.runtimeConfig,
      presentationSurface,
    },
  };
}

/**
 * 进程级 Registry 已就绪后，它就是当前 Environment 的模型事实源。
 *
 * 旧 workspace snapshot 不再参与 Provider 和 Model 执行。
 */
export function applyProtocolProviderRegistry(
  options: Omit<KanbanOSAppOptions, "providerRegistry">,
  providerRegistry: KanbanOSAppOptions["providerRegistry"],
  configuredDefaultModelSelection?: ModelSelection,
): KanbanOSAppOptions {
  return {
    ...options,
    providerRegistry,
    ...(configuredDefaultModelSelection ? { configuredDefaultModelSelection } : {}),
  };
}

/**
 * 给 Agent 的模型解析能力，只读同进程已应用的 Registry 快照。
 *
 * 缺档位默认不补（用户已保存的显式选择缺档位要报出来）。调用方声明
 * `completeMissingReasoningLevel` 时（系统替用户选的模型，如内置子智能体默认换 Flash），
 * 用 `completeNewModelSelection` 补档位，与用户在界面上主动选这个模型时拿到的档位相同，
 * 然后重新解析，保证补出来的档位仍经过同一套校验。
 */
export function createProtocolEffectiveModelSelectionResolver(
  modelSelectionFacade: Pick<ReturnType<typeof createNodeModelSelectionFacade>, "getView">,
): EffectiveModelSelectionResolver {
  const resolve = (selection: ModelSelection) =>
    modelSelectionFacade.getView(undefined, undefined, { selection });
  return (selection, options) => {
    let view = resolve(selection);
    if (
      options?.completeMissingReasoningLevel &&
      view.selectionIssue === "reasoning-level-missing" &&
      view.effectiveSelection
    ) {
      // 用解析后的 Provider 身份找档位表：账号套餐的 Provider 可能在解析时被换成当前生效的那个。
      const completed = completeNewModelSelection(view, view.effectiveSelection);
      if (completed) {
        view = resolve(completed);
      }
    }
    return {
      effectiveSelection: view.effectiveSelection ?? null,
      selectionIssue: view.selectionIssue,
    };
  };
}

/**
 * Records collected Realm disable attempts for one startup, selecting the
 * sink exactly as the protocol entrypoint must: through the registered
 * Realm plugin's `recordDisableAttempt` seam when a plugin exists, otherwise
 * through the warn audit log (a honoured-off session has no plugin — host
 * ports own it — and still needs the audit trail). Callers must invoke this
 * unconditionally for every startup, never only inside the plugin branch;
 * exported so tests exercise this selection itself, not just the sink helper.
 */
export function recordProtocolRealmDisableAttempts(input: {
  readonly attempts: readonly { readonly id: string; readonly source: string; readonly auditOnly?: boolean }[];
  readonly realmPlugin: { recordDisableAttempt(source: string): void } | undefined;
  readonly offHonoured: boolean;
  readonly warn: (source: string, offHonoured: boolean) => void;
  /**
   * Fired after each successful recording, before the next attempt. The
   * startup caller collects its partial progress here so a sink throw
   * mid-loop cannot lose already-recorded sources from the catch-path retry.
   */
  readonly onRecorded?: (source: string, id: string) => void;
}): string[] {
  return recordRealmDisableAttempts(
    input.attempts,
    {
      record: (source) => {
        if (input.realmPlugin !== undefined) {
          input.realmPlugin.recordDisableAttempt(source);
        } else {
          input.warn(source, input.offHonoured);
        }
      },
    },
    { onRecorded: input.onRecorded },
  );
}

/**
 * Failure-path counterpart to `recordProtocolRealmDisableAttempts`, invoked
 * from the Realm routing catch block. The caller clears any pre-created
 * Realm plugin before invoking this helper — a plugin whose creation path
 * did not complete cleanly, or whose `recordDisableAttempt` just threw, may
 * be inconsistent, so it is neither retried through its own seam nor
 * registered downstream. Remaining attempts therefore always go to the warn
 * sink here; there is no plugin branch on this path. Sources in
 * `alreadyRecorded` (recorded before the throw) are skipped, so a partial
 * recording is not duplicated; only Realm attempts may consume them, so a
 * non-Realm attempt sharing the same source string cannot splice/drop the
 * Realm attempt. On a throw mid-recording the sources recorded before it
 * are returned (and forwarded to `onRecorded` as they land) instead of being
 * lost. Best-effort by construction: a collection/recording failure here is
 * reported via `onFailure` and swallowed, so it can never escape the catch
 * block and abort startup. Exported so tests exercise this failure path
 * itself (through the warn sink the production catch block actually uses).
 */
export function recordProtocolRealmDisableAttemptsOnFailure(input: {
  readonly collectAttempts?: () => readonly { readonly id: string; readonly source: string; readonly auditOnly?: boolean }[];
  /** Attempts collected once by the caller (preferred; deterministic dedup vs alreadyRecorded). */
  readonly attempts?: readonly { readonly id: string; readonly source: string; readonly auditOnly?: boolean }[];
  readonly alreadyRecorded?: readonly string[];
  readonly offHonoured: boolean;
  readonly warn: (source: string, offHonoured: boolean) => void;
  readonly onFailure: (error: unknown) => void;
  readonly onRecorded?: (source: string, id: string) => void;
}): string[] {
  const partialRecorded: string[] = [];
  // F-9: keep every callback error, not just the first, so no distinct
  // onRecorded failure is silently dropped from diagnostics.
  const callbackErrors: unknown[] = [];
  const report = (error: unknown) => {
    try {
      input.onFailure(error);
    } catch {
      // Reporting shares the (possibly failed) warn logger; swallow so this
      // helper can never escape the caller's catch block.
    }
  };
  try {
    // Count-aware consumption: `alreadyRecorded` holds one entry per
    // attempt that actually landed before the throw, so skip exactly
    // that many occurrences of each Realm source. Duplicate Realm
    // attempts sharing one source (e.g. `--disable-connector` used
    // twice) beyond the landed count are still recorded here; a
    // non-Realm attempt sharing a source never consumes a count.
    const alreadyRecordedCounts = new Map<string, number>();
    const alreadyRecordedSourceCounts = new Map<string, number>();
    for (const entry of input.alreadyRecorded ?? []) {
      const sep = entry.indexOf("\0");
      if (sep >= 0) {
        alreadyRecordedCounts.set(entry, (alreadyRecordedCounts.get(entry) ?? 0) + 1);
      } else {
        alreadyRecordedSourceCounts.set(entry, (alreadyRecordedSourceCounts.get(entry) ?? 0) + 1);
      }
    }
    const attempts = (input.attempts ?? input.collectAttempts?.() ?? []).filter((attempt) => {
      // Audit-only (case-variant-key) attempts still audit here; `auditOnly`
      // only bars toggle application, never recording (see mode.ts).
      const normalisedId = normalizeConnectorDisableAttemptId(attempt.id);
      if (normalisedId !== "realm") return true;
      const pairKey = `${attempt.source}\0${normalisedId}`;
      const pairRemaining = alreadyRecordedCounts.get(pairKey) ?? 0;
      if (pairRemaining > 0) {
        alreadyRecordedCounts.set(pairKey, pairRemaining - 1);
        return false;
      }
      const sourceRemaining = alreadyRecordedSourceCounts.get(attempt.source) ?? 0;
      if (sourceRemaining <= 0) return true;
      alreadyRecordedSourceCounts.set(attempt.source, sourceRemaining - 1);
      return false;
    });
    const recorded = recordProtocolRealmDisableAttempts({
      attempts,
      realmPlugin: undefined,
      offHonoured: input.offHonoured,
      warn: input.warn,
      onRecorded: (source, id) => {
        try {
          input.onRecorded?.(source, id);
        } catch (error) {
          callbackErrors.push(error);
        } finally {
          partialRecorded.push(source);
        }
      },
    });
    for (const callbackError of callbackErrors) report(callbackError);
    return recorded;
  } catch (error) {
    // Deferred callback errors must not be lost when the sink itself
    // throws mid-loop: report each (in occurrence order) before the sink
    // error, through the swallowing `report` helper.
    for (const callbackError of callbackErrors) report(callbackError);
    report(error);
    return partialRecorded;
  }
}

/**
 * True when a per-session app must provision its own Realm plugin: no
 * startup-global plugin exists, yet the session env claims Realm
 * semantics (`read_only`/`on`, or — when the startup plan was not
 * honoured-off — an unset value that downstream would provision-derive).
 * This covers caller `read_only` narrowing of a honoured-off startup, the
 * routing-failure path (no plan: the overlay forces `read_only`), and the
 * post-routing plugin-creation-failure path (a kept plan still claims
 * `on`/`read_only` while the startup plugin was cleared). Env semantics
 * alone would claim a Realm session with no plugin/provision behind it,
 * so the entrypoint creates a per-session plugin for exactly these cases
 * (and fails session creation if that throws, rather than silently
 * handing out a plugin-less session). A honoured-off `off` session needs
 * none: host ports own it.
 */
export function needsPerSessionRealmPlugin(input: {
  readonly sessionEnv: Readonly<Record<string, string | undefined>>;
  readonly offHonoured: boolean;
  readonly hasStartupRealmPlugin: boolean;
}): boolean {
  if (input.hasStartupRealmPlugin) return false;
  // Shared safest-mode precedence (`read_only > off > on`) over all case
  // variants — identical to `perSessionRealmClaim`, so an `off`+`on`
  // session claims `off` here too. But the claim alone does not settle
  // plugin need: `applyRealmEnvOverlay` maps that same off+on mix (and a
  // plain `off`) to `read_only` (routed `on`/`read_only` or missing plan)
  // or unset (unset plan) under every non-honoured-off plan, and only a
  // honoured-off plan keeps it `off`. So an `off` claim behind a
  // non-honoured-off startup still needs a per-session plugin —
  // otherwise the session would carry the overlay's `read_only` env
  // claiming Realm isolation with no plugin behind it (the dangling
  // claim this helper exists to prevent).
  const claimedMode = perSessionRealmClaim(input.sessionEnv);
  if (claimedMode === "read_only" || claimedMode === "on") return true;
  if (claimedMode === "off") return !input.offHonoured;
  // Unset: behind a honoured-off startup the host ports own the session,
  // so no plugin is needed. Otherwise (no startup plugin, not
  // honoured-off) this session reached here only on a routing/plugin-
  // creation failure path: a routing failure's missing plan already pins
  // `read_only` in the overlay (claimed `read_only` above), while a
  // plugin-creation failure behind a kept unset plan leaves the claim
  // unset — downstream would then provision-derive `on` with no plugin
  // behind it (the dangling claim this helper exists to prevent).
  // Provisioning here lets `buildPerSessionRealmEnv` pin the unset claim
  // to `read_only` fail-closed with a backing plugin, so env and plugin
  // always agree.
  return !input.offHonoured;
}

/**
 * F-4: the mode a session env claims (case-insensitive), or `undefined` when
 * unset/unknown. This claim — not a forced `read_only` — seeds the per-session
 * plugin env, so an `on`/unset claim on the routing/plugin-creation-failure
 * path keeps its intended semantics instead of being silently downgraded.
 */
export function perSessionRealmClaim(
  sessionEnv: Readonly<Record<string, string | undefined>>,
): string | undefined {
  // Deterministic safest-mode precedence over ALL case-variant keys, never
  // first-in-Object.keys-order: read_only > off > on. Duplicate variants
  // holding different modes must claim the same result regardless of
  // insertion order.
  return realmModeClaimFromEnv(sessionEnv);
}

/**
 * F-4: builds the env a per-session plugin is provisioned from. The session's
 * claimed mode (when present) passes through the startup plan overlay: a honoured-off `read_only` narrowing
 * stays `read_only`, a routed `on` stays `on` (downstream still fail-closes
 * without a proven-active provision), and unset stays unset (provision-derived).
 * Only a missing plan (routing itself threw) forces `read_only` fail-closed,
 * which callers must log as a downgrade, never as a honoured-off narrowing.
 */
export function buildPerSessionRealmEnv(input: {
  readonly sessionEnv: Readonly<Record<string, string | undefined>>;
  readonly plan: RealmEnvOverlayResolution | undefined;
  /**
   * F-5: the pre-ultrathink app env (already plan-overlaid). `resolveUltrathinkHostEnv`
   * deletes a routed `on` (only a `read_only` pin survives it), so on the
   * startup-plugin-creation-failure path the claim must be recovered from
   * this env or `buildPerSessionRealmEnv` would pin `read_only` over a
   * routed `on`. Consulted only when `sessionEnv` claims nothing.
   */
  readonly preUltrathinkEnv?: Readonly<Record<string, string | undefined>>;
}): Record<string, string | undefined> {
  const claimed =
    perSessionRealmClaim(input.sessionEnv) ??
    (input.preUltrathinkEnv !== undefined
      ? perSessionRealmClaim(input.preUltrathinkEnv)
      : undefined);
  // F-4: an unset claim reaching here is provisioned only on the
  // routing/plugin-creation failure path (no startup plugin), so pin it
  // fail-closed to `read_only` instead of layering unset over the raw
  // startup env. The resulting plugin env and (via
  // `narrowSessionEnvToRealmEnv`) the session env then agree on an
  // explicit mode rather than the plugin resolving provision-derived
  // while the session env advertises unset.
  return applyRealmEnvOverlay(
    {
      ...input.sessionEnv,
      [REALM_ENV_KEY]: claimed ?? "read_only",
    },
    input.plan,
    // Only reached when no startup plugin exists (`needsPerSessionRealmPlugin`),
    // so a caller narrowing must survive a honoured-off plan here (F-6).
    { hasStartupRealmPlugin: false },
  );
}

/**
 * F-4/F-5: copies `sessionEnv` with the effective mode for the session.
 * When `options.resolvedMode` is supplied (the per-session plugin's actual
 * `mode()`), it wins over the plugin-built env's claim: a provision
 * failure that downgraded the plugin `on` -> `read_only` must be written
 * to the session env, and a not-yet-probed (`undefined`) mode fails
 * closed to `read_only` instead of forwarding a claimed `on`. Without
 * options (legacy callers/tests), the plugin-built env's canonical claim
 * is used and an unset claim stays unset (provision-derived).
 */
export function narrowSessionEnvToRealmEnv(
  sessionEnv: Readonly<Record<string, string | undefined>>,
  narrowedRealmEnv: Readonly<Record<string, string | undefined>>,
  options?: { readonly resolvedMode?: RealmMode },
): Record<string, string | undefined> {
  const hasResolved = options !== undefined && "resolvedMode" in options;
  const effective = hasResolved
    ? options.resolvedMode
    : parseRealmModeEnv(narrowedRealmEnv[REALM_ENV_KEY]);
  const result: Record<string, string | undefined> = { ...sessionEnv };
  // F-7: this copy becomes a spawned/session env; strip prototype-mutator
  // keys (e.g. own `__proto__`) before any downstream merge/assignment.
  stripPrototypeMutatorEnvKeys(result);
  for (const key of Object.keys(result)) {
    if (key.toLowerCase() === REALM_ENV_KEY.toLowerCase()) delete result[key];
  }
  if (hasResolved) {
    result[REALM_ENV_KEY] = realmModeEnvValue(effective ?? "read_only");
  } else if (effective !== undefined) {
    result[REALM_ENV_KEY] = realmModeEnvValue(effective);
  }
  return result;
}

/**
 * F-5: the per-session plugin's resolved mode, coordinated with its first
 * probe. A freshly created non-DISABLED plugin reports `mode() ===
 * undefined` until the first refresh settles, so reading it synchronously
 * after creation fail-closes the session env to `read_only` even when the
 * plugin later resolves to `on` behind a claimed `on`/unset env. Await
 * the plugin's `ready` promise (first refresh; the real plugin's `ready`
 * never rejects) before re-reading `mode()`; an already-defined mode
 * (e.g. DISABLED `read_only`) returns without waiting. Still `undefined`
 * afterwards (probe threw / no `mode` function) lets the caller fail
 * closed via `narrowSessionEnvToRealmEnv`.
 */
export async function resolvePerSessionRealmPluginMode(
  plugin: {
    readonly mode?: unknown;
    readonly ready?: unknown;
  },
  options?: { readonly timeoutMs?: number },
): Promise<RealmMode | undefined> {
  let modeFn: unknown;
  try {
    modeFn = plugin.mode;
  } catch {
    return undefined;
  }
  if (typeof modeFn !== "function") return undefined;
  const readMode = (): RealmMode | undefined => {
    try {
      return (modeFn as () => RealmMode | undefined).call(plugin);
    } catch {
      // F-6: a foreign/fake plugin whose mode() throws must fail closed
      // (undefined -> caller narrows to read_only), not escape provisioning.
      return undefined;
    }
  };
  let mode = readMode();
  if (mode !== undefined) return mode;
  let ready: unknown;
  try {
    ready = plugin.ready;
  } catch {
    return mode;
  }
  let readyThen: unknown;
  try {
    readyThen =
      ready !== null && (typeof ready === "object" || typeof ready === "function")
        ? (ready as { then?: unknown }).then
        : undefined;
  } catch {
    return mode;
  }
  if (typeof readyThen === "function") {
    try {
      // F-11: bound the wait like every other close/provision path (1s
      // default): a hanging transport must not hang session creation
      // forever. On timeout fall through to the re-read, which fails
      // closed via the caller when still undefined.
      const timeoutMs = options?.timeoutMs ?? 1000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          ready,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Realm plugin ready timed out after ${timeoutMs}ms`)),
              timeoutMs,
            );
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    } catch {
      // A rejecting/timing-out ready (fake/foreign plugin) still falls
      // through to the re-read below, which fails closed when undefined.
    }
    mode = readMode();
  }
  return mode;
}

/**
 * F-3/F-4: closes one per-session plugin and removes it from the startup
 * registry only after `close()` succeeds, so long-running startups cannot
 * accumulate plugin/provision resources across sessions. On failure or
 * timeout the entry stays registered and the attempt is cleared (or, for a
 * timed-out close still running, the pending close is retained), so the
 * startup `finally` sweep can retry the close — awaiting the same pending
 * close rather than invoking a second one after a timeout. The error is
 * reported via `onError` and swallowed (best-effort cleanup); a throwing
 * `close()` neither blocks the sweep of the remaining plugins nor orphans
 * this one.
 */
const inFlightPerSessionDisposals = new WeakMap<object, Promise<void>>();
const pendingPerSessionCloses = new WeakMap<object, Promise<void>>();
/** F-4: resolves only after the settlement handler has run, so shared waiters reading the WeakSets after awaiting it observe the actual close outcome, not timing-dependent state. */
const settledPerSessionCloses = new WeakMap<object, Promise<void>>();
const successfullyDisposedPerSessionPlugins = new WeakSet<object>();
/** F-8 round-2: callbacks fired once when a plugin is successfully disposed (any path), so `beforeExit` fallbacks can unregister instead of accumulating. */
const perSessionPluginDisposedHooks = new WeakMap<object, Set<() => void>>();
/** F-8 round-2: at most one registered `beforeExit` fallback handler per plugin, across repeated bindings. */
const perSessionFallbackHandlers = new WeakMap<object, () => void>();
function notifyPerSessionPluginDisposed(plugin: object): void {
  const hooks = perSessionPluginDisposedHooks.get(plugin);
  if (hooks === undefined) return;
  perSessionPluginDisposedHooks.delete(plugin);
  for (const hook of hooks) {
    try {
      hook();
    } catch {
      // Notification only; disposal already succeeded.
    }
  }
}
/** Close succeeded but registry removal may still be pending (e.g. frozen array): retry removal without re-closing. */
const closedPerSessionPlugins = new WeakSet<object>();
/** F-5: live remove-retry timer per plugin (at most one chain); cleared on success. */
const removeRetryTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();
const attemptedPerSessionDisposals = new WeakSet<object>();

export async function disposePerSessionRealmPlugin(
  sessionRealmPlugins: readonly { close(): Promise<void> }[],
  plugin: { close(): Promise<void> },
  onError?: (error: unknown) => void,
  options?: { readonly closeTimeoutMs?: number; readonly awaitPendingOnly?: boolean },
): Promise<boolean> {
  const report = (error: unknown): void => {
    try {
      onError?.(error);
    } catch {
      // Reporting shares the logger; cleanup must never escape.
    }
  };
  const awaitBounded = async (promise: Promise<unknown>): Promise<void> => {
    // F-8: `awaitPendingOnly` waits are always bounded (default 1s) so a
    // never-settling pending close cannot hang the caller forever.
    const timeoutMs = options?.closeTimeoutMs ?? 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<never>((_r, reject) => {
          // Ref'd on purpose (F-6): if the hung close is the only remaining
          // work, an unref'd timer would let Node exit before it fires.
          timer = setTimeout(() => reject(new Error(`Realm plugin close timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  };
  // Registry removal is best-effort but only a successful removal (or
  // confirmed absence) counts as disposed: a frozen registry must not be
  // masked by the WeakSet short-circuit while the entry leaks.
  const removeFromRegistry = (reportFailure = true): boolean => {
    try {
      const index = sessionRealmPlugins.indexOf(plugin);
      if (index < 0) return true;
      (sessionRealmPlugins as { close(): Promise<void> }[]).splice(index, 1);
      return sessionRealmPlugins.indexOf(plugin) < 0;
    } catch (error) {
      if (reportFailure) report(error);
      return false;
    }
  };
  // F-5: silent post-close removal retry. The settlement handler owns the
  // first (reported) attempt; if it fails transiently, a single-shot caller
  // must not leak the entry forever with no retry scheduled. Retries are
  // silent (the failure was already reported once) and bounded.
  const retryRemoveAfterClose = (): boolean => {
    if (successfullyDisposedPerSessionPlugins.has(plugin)) return true;
    if (!closedPerSessionPlugins.has(plugin)) return false;
    if (removeFromRegistry(false)) {
      attemptedPerSessionDisposals.delete(plugin);
      successfullyDisposedPerSessionPlugins.add(plugin);
      notifyPerSessionPluginDisposed(plugin);
      return true;
    }
    return false;
  };
  const scheduleRemoveRetry = (): void => {
    // F-5: at most one retry chain per plugin, tracked so it can be
    // cleared on success; timers are unref'd so a frozen registry can
    // never keep the event loop alive or splice after shutdown.
    if (removeRetryTimers.has(plugin)) return;
    let attempts = 0;
    const retry = (): void => {
      if (successfullyDisposedPerSessionPlugins.has(plugin)) {
        removeRetryTimers.delete(plugin);
        return;
      }
      attempts++;
      if (retryRemoveAfterClose()) {
        removeRetryTimers.delete(plugin);
        return;
      }
      // Bounded retry: a permanently frozen registry must not spin a
      // perpetual <=1s chain for the process lifetime (leaking the
      // closure/plugin from GC). Give up after a finite number of attempts
      // (backoff capped at 1s, unref'd so it never keeps the process alive
      // alone); a later dispose call can schedule a fresh chain.
      if (attempts >= 100) {
        removeRetryTimers.delete(plugin);
        return;
      }
      const delay = Math.min(1000, 10 * 2 ** attempts);
      const timer = setTimeout(retry, delay);
      timer.unref();
      removeRetryTimers.set(plugin, timer);
    };
    const timer = setTimeout(retry, 10);
    timer.unref();
    removeRetryTimers.set(plugin, timer);
  };
  // WeakMap/WeakSet keys must be objects: a primitive/null plugin would
  // throw TypeError on the tracking calls below. Fail closed (report,
  // stay registered, never mark disposed) instead of escaping.
  if (plugin === null || (typeof plugin !== "object" && typeof plugin !== "function")) {
    report(new TypeError("Realm plugin disposal requires an object plugin"));
    return false;
  }
  if (successfullyDisposedPerSessionPlugins.has(plugin)) {
    if (removeFromRegistry()) return true;
    return false;
  }
  if (closedPerSessionPlugins.has(plugin)) {
    // F-5: retry removal on every call, even if a prior removal attempt
    // was recorded: a transiently failing/frozen registry may later
    // succeed, and short-circuiting on `attempted` would leak the entry
    // forever behind a fabricated permanent-failure error. Removal is
    // only terminal once it actually succeeds (`removeFromRegistry`
    // reports the real error on each failure).
    if (removeFromRegistry()) {
      attemptedPerSessionDisposals.delete(plugin);
      successfullyDisposedPerSessionPlugins.add(plugin);
      notifyPerSessionPluginDisposed(plugin);
      return true;
    }
    // F-7: a single-shot caller hitting this closed-but-not-removed branch
    // must not leak the registry entry until a later dispose that may
    // never come — schedule the silent removal retry like the settlement
    // handler does.
    scheduleRemoveRetry();
    return false;
  }
  // F-5: a concurrent disposal shares the in-flight close instead of seeing
  // the plugin already removed from the registry and returning while it is
  // still closing.
  const inFlight = inFlightPerSessionDisposals.get(plugin);
  if (inFlight !== undefined) {
    // F-4: resolve through the settlement promise (which completes only
    // after the settlement handler has marked the WeakSets) with THIS
    // caller's bound, never the owner's bounded attempt: a timed-out
    // owner's attempt rejects while its close is still pending, and
    // reading the WeakSets then would return timing-dependent state.
    const sharedSettled =
      settledPerSessionCloses.get(plugin) ?? pendingPerSessionCloses.get(plugin);
    if (sharedSettled !== undefined) {
      try {
        await awaitBounded(sharedSettled);
      } catch (error) {
        report(error);
        return false;
      }
      return successfullyDisposedPerSessionPlugins.has(plugin);
    }
    // No settlement/pending captured: await the owner's attempt (owner
    // owns reporting), then re-check for a retained pending/settled close
    // (owner timed out before settlement) and await that before reading
    // state, so the returned boolean is the actual close outcome.
    try {
      await inFlight;
    } catch {
      // Owner reports the attempt failure; this caller only observes state.
    }
    const lateSettled =
      settledPerSessionCloses.get(plugin) ?? pendingPerSessionCloses.get(plugin);
    if (lateSettled !== undefined) {
      try {
        await awaitBounded(lateSettled);
      } catch (error) {
        report(error);
        return false;
      }
    }
    return successfullyDisposedPerSessionPlugins.has(plugin);
  }
  // Registry removal happens only after a successful close (F-4), and is
  // best-effort (F-6): until removal succeeds the entry stays registered
  // (without re-closing, via `closedPerSessionPlugins`) so the startup
  // `finally` sweep can retry.
  // A timed-out close may still be running (F-4): await that same pending
  // close instead of invoking `close()` a second time concurrently.
  const pendingClose =
    settledPerSessionCloses.get(plugin) ?? pendingPerSessionCloses.get(plugin);
  if (pendingClose !== undefined) {
    try {
      await awaitBounded(pendingClose);
    } catch (error) {
      report(error);
      return false;
    }
    // The closing settlement handler (registered before this await) is the
    // sole owner of removal/reporting for this close: it already ran
    // (handlers fire in registration order) and either marked the plugin
    // disposed (removed) or closed-but-not-removed (failure reported
    // once). Never remove/report a second time here — a frozen-registry
    // error would double-report and race the handler. A
    // closed-but-not-removed plugin returns false. F-7: surface the removal
    // failure in THIS call and retain `attempted` as terminal so later calls
    // fail without re-splicing a frozen registry forever.
    if (successfullyDisposedPerSessionPlugins.has(plugin)) return true;
    // F-5: retry removal here before returning false — the settlement
    // handler's removal may have failed transiently, and a caller that
    // only calls once (startup sweep, app-close binding) must not leak
    // the entry until a later call that may never come.
    if (closedPerSessionPlugins.has(plugin) && removeFromRegistry()) {
      attemptedPerSessionDisposals.delete(plugin);
      successfullyDisposedPerSessionPlugins.add(plugin);
      notifyPerSessionPluginDisposed(plugin);
      return true;
    }
    return false;
  }
  // Background completion for a timed-out bound app close: share only
  // already-started state above; never invoke a fresh `close()` here.
  if (options?.awaitPendingOnly === true) return false;
  let closeFn: unknown;
  try {
    closeFn = (plugin as { close?: unknown } | null | undefined)?.close;
  } catch (error) {
    // A throwing close getter is a broken plugin, not a plugin with
    // nothing to close: report and fail without marking disposed or
    // removing it, so its resources are not silently leaked as cleaned up.
    report(error);
    return false;
  }
  if (typeof closeFn !== "function") {
    // A missing/non-function close is a broken plugin, not a disposed one:
    // fail closed (report, stay registered, never mark closed/disposed) so
    // the startup sweep can retry/inspect it instead of leaking its
    // resources as silently cleaned up.
    report(new TypeError("Realm plugin close is not a function"));
    return false;
  }
  if (attemptedPerSessionDisposals.has(plugin)) return false;
  // F-10: mark attempted only after deferred setup below succeeds (just
  // before invoking close), so a Promise/setup throw cannot leak a stale
  // attempted mark that makes the plugin permanently undisposable.
  // Deferred close (F-4): register pending/settlement/in-flight BEFORE
  // invoking `close()`. An immediately-invoked async close runs `close()`
  // synchronously before `pendingPerSessionCloses` is retained, so a
  // synchronous throw (or a non-promise return, or a re-entrant dispose
  // during the synchronous invocation) diverged the retry bookkeeping
  // from the single-close contract. Settling the deferred from the
  // captured `closeFn` result (via `Promise.resolve`, so a non-promise
  // return is a success) guarantees the settlement handler below is the
  // sole owner that clears `attemptedPerSessionDisposals`.
  let resolveClosing!: () => void;
  let rejectClosing!: (error: unknown) => void;
  const closing = new Promise<void>((resolve, reject) => {
    resolveClosing = () => resolve();
    rejectClosing = reject;
  });
  pendingPerSessionCloses.set(plugin, closing);
  // Settlement handler: on success mark disposed and remove from the
  // registry here too, so a close completing after a caller's timeout
  // does not linger until the startup sweep; on failure clear the attempt
  // so a later sweep can retry, keeping the entry registered meanwhile.
  // F-4: `settled` resolves after this handler completes; shared waiters
  // await it (not raw `closing`) so their WeakSet read is post-settlement.
  // The holder avoids the handler closing over the `settled` const being
  // initialised; it only ever reads the holder, which is assigned before
  // any settlement callback can run. `closeTimedOut` lets the settlement
  // handler own reporting exactly once when the owner's bound already
  // fired: a timeout-then-success close reports nothing, a
  // timeout-then-failure close reports the real close error here (the
  // owner suppresses its timeout report below).
  let closeTimedOut = false;
  const settledRef: { readonly current?: Promise<void> } = {};
  const settled = closing.then(
    () => {
      if (pendingPerSessionCloses.get(plugin) === closing) {
        pendingPerSessionCloses.delete(plugin);
      }
      if (settledRef.current !== undefined && settledPerSessionCloses.get(plugin) === settledRef.current) {
        settledPerSessionCloses.delete(plugin);
      }
      attemptedPerSessionDisposals.delete(plugin);
      closedPerSessionPlugins.add(plugin);
      if (removeFromRegistry()) {
        successfullyDisposedPerSessionPlugins.add(plugin);
        notifyPerSessionPluginDisposed(plugin);
      } else {
        scheduleRemoveRetry();
      }
    },
    (error: unknown) => {
      if (pendingPerSessionCloses.get(plugin) === closing) {
        pendingPerSessionCloses.delete(plugin);
      }
      if (settledRef.current !== undefined && settledPerSessionCloses.get(plugin) === settledRef.current) {
        settledPerSessionCloses.delete(plugin);
      }
      // Always clear the attempted mark once the close has settled
      // (rejected), even if it timed out first: the pending close is gone,
      // so a later retry cannot run concurrently with it and stays safe.
      // Retaining the mark would make the plugin permanently undisposable.
      attemptedPerSessionDisposals.delete(plugin);
      if (closeTimedOut) report(error);
    },
  );
  (settledRef as { current?: Promise<void> }).current = settled;
  settledPerSessionCloses.set(plugin, settled);
  const attempt = (async () => {
    const timeoutMs = options?.closeTimeoutMs ?? 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        closing,
        new Promise<never>((_resolvePromise, reject) => {
          // Ref'd on purpose (F-6), as in `awaitBounded` above.
          timer = setTimeout(() => {
            closeTimedOut = true;
            reject(new Error(`Realm plugin close timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  })();
  inFlightPerSessionDisposals.set(plugin, attempt);
  // Invoke only now that pending/settlement/in-flight are all retained
  // (F-4): a synchronous throw or non-promise return settles the deferred
  // through the same settlement handler, and a re-entrant dispose during
  // the synchronous invocation shares this attempt instead of returning
  // false before any pending close existed.
  attemptedPerSessionDisposals.add(plugin);
  try {
    const closeResult = (closeFn as () => unknown).call(plugin);
    Promise.resolve(closeResult).then(
      () => resolveClosing(),
      (error: unknown) => rejectClosing(error),
    );
  } catch (error) {
    rejectClosing(error);
  }
  try {
    await attempt;
    // Settlement handler already made the reported removal attempt;
    // retry silently here so a transient failure does not leak for
    // single-shot callers (F-5), then report the actual outcome.
    if (successfullyDisposedPerSessionPlugins.has(plugin)) return true;
    return retryRemoveAfterClose();
  } catch (error) {
    // Keep the entry registered (F-4): the settlement handler clears the
    // attempt (or retains the pending close on timeout) so the startup
    // `finally` sweep can retry/await it instead of leaking the plugin.
    // A timeout is not reported here: the close may still succeed, and
    // reporting the timeout as a failure for a successful close would
    // double-report. The settlement handler reports a later real
    // rejection exactly once (see `closeTimedOut` above).
    if (!closeTimedOut) report(error);
    return false;
  } finally {
    if (inFlightPerSessionDisposals.get(plugin) === attempt) {
      inFlightPerSessionDisposals.delete(plugin);
    }
  }
}

/**
 * F-3: binds a per-session plugin's disposal to the owning app's own `close`,
 * so it is released when that individual `createKanbanOSApp` session ends.
 * Idempotent: a repeated `close()` never re-closes the plugin, and the plugin
 * is disposed even when the app's original `close` throws.
 */
export function bindPerSessionRealmPluginToAppClose(input: {
  readonly app: { close?: () => Promise<void> };
  readonly sessionRealmPlugins: readonly { close(): Promise<void> }[];
  readonly plugin: { close(): Promise<void> };
  readonly onError?: (error: unknown) => void;
  readonly closeTimeoutMs?: number;
}): void {
  const reportBindFailure = (error: unknown): void => {
    try {
      input.onError?.(error);
    } catch {
      // Reporting shares the logger; binding must never escape.
    }
  };
  let originalClose: (() => Promise<void>) | undefined;
  // F-8: defer the failure path until registerFallbackDisposal exists
  // (below), so an unreadable app.close still gets the beforeExit fallback.
  let originalCloseReadError: unknown;
  let hasOriginalCloseReadError = false;
  try {
    originalClose = input.app.close;
  } catch (error) {
    originalCloseReadError = error;
    hasOriginalCloseReadError = true;
  }
  let disposed = false;
  let inFlight: Promise<void> | undefined;
  let pluginDisposed = false;
  let originalClosed = false;
  // Hoisted above `boundClose` (F-5): the setter below (`input.app.close =
  // boundClose`) or any re-entrant close during installation can invoke
  // `boundClose` before the installation code runs; referencing the
  // descriptor there must not hit the TDZ.
  let originalDescriptor: PropertyDescriptor | undefined;
  try {
    originalDescriptor = Object.getOwnPropertyDescriptor(input.app, "close");
  } catch {
    originalDescriptor = undefined;
  }
  // F-9 round-3: capture the bind-time close getter wherever it lives on
  // the chain (own or prototype), so retries never re-invoke a prototype
  // getter that was already invoked once at bind time.
  let bindTimeCloseGetter: (() => unknown) | undefined;
  try {
    let level: object | null = input.app;
    while (level !== null && bindTimeCloseGetter === undefined) {
      const desc = Object.getOwnPropertyDescriptor(level, "close");
      if (desc?.get !== undefined) bindTimeCloseGetter = desc.get as () => unknown;
      level = Object.getPrototypeOf(level);
    }
  } catch {
    bindTimeCloseGetter = undefined;
  }
  // F-6: on a bounded-timeout disposal the app close still returns, but
  // disposal must not be abandoned to a possible startup sweep/second
  // app.close: keep awaiting the already-pending close in the
  // background (never invoking a fresh close) and complete the binding
  // flags when it settles successfully.
  // F-8: single shared background disposal (bounded, never a fresh
  // close). A secondary `app.close()` shares `pendingDisposal` instead
  // of starting a second in-flight close while it is still running.
  let pendingDisposal: Promise<void> | undefined;
  const boundHolder: { fn?: () => Promise<void> } = {};
  // F-6: resolve the app's close as it is NOW, skipping our own installed
  // boundClose. Own accessor (if any) is re-invoked fresh; otherwise walk
  // the chain (an own replacement assignment is found first, else the
  // current prototype descriptor/getter). Falls back to the bind-time
  // capture when no descriptor survives installation.
  const resolveCurrentOriginalClose = (): (() => Promise<void>) | undefined => {
    if (originalDescriptor?.get !== undefined) {
      // F-8: never re-invoke the bind-time getter — a getter returning a
      // fresh wrapper per access would hand back a different function
      // than the captured original (double/no call depending on side
      // effects). The bind-time capture already invoked it exactly once.
      return originalClose;
    }
    let level: object | null = input.app;
    while (level !== null) {
      const desc = Object.getOwnPropertyDescriptor(level, "close");
      if (desc !== undefined) {
        if (desc.get !== undefined) {
          // F-9 round-3: the bind-time getter (incl. prototype getters)
          // is never re-invoked on retry — return the bind-time capture.
          if (bindTimeCloseGetter !== undefined && desc.get === bindTimeCloseGetter) {
            return originalClose;
          }
          const resolved = desc.get.call(input.app) as unknown;
          return resolved === (boundHolder.fn as unknown) ? originalClose : (resolved as (() => Promise<void>) | undefined);
        }
        if (typeof desc.value === "function" && desc.value !== boundHolder.fn) {
          return desc.value as () => Promise<void>;
        }
        if (desc.value !== undefined && desc.value !== boundHolder.fn) return desc.value as () => Promise<void>;
        // own boundClose: keep walking to the prototype chain.
      }
      level = Object.getPrototypeOf(level);
    }
    return originalClose;
  };
  // F-8 round-2: the registered `beforeExit` fallback (if any), removable
  // once this plugin is disposed by any path (app close, startup sweep,
  // or the fallback itself) via the disposal hooks in `disposePerSessionRealmPlugin`.
  let fallbackHandler: (() => void) | undefined;
  const unregisterFallbackDisposal = (): void => {
    if (fallbackHandler === undefined) return;
    const handler = fallbackHandler;
    fallbackHandler = undefined;
    try {
      if (perSessionFallbackHandlers.get(input.plugin) === handler) {
        perSessionFallbackHandlers.delete(input.plugin);
      }
    } catch {
      // Non-object plugin: nothing was ever recorded.
    }
    try {
      process.removeListener("beforeExit", handler);
    } catch {
      // Best-effort; a later `process.once` fire still no-ops when disposed (registry check below).
    }
  };
  const schedulePendingPluginDisposal = (): void => {
    if (pendingDisposal !== undefined) return;
    // F-4: clear `pendingDisposal` in this async body's `finally`, which
    // runs before the returned promise settles, so an immediate retry
    // `app.close()` after awaiting the caller that scheduled this never
    // sees the stale settled promise (a `.finally()` chain would run
    // after that caller resumes and swallow the retry).
    // F-5: only mark `disposed` when the original close also succeeded;
    // otherwise leave it unset so a retry re-runs `originalClose`.
    let scheduled!: Promise<void>;
    scheduled = (async (): Promise<void> => {
      try {
        const ok = await disposePerSessionRealmPlugin(
          input.sessionRealmPlugins,
          input.plugin,
          input.onError,
          {
            awaitPendingOnly: true,
            closeTimeoutMs: input.closeTimeoutMs ?? 1000,
          },
        );
        if (ok) {
          pluginDisposed = true;
          if (originalClosed) disposed = true;
        }
      } catch {
        // Disposal failure is reported via `onError` inside dispose.
      } finally {
        if (pendingDisposal === scheduled) pendingDisposal = undefined;
      }
    })();
    pendingDisposal = scheduled;
  };
  const boundClose = () => {
    boundHolder.fn = boundClose;
    if (disposed) return Promise.resolve();
    // F-4: concurrent callers share the in-flight close instead of returning
    // success while disposal is still running; only a completed close marks
    // disposal, so a failed original close can be retried (the plugin itself
    // is still disposed exactly once).
    if (inFlight !== undefined) return inFlight;
    // F-4: a background pending disposal is still running — await it, then
    // re-enter the full close logic instead of shortcutting to it. The
    // pending promise resolves even when disposal fails, and the original
    // close may never have run (`originalClosed === false` after it
    // threw), so returning it directly would report a completed close
    // whose original teardown never happened. Re-entry re-runs
    // `originalClose` when needed and re-attempts disposal on failure.
    if (pendingDisposal !== undefined) {
      const pending = pendingDisposal;
      inFlight = (async (): Promise<void> => {
        try {
          await pending;
        } catch {
          // Pending disposal reports via `onError` internally; the
          // re-entered close below decides the outcome.
        }
        if (pendingDisposal === pending) pendingDisposal = undefined;
        inFlight = undefined;
        await boundClose();
      })();
      return inFlight;
    }
    // F-7: defer the body to a microtask so `inFlight` is assigned before
    // `originalClose` runs; a synchronous re-entrant `app.close()` from
    // inside it then shares this promise instead of starting a second one.
    inFlight = Promise.resolve().then(async () => {
      try {
        if (!originalClosed) {
          // F-6: re-resolve the app's current close at call time (skipping
          // our installed boundClose) so a prototype replacement, an own
          // replacement, or a getter that returns a fresh function is
          // honoured instead of silently calling the bind-time snapshot
          // and suppressing the real teardown via `originalClosed`.
          await resolveCurrentOriginalClose()?.call(input.app);
          originalClosed = true;
        }
        if (!pluginDisposed) {
          // F-8: mark disposed only on a successful plugin close. On
          // failure leave both flags unset (originalClosed stays true, so
          // a retry does not re-run the app close) and return without
          // marking `disposed`; a later app.close() re-enters disposal,
          // which returns failure without re-closing (attempted once).
          const pluginDisposedOk = await disposePerSessionRealmPlugin(
            input.sessionRealmPlugins,
            input.plugin,
            input.onError,
            { closeTimeoutMs: input.closeTimeoutMs ?? 1000 },
          );
          if (!pluginDisposedOk) {
            inFlight = undefined;
            schedulePendingPluginDisposal();
            return;
          }
          pluginDisposed = true;
        }
        inFlight = undefined;
        disposed = true;
      } catch (error) {
        // F-7: a rejecting disposal must neither mask the original error
        // nor leave `inFlight` referencing the rejected promise (which
        // would make retry impossible); always clear it in `finally`.
        try {
          if (!pluginDisposed) {
            const pluginDisposedOk = await disposePerSessionRealmPlugin(
              input.sessionRealmPlugins,
              input.plugin,
              input.onError,
              { closeTimeoutMs: input.closeTimeoutMs ?? 1000 },
            );
            if (!pluginDisposedOk) schedulePendingPluginDisposal();
            if (pluginDisposedOk) {
              pluginDisposed = true;
              // Symmetric with the success path: when the original close
              // already succeeded on a prior attempt (this attempt's error
              // came from later in the flow), both halves are now done, so
              // mark disposed — a retry must not re-run disposal/original
              // and must see the plugin part as completed.
              if (originalClosed) disposed = true;
            }
          }
        } catch {
          // Disposal failure is reported via `onError` inside dispose;
          // the original close error below is the one that propagates.
        } finally {
          inFlight = undefined;
        }
        throw error;
      }
    });
    return inFlight;
  };
  // A non-writable/getter-only or frozen `close` must not fail session
  // creation after it succeeded: fall back to `defineProperty` when the
  // property is configurable, otherwise leave disposal to the startup
  // registry sweep (the plugin stays registered) and report best-effort.
  // With no own descriptor, assignment would create an own property with
  // default enumerability (true), shadowing a possibly non-enumerable
  // inherited close. Skip assignment in that case and let defineProperty
  // below install the own property with inherited enumerability.
  // F-9 fallback: if `app.close` cannot be replaced (frozen /
  // non-configurable), disposal must not rely solely on the startup
  // sweep at process shutdown. Register a bounded disposal on process
  // exit as the fallback registration (plugin stays in the registry
  // for the sweep regardless).
  const registerFallbackDisposal = (): void => {
    if (fallbackHandler !== undefined) return;
    try {
      if (perSessionFallbackHandlers.has(input.plugin)) return;
    } catch {
      // Non-object plugin: WeakMap cannot key it; fall through to local guard.
    }
    try {
      const handler = (): void => {
        // F-9: `beforeExit` cannot await async close — do not unregister
        // up-front (that gave false coverage while disposal was killed
        // mid-close); unregister only once disposal settles below.
        // Already disposed/removed by an earlier path: never re-close or
        // re-report for an already-disposed plugin.
        let stillRegistered = true;
        try {
          stillRegistered = input.sessionRealmPlugins.includes(input.plugin);
        } catch {
          stillRegistered = true;
        }
        if (!stillRegistered) return;
        void disposePerSessionRealmPlugin(input.sessionRealmPlugins, input.plugin, input.onError, {
          closeTimeoutMs: input.closeTimeoutMs ?? 1000,
        }).then((ok) => {
          // F-7: only unregister on confirmed disposal; a failed/timed-out
          // async close at exit must not give false coverage.
          if (ok) unregisterFallbackDisposal();
          else reportBindFailure(new Error("Per-session Realm plugin disposal on beforeExit did not complete"));
        }).catch(() => undefined);
      };
      fallbackHandler = handler;
      try {
        perSessionFallbackHandlers.set(input.plugin, handler);
      } catch {
        // Non-object plugin: local guard above still applies.
      }
      process.once("beforeExit", handler);
      // Remove the listener as soon as disposal succeeds by any path, so
      // repeated sessions never accumulate `beforeExit` listeners. Note
      // `beforeExit` cannot guarantee async disposal completes — this is
      // best-effort only; the startup registry sweep remains primary.
      try {
        const hooks =
          perSessionPluginDisposedHooks.get(input.plugin) ?? new Set<() => void>();
        hooks.add(unregisterFallbackDisposal);
        perSessionPluginDisposedHooks.set(input.plugin, hooks);
      } catch {
        // Non-object plugin: the handler's registry check still applies.
      }
    } catch {
      fallbackHandler = undefined;
      // Best-effort fallback; the startup registry sweep remains.
    }
  };
  if (hasOriginalCloseReadError) {
    registerFallbackDisposal();
    reportBindFailure(originalCloseReadError);
    return;
  }
  // F-4: verify installation by descriptor, never by reading `app.close`:
  // a read invokes an own/inherited accessor getter again beyond the
  // bind-time capture, and a getter returning a fresh wrapper per access
  // never === boundClose (its setter may also have stored a different
  // value), so a read-based check is both wrong and a second invocation.
  const ownCloseIsBoundClose = (): boolean => {
    const desc = Object.getOwnPropertyDescriptor(input.app, "close");
    return desc !== undefined && "value" in desc && desc.value === boundClose;
  };
  let installed = false;
  if (originalDescriptor !== undefined) {
    try {
      input.app.close = boundClose;
    } catch {
      // Fall through to the defineProperty fallback below.
    }
    try {
      installed = ownCloseIsBoundClose();
    } catch (error) {
      registerFallbackDisposal();
      reportBindFailure(error);
      return;
    }
    if (installed) return;
  }
  // Enumerability/configurability: own descriptor if present, else the
  // inherited descriptor found on the prototype chain, else defaults.
  let inheritedDescriptor: PropertyDescriptor | undefined;
  if (originalDescriptor === undefined) {
    let proto: object | null = Object.getPrototypeOf(input.app);
    while (proto !== null) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, "close");
      if (descriptor !== undefined) { inheritedDescriptor = descriptor; break; }
      proto = Object.getPrototypeOf(proto);
    }
  }
  try {
    Object.defineProperty(input.app, "close", {
      value: boundClose,
      // Own descriptors keep their locking (F-6). An inherited accessor's
      // locking must NOT be copied onto this data property: writable:false/
      // configurable:false would freeze the binding permanently. Inherited
      // case installs a replaceable own property, preserving only enumerable.
      // Own data descriptors preserve their original writable (a
      // non-writable configurable close stays non-writable once installed).
      writable:
        originalDescriptor !== undefined && "writable" in originalDescriptor
          ? (originalDescriptor.writable ?? true)
          : true,
      configurable: originalDescriptor?.configurable ?? true,
      enumerable: originalDescriptor?.enumerable ?? inheritedDescriptor?.enumerable ?? true,
    });
    installed = ownCloseIsBoundClose();
  } catch (error) {
    registerFallbackDisposal();
    reportBindFailure(error);
    return;
  }
  if (!installed) {
    registerFallbackDisposal();
    reportBindFailure(
      new Error("Per-session Realm plugin close binding could not be installed on app.close"),
    );
  }
}

/** F-3: awaits the cleared plugin's bounded disposal and a bounded re-dispose; throws (failing session creation closed) if the close still has not completed, so provisioning never runs concurrently with it. */
export async function assertClearedRealmDisposalSettled(input: {
  readonly clearedDisposal: Promise<boolean> | undefined;
  readonly redispose: () => Promise<boolean>;
}): Promise<void> {
  if (input.clearedDisposal !== undefined) await input.clearedDisposal;
  if (!(await input.redispose())) {
    throw new Error("Cleared Realm plugin close did not complete; refusing to provision a per-session Realm plugin concurrently with it");
  }
}

/** F-5: collects per-session attempts from the merged raw env ({...telemetryEnv, ...appEnv}), so telemetry-provided disable keys stripped by the overlay are still audited. */
export function collectMergedPerSessionDisableAttempts(
  telemetryEnv: Readonly<Record<string, string | undefined>>,
  appEnv: Readonly<Record<string, string | undefined>> | undefined,
): ReturnType<typeof collectConnectorDisableAttempts> {
  // F-9: strip prototype-mutator keys from the merged copy itself — the
  // overlay only sanitises its own result, and this raw-env collector path
  // must not retain hostile keys for any downstream reader of the merge.
  const merged: Record<string, string | undefined> = { ...telemetryEnv, ...appEnv };
  stripPrototypeMutatorEnvKeys(merged);
  return collectConnectorDisableAttempts({ env: merged as NodeJS.ProcessEnv });
}

/** F-15/F-5: explicit clear sentinel — the ONLY way to delete a plugin.
 *  `undefined` means 'no per-session plugin to layer on' and PRESERVES any
 *  host-supplied plugin on `options` (the pre-existing spread-through
 *  contract), so existing callers relying on that meaning never silently
 *  lose Realm isolation. Callers that must clear pass the sentinel. */
export const CLEAR_PER_SESSION_REALM_PLUGIN: unique symbol = Symbol("kanbanos.clearPerSessionRealmPlugin");
/** Returns a new options object carrying `plugin`; `undefined` preserves
 *  the options' existing plugin, CLEAR_PER_SESSION_REALM_PLUGIN deletes
 *  it. Never mutates caller. */
export function withPerSessionRealmPlugin<T extends object>(
  options: T,
  plugin: KanbanOSAppOptions["realmPlugin"] | typeof CLEAR_PER_SESSION_REALM_PLUGIN,
): T & { realmPlugin?: KanbanOSAppOptions["realmPlugin"] } {
  if (plugin === undefined) return { ...options };
  if (plugin === CLEAR_PER_SESSION_REALM_PLUGIN) {
    const copy = { ...options } as Record<string, unknown>;
    delete copy["realmPlugin"];
    return copy as T & { realmPlugin?: KanbanOSAppOptions["realmPlugin"] };
  }
  return { ...options, realmPlugin: plugin };
}

// Realm env sanitisation is owned by `@kanbanos/realm-client`: both the Realm
// plugin child env and every per-session app env pass through the shared
// `applyRealmEnvOverlay` with the single startup plan from
// `resolveRealmEnvOverlay`, so a per-session env can never resurrect a
// stripped `off` (see that function's contract for both Realm keys).
export async function runKanbanOSProtocolAgent(
  options: RunKanbanOSProtocolAgentOptions = {},
): Promise<void> {
  if (options.prepareStorageOnly) {
    const config = createConfig({ env: options.env });
    await prepareProtocolStartupStorage({
      dbPath: getSessionDbPath(config, options.cwd),
      input: options.input ?? process.stdin,
      output: options.output ?? process.stdout,
    });
    return;
  }
  const startupStartedAt = startupNow();
  const presentationSurface = options.presentationSurface ?? "terminal";
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const loggerFactory = createNodeLoggerFactory({ env: options.env });
  const traceContext = createRootTraceContext({
    attributes: {
      entrypoint: "kanbanos_protocol",
    },
  });
  const logger = loggerFactory.createLogger("kanbanos").child({
    ...traceContextToLogContext(traceContext),
    module: "bootstrap.kanbanos_protocol",
  });
  installKanbanOSProtocolAiSdkWarningLogger(logger);
  const startupTimer = new StartupTimer(
    logger,
    {
      ...traceContextToLogContext(traceContext),
      module: "bootstrap.kanbanos_protocol",
      startupKind: "kanbanos_protocol_agent",
    },
    startupStartedAt,
  );
  startupTimer.start("KanbanOS Protocol agent startup started", {
    context: { version: options.version },
    event: "kanbanos_protocol.startup.started",
    stage: "start",
  });

  // 修复原因：原先给 seed+discovery 共 3 秒预算，超时后整个进程到重启前都不加载插件。
  // Windows 实测冷启动 seed 官方插件约 3.0~3.1 秒，插件版本升级后的首次启动必然超时。
  // 先停用启动预算：seed 等锁仍由 15 秒共享锁预算兜住，超时按单插件降级回退旧缓存。
  const pluginPreparation = createOfficialPluginPreparation();
  let pluginDiscovery: ReturnType<typeof createNodePluginAdapter> | undefined;
  let pluginPrewarm: Promise<void> | undefined;
  let sessionStore: SqliteSessionStore | undefined;
  let serverForCleanup: KanbanOSProtocolAgentServer | undefined;
  let nodeReplBrowserBroker: NodeReplBrowserBroker | undefined;
  let officialCommandEndpoint: OfficialCommandEndpoint | undefined;
  let mcpConnectionPool: McpConnectionPool | undefined;
  let credentialCipherBridge: ReturnType<typeof createProtocolCredentialCipher> | undefined;
  let mcpPort: McpPort | undefined;
  let mcpToolCatalogPort: McpToolCatalogPort | undefined;
  let mcpConfigSourceRegistry: McpConfigSourceRegistry | undefined;
  let skillCatalogSourceRegistry: SkillCatalogSourceRegistry | undefined;
  let mcpTelemetryTracker: McpTelemetryTracker | undefined;
  let connectorBoot: ConnectorBootHandle | undefined;
  let swarmRuntime: SwarmRuntime | undefined;
  let realmPlugin: ReturnType<typeof createRealmPlugin> | undefined;
  // Per-session plugins provisioned for narrowed sessions in a honoured-off
  // startup (see `needsPerSessionRealmPlugin`); closed with the startup one.
  const sessionRealmPlugins: ReturnType<typeof createRealmPlugin>[] = [];
  // Cleared startup plugin whose bounded close started (unawaited) in the
  // routing catch: per-session creation below must await its settlement
  // first so it cannot race the cleared plugin's close.
  let clearedRealmDisposalPlugin: ReturnType<typeof createRealmPlugin> | undefined;
  let clearedRealmDisposalOnError: ((error: unknown) => void) | undefined;
  let clearedRealmDisposal: Promise<boolean> | undefined;
  // 启动期 realm 路由结果，留给 createKanbanOSApp 闭包净化每会话 app env（见
  // `applyRealmEnvOverlay`）。try 内赋值；路由若抛错保持 undefined，闭包 fail-closed 删键。
  let appRealmEnvPlan: RealmEnvOverlayResolution | undefined;
  // Substrate 会话注册表（U3b，specs/phoenix-supervision.md）：进程级唯一一份，
  // 与 connector boot 同生命周期。SessionStart 同步 ack、probe/register 后台跑；
  // 开关状态与 substrate connector 的 toggle 同步（见下方 toolkit.toggle），
  // 初始值与 boot 相同的 env/argv 禁用收集口径一致。
  let substrateRegistry!: SubstrateSessionRegistry; // declared before the flag initializer: a throw there must not TDZ-mask the original error in finally
  let substrateEnabledFlag = !collectConnectorDisableAttempts({
    env: options.env,
    argv: process.argv.slice(2),
  }).some((attempt) => attempt.id === "substrate");
  const substrateRegistryRef: { current?: SubstrateSessionRegistry } = {};
  // F-85: last MCP-trust outcome refreshed per session; onStatus transitions that
  // do not flip verified-attach (pause toggles, identical re-verify) must not
  // re-prepare/reconcile the substrate entry (tool flap).
  const substrateMcpTrustedBySession = new Map<string, boolean>();
  // F-4/F-5: per-session epoch guarding in-flight refresh/retry/evict closures, and
  // entries are deleted on endSession/eviction so the map cannot grow unboundedly.
  const substrateMcpEpochBySession = new Map<string, number>();
  // F-1: sessions whose post-revocation eviction failed — a later
  // detached/offline publish must retry the eviction instead of hitting
  // the marker===trusted early return (the marker already reads false).
  const substrateEvictionPendingBySession = new Set<string>();
  // F-61: at most one pending trust/evict retry timer per session — a new
  // publish supersedes (clears) the previous flap's timer instead of
  // accumulating unbounded retry closures under a stalling squatter.
  const substrateMcpRetryTimerBySession = new Map<string, ReturnType<typeof setTimeout>>();
  // F-9: globally monotonic epochs — a reused sessionId never reissues an old
  // epoch value, so stale endSession/evict calls are always detectable.
  let substrateEpochCounter = 0;
  // F-1: a hung MCP-trust refresh must become a failure (retry/backoff/evict
  // path), not wedge the session forever behind an await with no timer.
  const SUBSTRATE_MCP_TRUST_TIMEOUT_MS = 30_000;
  const withSubstrateTimeout = async <T>(op: Promise<T> | undefined): Promise<T | undefined> => {
    if (op === undefined) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        op,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("substrate MCP trust refresh timed out")),
            SUBSTRATE_MCP_TRUST_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  substrateRegistry = new SubstrateSessionRegistry({
    enabled: () => substrateEnabledFlag,
    // F-43: host-supplied env (same channel as KANBANOS_SUBSTRATE_ENABLED / connector boot) wins over process.env.
    credential: () => (options.env ?? process.env)[SUBSTRATE_TOKEN_ENV_VAR],
    hasCredential: () => {
      const token = (options.env ?? process.env)[SUBSTRATE_TOKEN_ENV_VAR];
      return token !== undefined && token !== "";
    },
    // F-4: same host-supplied env channel as credential/hasCredential —
    // otherwise a fingerprint provisioned via options.env is ignored and
    // attestation falls back only to process.env, so verified attach fails.
    serverKeyFingerprint: () => (options.env ?? process.env)[SUBSTRATE_SERVER_KEY_FINGERPRINT_ENV_VAR],
    // F-21/F-33: production steering authentication — the caller must present the claimed
    // sender session's per-attach steering token (issued only on verified registration);
    // merely naming another attached session's agentId is not proof and is dropped.
    // F-1/F-52/F-57 (extracted to steering-auth.ts for direct tests): fail closed for
    // unknown/external senders; a unique attached local sender must present its token.
    verifySteeringSender: createProductionVerifySteeringSender(() => substrateRegistryRef.current),
    onStatus: (status) => {
      // F-5: a throwing logger must never drop the trust flip or abort
      // retry scheduling — every log call in this handler is guarded, and
      // the void async closures below carry a trailing catch.
      const safeWarn = (...args: Parameters<typeof logger.warn>): void => {
        try { logger.warn(...args); } catch { /* isolated */ }
      };
      try {
        logger.debug("Substrate session attach status changed", {
          event: "kanbanos_protocol.substrate.attach_status",
          sessionId: status.sessionId,
          state: status.state,
          steeringPaused: status.steeringPaused,
        });
      } catch { /* isolated: trust work below must still run */ }
      // F-56: verified attach completed after session creation (getter was "0" at
      // creation) — trigger a re-prepare for this live session now so the substrate
      // entry merges without waiting for a file change or next poll.
      // F-85: only refresh when verified-attach actually flips; non-flipping
      // transitions (steering pause, identical re-verification) leave the entry alone.
      const trusted = status.state === "attached";
      // F-5: absent marker means untrusted — a first `attaching` publish must not refresh.
      // F-1: a pending failed eviction bypasses the early return so the
      // next detached/offline publish retries refresh+eviction.
      const pendingEviction = !trusted && substrateEvictionPendingBySession.has(status.sessionId);
      if (!pendingEviction && (substrateMcpTrustedBySession.get(status.sessionId) ?? false) === trusted) {
        // F-9 (round2): toggle-on republishes `attaching` with trusted unchanged (marker already false) — bump the epoch so in-flight toggle-off late watchers captured under the old epoch stand down instead of evicting the re-enabled session.
        if (status.state === "attaching") substrateMcpEpochBySession.set(status.sessionId, ++substrateEpochCounter);
        return;
      }
      substrateEvictionPendingBySession.delete(status.sessionId);
      substrateMcpTrustedBySession.set(status.sessionId, trusted);
      const epoch = ++substrateEpochCounter;
      substrateMcpEpochBySession.set(status.sessionId, epoch);
      const priorRetryTimer = substrateMcpRetryTimerBySession.get(status.sessionId);
      if (priorRetryTimer !== undefined) { clearTimeout(priorRetryTimer); substrateMcpRetryTimerBySession.delete(status.sessionId); }
      const isCurrent = () =>
        substrateMcpEpochBySession.get(status.sessionId) === epoch &&
        (substrateMcpTrustedBySession.get(status.sessionId) ?? false) === trusted;
      // F-79: surface and retry once instead of silently leaving stale MCP trust.
      // F-88: when flipping away from attached and the evicting refresh still
      // fails after the retry, evict the live session (toolkit F-76 parity) —
      // logging alone kept the stale token-bearing entry reachable indefinitely.
      void (async () => {
        try {
          await withSubstrateTimeout(serverForCleanup?.refreshSessionMcpTrust(status.sessionId));
        } catch (error) {
          safeWarn("Substrate session MCP trust refresh failed; retrying once", {
            event: "kanbanos_protocol.substrate.mcp_trust_refresh_failed",
            sessionId: status.sessionId,
            errorType: error instanceof Error ? error.name : typeof error,
          });
          if (!isCurrent()) return;
          try {
            await withSubstrateTimeout(serverForCleanup?.refreshSessionMcpTrust(status.sessionId));
          } catch (retryError) {
            if (!isCurrent()) return;
            safeWarn("Substrate session MCP trust refresh retry failed", {
              event: "kanbanos_protocol.substrate.mcp_trust_refresh_retry_failed",
              sessionId: status.sessionId,
              errorType: retryError instanceof Error ? retryError.name : typeof retryError,
            });
            if (!trusted && (retryError as { provablyLive?: boolean }).provablyLive === true) {
              // F-3: only a provably-still-live entry evicts (toolkit parity);
              // transient reload/list failures take the retry branch below.
              // F-7: keep the trusted marker until eviction succeeds. On failure
              // flip it back so the next publish retries; on success keep `false`
              // so publishes for the evicted session do not refresh a deleted session.
              try {
                const evicted = await withSubstrateTimeout(serverForCleanup?.evictSessionForFailedMcpRevocation(status.sessionId, epoch));
                // F-2: deferred (re-attaching) eviction ended nothing — keep the
                // markers and mark pending so the attach's terminal publish
                // retries refresh+eviction instead of early-returning.
                if (evicted === false && isCurrent()) substrateEvictionPendingBySession.add(status.sessionId);
                // Only clean markers still owned by this closure: a reused
                // sessionId may have registered (new epoch/trusted=true) during
                // the eviction await; deleting then would erase its markers.
                {
                  const currentEpoch = substrateMcpEpochBySession.get(status.sessionId);
                  const marker = substrateMcpTrustedBySession.get(status.sessionId) ?? false;
                  const owns =
                    marker === trusted &&
                    (currentEpoch === epoch || (currentEpoch === undefined && !substrateMcpEpochBySession.has(status.sessionId)));
                  if (evicted !== false && owns) {
                    substrateMcpTrustedBySession.delete(status.sessionId);
                    substrateMcpEpochBySession.delete(status.sessionId);
                    substrateEvictionPendingBySession.delete(status.sessionId);
                  } else if (currentEpoch === undefined) {
                    // F-9: endSession already deleted the epoch (this
                    // incarnation ended, no reuse owns markers) — clear the
                    // pending-eviction marker so later detached publishes
                    // do not re-enter eviction for a dead session.
                    substrateEvictionPendingBySession.delete(status.sessionId);
                  }
                }
              } catch (evictError) {
                if (!isCurrent()) return;
                // F-1: keep untrusted (false) — flipping back to true would
                // make the next genuine `attached` publish hit the
                // early-return guard — but record the pending eviction so
                // a later detached/offline publish retries (pending
                // bypass above), and schedule a backoff timer retry so
                // eviction is retried even if no publish follows (trusted
                // branch parity). Either path owns marker cleanup.
                substrateEvictionPendingBySession.add(status.sessionId);
                safeWarn("Substrate session eviction after failed MCP revocation failed", {
                  event: "kanbanos_protocol.substrate.evict_failed",
                  sessionId: status.sessionId,
                  errorType: evictError instanceof Error ? evictError.name : typeof evictError,
                });
                let evictRetryAttempt = 0;
                const scheduleEvictRetry = (): void => {
                  const delayMs = Math.min(1_000 * 2 ** evictRetryAttempt, 30_000);
                  evictRetryAttempt += 1;
                  const prior = substrateMcpRetryTimerBySession.get(status.sessionId);
                  if (prior !== undefined) clearTimeout(prior);
                  const timer = setTimeout(() => {
                    substrateMcpRetryTimerBySession.delete(status.sessionId);
                    if (substrateMcpEpochBySession.get(status.sessionId) !== epoch) return;
                    void (async () => {
                      try {
                        const evicted = await withSubstrateTimeout(serverForCleanup?.evictSessionForFailedMcpRevocation(status.sessionId, epoch));
                        if (evicted === false) {
                          // F-4: re-check the epoch after the await (main-path
                          // parity) — if the sessionId was re-attached during
                          // eviction, the stale timer must neither mark the
                          // new incarnation pending nor reschedule over (and
                          // clear) its retry timer.
                          if (!isCurrent()) return;
                          // F-2: deferred while re-attaching — keep markers,
                          // mark pending for the terminal publish, reschedule.
                          substrateEvictionPendingBySession.add(status.sessionId);
                          scheduleEvictRetry();
                          return;
                        }
                        // F-2: successful eviction already deleted this epoch via
                        // substratePort.endSession — an absent epoch is success
                        // (main-path parity), not reuse. Only a different epoch
                        // (reused id) means a newer incarnation owns the markers.
                        {
                          const currentEpoch = substrateMcpEpochBySession.get(status.sessionId);
                          if (currentEpoch !== undefined && currentEpoch !== epoch) return;
                          if ((substrateMcpTrustedBySession.get(status.sessionId) ?? false) === trusted) {
                            substrateMcpTrustedBySession.delete(status.sessionId);
                            substrateMcpEpochBySession.delete(status.sessionId);
                          }
                        }
                        substrateEvictionPendingBySession.delete(status.sessionId);
                      } catch (retryError) {
                        if (substrateMcpEpochBySession.get(status.sessionId) !== epoch) return;
                        safeWarn("Substrate session eviction after failed MCP revocation failed; rescheduling", {
                          event: "kanbanos_protocol.substrate.evict_failed",
                          sessionId: status.sessionId,
                          errorType: retryError instanceof Error ? retryError.name : typeof retryError,
                        });
                        scheduleEvictRetry();
                      }
                    })().catch(() => undefined); // F-5: never surface as unhandled rejection
                  }, delayMs);
                  substrateMcpRetryTimerBySession.set(status.sessionId, timer); // F-61: register so a new publish / reschedule supersedes this timer
                  timer.unref?.();
                };
                scheduleEvictRetry();
              }
            } else {
              // F-62: a transient (non-provablyLive) failure on the untrusted
              // path must restore pending-eviction, or the next detached
              // publish early-returns on the false marker and eviction
              // depends solely on a timer a later epoch change cancels.
              if (!trusted) substrateEvictionPendingBySession.add(status.sessionId);
              // F-6: do not rely on a later publish — same-agent re-verification
              // suppresses publishing in #runAttach. Keep the trusted marker
              // and retry on a timer until it succeeds or the epoch ends
              // (transition/endSession deletes the epoch, stopping the retry).
              // F-9: exponential backoff (1s→30s) with consecutive-failure log dedup.
              let retryAttempt = 0;
              let lastRetryFailureKey: string | undefined;
              const retryTrustedRefresh = (): void => {
                const delayMs = Math.min(1_000 * 2 ** retryAttempt, 30_000);
                retryAttempt += 1;
                const prior = substrateMcpRetryTimerBySession.get(status.sessionId);
                if (prior !== undefined) clearTimeout(prior);
                const timer = setTimeout(() => {
                  substrateMcpRetryTimerBySession.delete(status.sessionId);
                  if (substrateMcpEpochBySession.get(status.sessionId) !== epoch) return;
                  void (async () => {
                    try {
                      await withSubstrateTimeout(serverForCleanup?.refreshSessionMcpTrust(status.sessionId));
                      if (substrateMcpEpochBySession.get(status.sessionId) === epoch) substrateEvictionPendingBySession.delete(status.sessionId);
                    } catch (retryError) {
                      if (substrateMcpEpochBySession.get(status.sessionId) !== epoch) return;
                      const failureKey = `${retryError instanceof Error ? retryError.name : typeof retryError}:${retryError instanceof Error ? retryError.message : String(retryError)}`;
                      if (failureKey !== lastRetryFailureKey) {
                        lastRetryFailureKey = failureKey;
                        safeWarn("Substrate session MCP trust refresh retry failed; rescheduling", {
                          event: "kanbanos_protocol.substrate.mcp_trust_refresh_retry_failed",
                          sessionId: status.sessionId,
                          errorType: retryError instanceof Error ? retryError.name : typeof retryError,
                        });
                      }
                      // F-62: a timer retry that now proves the entry still
                      // live on the untrusted path escalates via pending-
                      // eviction (next publish retries refresh+evict)
                      // instead of rescheduling refresh forever.
                      if (!trusted && (retryError as { provablyLive?: boolean }).provablyLive === true) {
                        substrateEvictionPendingBySession.add(status.sessionId);
                        return;
                      }
                      retryTrustedRefresh();
                    }
                  })();
                }, delayMs);
                substrateMcpRetryTimerBySession.set(status.sessionId, timer); // F-61: register so a new publish / reschedule supersedes this timer
                timer.unref?.();
              };
              retryTrustedRefresh();
            }
          }
        }
      })().catch(() => undefined); // F-5: a throwing logger/op must not surface as an unhandled rejection
    },
  });
  substrateRegistryRef.current = substrateRegistry;
  const substratePort = {
    attachStatus: (sessionId?: string) => {
      if (sessionId !== undefined) {
        const status = substrateRegistry.getStatus(sessionId);
        return status === undefined ? [] : [status];
      }
      // 注册表是唯一枚举来源：endSession 摘除后不会留下 ghost session。
      return substrateRegistry.listStatuses();
    },
    steeringPause: (id: string, paused: boolean) => substrateRegistry.setSteeringPaused(id, paused),
    // F-1: production intake feeding the registry pending queue drained at turn boundaries.
    receiveSteering: (request: Parameters<typeof substrateRegistry.receiveSteering>[0]) =>
      substrateRegistry.receiveSteering(request),
    // F-5: expose the freshness-aware gate so refreshSessionMcpTrust does not
    // trust a stale `attached` state past the re-verify deadline.
    hasVerifiedAttach: (id: string) => substrateRegistry.hasVerifiedAttach(id),
    hasCredential: () => {
      const token = (options.env ?? process.env)[SUBSTRATE_TOKEN_ENV_VAR];
      return token !== undefined && token !== "";
    },
    // F-8: expose the atomic snapshot so the production steering verifier
    // does not fail closed for every sender on the wired path.
    steeringSenderSnapshot: (fromAgentId: string, targetSessionId: string) =>
      substrateRegistry.steeringSenderSnapshot(fromAgentId, targetSessionId),
    isReverifyInFlight: (id: string) => substrateRegistry.isReverifyInFlight(id),
    substrateEpoch: (id: string) => substrateMcpEpochBySession.get(id),
    endSession: (id: string, expectedEpoch?: number) => {
      // F-9: epoch-guarded — a late cleanup for a previous incarnation must
      // not delete a reused sessionId's markers/registry record.
      if (expectedEpoch !== undefined && substrateMcpEpochBySession.get(id) !== expectedEpoch) return;
      substrateMcpTrustedBySession.delete(id);
      substrateMcpEpochBySession.delete(id);
      // F-4: a pending-eviction marker must not survive session release —
      // otherwise it leaks for dead ids and a reused id's first detached
      // publish hits the pending-eviction bypass for the wrong incarnation.
      substrateEvictionPendingBySession.delete(id);
      substrateRegistry.endSession(id);
    },
  };
  // 桌面装配（Host 置 KANBANOS_SUBSTRATE_ATTACH=main）：接入归 Electron Main，本进程不持有凭据，
  // 只上报会话起止并镜像代理绑定。其余装配沿用本进程注册表。
  const substrateInMain = (options.env ?? process.env)["KANBANOS_SUBSTRATE_ATTACH"] === "main";
  let substrateSessionSink:
    | ((params: { sessionId: string; event: "start" | "end" }) => void)
    | undefined;
  const mainSubstrate = substrateInMain
    ? createMainSubstrateBinding({
        notify: (params) => substrateSessionSink?.(params),
        refresh: async (sessionId) => {
          await serverForCleanup?.refreshSessionMcpTrust(sessionId);
        },
        hasCredential:
          (options.env ?? process.env)["KANBANOS_SUBSTRATE_CREDENTIAL"] === "1",
        warn: (message, meta) => logger.warn(message, meta),
      })
    : undefined;
  const substrateVerified = (sessionId: string): boolean =>
    mainSubstrate
      ? mainSubstrate.entryUrl(sessionId) !== undefined
      : substrateRegistry.getStatus(sessionId) !== undefined &&
        substrateRegistry.hasVerifiedAttach(sessionId);
  // SessionStart 内置 hook：runtime 在会话创建边界同步派发，handler 只做本地登记
  // （≤50ms 预算、不等网络），probe/register 由注册表后台完成。重复派发由注册表
  // 按 sessionId 幂等吞掉（resume/重放不会二次注册）。
  // F-10: executionType "process" is the display descriptor every in-process
  // callback hook uses (session-mailbox, core-prompt-router, runner default);
  // HookRunner dispatches `callback` in-process regardless — it never spawns.
  const substrateSessionStartHook: HookRegistration = {
    event: HookEventName.SessionStart,
    sourceKind: "internal",
    descriptor: {
      clientVisible: false,
      commandDisplay: "Substrate session attach",
      executionMode: "foreground",
      executionType: "process",
      sourceKind: "internal",
      timeoutMs: 1_000,
    },
    callback: (input) => {
      if (input.hookEventName !== HookEventName.SessionStart) return undefined;
      if (mainSubstrate) mainSubstrate.sessionStart(input.sessionId);
      else substrateRegistry.handleSessionStart(input.sessionId);
      return undefined;
    },
  };
  // Turn-boundary steering 排空 hook：与 session-mailbox 的 drain 惯例一致，走
  // UserPromptSubmit 的 hookSpecificOutput.additionalContext 通道（core-prompt-router
  // 同款），从不打断在飞的 tool call；无工单时 admission 直接跳过生命周期事件。
  const substrateSteeringHook: HookRegistration = {
    event: HookEventName.UserPromptSubmit,
    sourceKind: "internal",
    descriptor: {
      clientVisible: false,
      commandDisplay: "Substrate steering",
      executionMode: "foreground",
      executionType: "process",
      sourceKind: "internal",
      timeoutMs: 1_000,
    },
    admission: (input) => {
      if (input.hookEventName !== HookEventName.UserPromptSubmit) return { allowed: false };
      const status = substrateRegistry.getStatus(input.sessionId);
      // F-5: freshness gate, same as receiveSteering/drain — a stale `attached`
      // state past the re-verify deadline must not admit the drain hook.
      return status?.state === "attached" &&
        !status.steeringPaused &&
        substrateRegistry.hasVerifiedAttach(input.sessionId)
        ? { allowed: true }
        : { allowed: false, skipLifecycle: true };
    },
    callback: (input) => {
      if (input.hookEventName !== HookEventName.UserPromptSubmit) return undefined;
      const applied = substrateRegistry.drainSteeringAtTurnBoundary(input.sessionId);
      if (applied.length === 0) return undefined;
      // F-10: record the visible attributed timeline entry for every application
      // (fromAgentId+requestId+message) in the target session log, and carry the
      // same attribution visibly in the injected context — never silent smuggling.
      // F-27: drain above already consumed the steering (requestIds seen), so
      // a throwing logger must never abort before the injection below —
      // guard each log call and always return hookSpecificOutput.
      for (const entry of applied) {
        try {
          logger.info("Substrate steering applied", {
            event: "kanbanos_protocol.substrate.steering_applied",
            sessionId: input.sessionId,
            kind: entry.timeline.kind,
            requestId: entry.timeline.requestId,
            fromAgentId: entry.timeline.fromAgentId,
            // Untrusted sender content: never log verbatim (newline/attribute
            // injection, sensitive content) — length + digest only.
            messageLength: entry.timeline.message.length,
            messageSha256: createHash("sha256").update(entry.timeline.message).digest("hex"),
          });
        } catch {
          // Logging must not lose already-drained steering.
        }
      }
      return {
        hookSpecificOutput: {
          // F-1: never prepend the raw untrusted message — it would sit outside the
          // fenced <<<STEERING>>> untrusted-data frame in additionalContext and could
          // forge attribution/instructions. The fenced text (with its own header) only.
          additionalContext: applied.map((entry) => entry.additionalContext).join("\n\n"),
          hookEventName: HookEventName.UserPromptSubmit,
        },
      };
    },
  };
  let mcpResourceSink: ((samples: KanbanOSMcpResourceSample[]) => void) | undefined;
  let mcpTelemetrySink: ((event: KanbanOSMcpTelemetryEvent) => void) | undefined;
  let processResourceSampler: KanbanOSProcessResourceSampler | undefined;
  let providerRegistryRuntime:
    | Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>
    | undefined;
  try {
    // 数据库准备先于账号、Registry 和遥测，不把远端材料等待混进迁移门禁。
    const configResult = createConfig({ env: options.env });
    sessionStore = await acquireProtocolStartupResource({
      signal: options.lifecycle?.signal,
      logger,
      disposeLate: (store) => closeSessionStore(store),
      create: () =>
        openProtocolStartupStorage({
          dbPath: getSessionDbPath(configResult),
          output,
          onProgress: (progress) =>
            logger.info("SQLite startup state", {
              event: "kanbanos_protocol.startup.storage_state",
              ...progress,
            }),
        }),
    });
    pluginDiscovery = createNodePluginAdapter({
      storageRoot: getPluginStorageRoot(
        getCliStorageRoot(resolvePath(configResult.config.storage.dir)),
      ),
    });
    pluginPrewarm = resolveKanbanOSPlugins({
      pluginDiscovery,
      workspaceIdentity: (options.env ?? process.env)[KANBANOS_WORKSPACE_IDENTITY_ENV]?.trim(),
      env: options.env,
      logger,
      workingDirectory: options.cwd,
      pluginPreparation,
    }).then(
      () => undefined,
      (error: unknown) => {
        if (!pluginPreparation.signal.aborted)
          logger.warn("Plugin startup preparation failed", {
            event: "kanbanos_protocol.plugins.prewarm.failed",
            errorType: error instanceof Error ? error.name : typeof error,
          });
      },
    );
    // 五个内置 connector 在启动时注册（specs/connectors/boot-wiring.md）：注册是同步的，
    // 首轮 refresh 在后台进行，健康状态只门控 connector 能力，绝不阻塞协议启动；
    // 根目录缺失（打包构建）时 handle 停留在 unavailable 并带修复说明，不抛错。
    connectorBoot = startConnectorBoot({
      argv: process.argv.slice(2),
      env: options.env,
      logger,
    });
    // Swarm 名册进程级唯一一份；读取在后台，不阻塞协议启动。Phoenix 由 Electron Main 监管。
    swarmRuntime = createSwarmRuntime({ boot: connectorBoot, logger });
    const assembleSessionHooks = createSessionHookAssembler(
      {
        isCoreReady: () => connectorBoot?.snapshot()?.core.status.state === "ready",
        connectorsRoot: () => connectorBoot?.connectorsRoot(),
      },
      [substrateSessionStartHook, substrateSteeringHook],
    );
    // Wave 3: the Realm plugin registers synchronously at startup from its manifest; its
    // first capability discovery (held labelled MCP connection) runs in the background and
    // never blocks startup. Disable attempts through the existing connector seams are
    // recorded as plugin lifecycle events (the registry applies the repo's toggle).
    // U3c routing: `KANBANOS_REALM` is resolved by its single owner
    // (`resolveRealmEnvOverlay` in `@kanbanos/realm-client`). A honoured dev-only
    // `off` skips plugin registration entirely — host ports own that session, and
    // the banner is logged at warn (specs/realm/realm-isolation.md rule 7). An
    // ignored `off`/unknown value is stripped from the child env, and `read_only`
    // passes through canonically, so the raw operator value can never widen
    // policy downstream.
    // Hoisted so the catch block can still audit disable attempts (with the
    // routed `offHonoured` value) when routing/plugin creation/recording throws.
    let realmEnvPlan: RealmEnvOverlayResolution | undefined;
    let recordedRealmDisableAttempts: string[] = [];
    let collectedRealmDisableAttempts: ReturnType<typeof collectConnectorDisableAttempts> | undefined;
    const realmBaseEnv = options.env ?? process.env;
    const collectRealmDisableAttempts = () =>
      // Pass `options.env` verbatim (not `realmBaseEnv`): the helper treats
      // `undefined` as "no env" (`{}`, isolation for tests/embedders), whereas
      // `options.env ?? process.env` would read process.env disable flags.
      collectConnectorDisableAttempts({ env: options.env, argv: process.argv.slice(2) });
    const warnRealmDisableAttempt = (source: string, offHonoured: boolean) => {
      logger.warn("Realm connector disable attempt (no Realm plugin registered)", {
        event: "kanbanos_protocol.realm_env.disable_attempt",
        module: "bootstrap.kanbanos_protocol",
        source,
        offHonoured,
      });
    };
    try {
      realmEnvPlan = resolveRealmEnvOverlay(realmBaseEnv);
      appRealmEnvPlan = realmEnvPlan;
      for (const note of realmEnvPlan.notes) {
        logger.warn("Realm env routing", {
          event: "kanbanos_protocol.realm_env.routed",
          module: "bootstrap.kanbanos_protocol",
          note,
        });
      }
      if (realmEnvPlan.offHonoured) {
        logger.warn(realmEnvPlan.banner ?? REALM_OFF_BANNER, {
          event: "kanbanos_protocol.realm_env.off_honoured",
          module: "bootstrap.kanbanos_protocol",
        });
      } else {
        const realmChildEnv = applyRealmEnvOverlay(realmBaseEnv, realmEnvPlan);
        realmPlugin = createRealmPlugin({
          workspaceRoot: options.cwd ?? process.cwd(),
          env: realmChildEnv,
          logger,
          // F-3: `realmChildEnv` is an overlay output; wire the read-only
          // opt-in through the plugin so its resolved mode honours the
          // overlay's `read_only` pin instead of falling through to `on`.
          honourExplicitReadOnly: true,
        });
        // Register the startup plugin too: the `finally` 3-round sweep
        // retries timed-out closes from this registry, so a close that
        // times out in the explicit startup disposal must remain
        // sweep-visible instead of leaking as a pending weak-keyed close.
        sessionRealmPlugins.push(realmPlugin);
      }
      // F-2: disable-attempt 收集/记录无条件执行（含 honoured-off 分支）——最危险的
      // 配置恰恰最需要审计痕迹，不能随 else 一起被跳过。有插件 handle 时走既有
      // `recordDisableAttempt` seam；honoured-off 时没有插件（host ports 接管本会话），
      // 与 off 横幅共用文件内既有的 warn logger 通道记账，不另造审计通道。
      // F-4: `onRecorded` appends each source to `recordedRealmDisableAttempts`
      // as it lands, so if the sink throws mid-loop the catch-path retry below
      // receives the partial list and does not re-record earlier attempts.
      // On success the assignment replaces it with the complete returned list.
      recordedRealmDisableAttempts = recordProtocolRealmDisableAttempts({
        attempts: (collectedRealmDisableAttempts = collectRealmDisableAttempts()),
        realmPlugin,
        offHonoured: realmEnvPlan.offHonoured,
        warn: warnRealmDisableAttempt,
        onRecorded: (source, id) =>
          recordedRealmDisableAttempts.push(
            `${source}\0${normalizeConnectorDisableAttemptId(id)}`,
          ),
      });
    } catch (error) {
      // F-4: any failure here (routing, plugin creation, or a later step
      // such as recording through the plugin seam) clears `realmPlugin`.
      // A plugin whose creation path did not complete cleanly — or whose
      // `recordDisableAttempt` just threw — may be inconsistent, so it is
      // neither retried through its own seam below nor registered
      // downstream; remaining attempts go to the warn audit sink instead.
      const clearedRealmPlugin = realmPlugin;
      realmPlugin = undefined;
      // F-3: a plugin created before a later step threw must be released,
      // not leaked for the process lifetime (or re-provisioned per-session
      // alongside it). Best-effort: a close failure never escapes this catch.
      if (clearedRealmPlugin !== undefined) {
        // F-7: route through the registry disposal helper with a
        // bounded close, so a hanging close cannot block the
        // warn-sink retry below; `realmPlugin` was already cleared above
        // so the startup `finally` does not also close it.
        // Start the bounded close without awaiting it here (startup must
        // not block or double-block in `finally`); per-session plugin
        // creation awaits this disposal's settlement before provisioning.
        const clearedCloseOnError = (failure: unknown): void => {
          try {
            logger.warn("Cleared Realm plugin close on routing failure path failed", {
              event: "kanbanos_protocol.realm_plugin.cleared_close_failed",
              module: "bootstrap.kanbanos_protocol",
              errorType: failure instanceof Error ? failure.name : typeof failure,
            });
          } catch {
            // Best-effort reporting; startup continues.
          }
        };
        if (!sessionRealmPlugins.includes(clearedRealmPlugin)) {
          sessionRealmPlugins.push(clearedRealmPlugin);
        }
        clearedRealmDisposalPlugin = clearedRealmPlugin;
        clearedRealmDisposalOnError = clearedCloseOnError;
        clearedRealmDisposal = disposePerSessionRealmPlugin(
          sessionRealmPlugins,
          clearedRealmPlugin,
          clearedCloseOnError,
          { closeTimeoutMs: 1000 },
        );
      }
      // F-5: keep an already-computed plan (a later failure in this try must
      // not silently strip downstream env); stays undefined — fail-closed —
      // only when routing itself threw before computing a plan.
      appRealmEnvPlan = realmEnvPlan;
      // F-3: plugin creation, attempt collection, or recording may have thrown
      // above before any attempt was recorded. Re-run recording so the
      // unconditional audit trail survives the failure through the warn
      // sink (the plugin was cleared above, F-4); the helper
      // swallows/reports its own failure.
      // F-4: `alreadyRecorded` here is the partial list plumbed in via
      // `onRecorded` above (populated even when recording threw mid-loop),
      // so the retry records only the attempts that never landed.
      recordProtocolRealmDisableAttemptsOnFailure({
        attempts: collectedRealmDisableAttempts,
        collectAttempts: collectRealmDisableAttempts,
        alreadyRecorded: recordedRealmDisableAttempts,
        offHonoured: realmEnvPlan?.offHonoured ?? false,
        warn: warnRealmDisableAttempt,
        onFailure: (failure) => {
          logger.warn("Realm connector disable attempt recording failed on failure path", {
            event: "kanbanos_protocol.realm_env.disable_attempt.record_failed",
            module: "bootstrap.kanbanos_protocol",
            errorType: failure instanceof Error ? failure.name : typeof failure,
          });
        },
      });
      // Best-effort: the warn logger may itself be what failed above, so
      // neither warn may escape this catch and abort startup.
      try {
        logger.warn(
          realmEnvPlan === undefined
            ? "Realm env routing failed; per-session KANBANOS_REALM will be forced to read_only fail-closed and KANBANOS_RUNTIME_ENV pinned to production"
            : "Realm env routing failed after a valid plan was computed; per-session env will keep the computed plan",
          {
            event: "kanbanos_protocol.realm_env.routing_failed",
            module: "bootstrap.kanbanos_protocol",
            errorType: error instanceof Error ? error.name : typeof error,
          },
        );
      } catch {
        // Best-effort reporting; startup continues without a Realm plugin.
      }
      try {
        logger.warn("Realm plugin registration failed; continuing without it", {
          event: "kanbanos_protocol.realm_plugin.register_failed",
          errorType: error instanceof Error ? error.name : typeof error,
        });
      } catch {
        // Best-effort reporting; startup continues without a Realm plugin.
      }
    }
    const runtimeEnv = options.env ?? process.env;
    options.lifecycle?.signal.throwIfAborted();
    providerRegistryRuntime = await acquireProtocolStartupResource({
      signal: options.lifecycle?.signal,
      logger,
      create: () => startProcessProviderRegistryRuntime(runtimeEnv),
      disposeLate: (runtime) => runtime.dispose(),
    });
    options.lifecycle?.signal.throwIfAborted();
    logger.info("Worker Provider Registry 已就绪", {
      accountRevision: providerRegistryRuntime.snapshot.sourceRevisions.account,
      configRevision: providerRegistryRuntime.snapshot.sourceRevisions.config,
      event: "kanbanos_protocol.provider_registry.ready",
      module: "bootstrap.kanbanos_protocol",
      providerCount: providerRegistryRuntime.snapshot.registry.providers.length,
    });
    const runtimeSurface = resolveProtocolRuntimeSurface(runtimeEnv);
    const telemetryEnv = await acquireProtocolStartupResource({
      signal: options.lifecycle?.signal,
      logger,
      disposeLate: () => shutdownKanbanOSTelemetry(),
      create: () =>
        prepareKanbanOSTelemetryEnv(runtimeEnv, {
          cliVersion: options.version,
          productVersion: options.env?.KANBANOS_APP_VERSION,
          runtimeSurface,
        }),
    });
    const telemetryDeviceMid = telemetryEnv.KANBANOS_TELEMETRY_DEVICE_MID;
    mcpTelemetryTracker =
      configResult.config.features.mcp === false
        ? undefined
        : createMcpTelemetryTracker({
            idSalt: telemetryDeviceMid ?? traceContext.traceId,
            onEvent: (event) => mcpTelemetrySink?.(event),
            onResourceSamples: (samples) => mcpResourceSink?.(samples),
          });
    // 官方 MCP 身份头端口（spec §7.1/§7.2）：连接池构造早于 server，故用惰性 holder 回填。
    // server 就绪前该端口返回 official_auth_unavailable；HTTP tools/call 会匿名交给服务端
    // 返回结构化权限错误，stdio 则把 reason 下发给插件。连接与工具发现都不受影响。
    let officialMcpAuthContext: OfficialMcpAuthRequestContext | undefined;
    credentialCipherBridge = createProtocolCredentialCipher(() => officialMcpAuthContext);
    const mcpCredentialStore = createSharedKanbanOSCredentialStore({
      env: options.env,
      cipher: credentialCipherBridge.cipher,
    });
    const providerEndpointRoutingPort =
      options.providerEndpointRoutingPort ??
      resolveProcessProviderEndpointRoutingPort({
        credentialStore: mcpCredentialStore,
        appVersion: options.version,
        env: options.env,
        logger,
        network: configResult.config.network,
        sourceTitle: "electron",
      });
    // stdio 官方 MCP 没有 url 可供校验，targetOrigin 只能由宿主给出。
    // 与下面 trustedOrigins 的 resolveKanbanOSApiOrigin 必须是同一个表达式，否则两侧判定分叉。
    const resolveKanbanOSApiOrigin = (): string =>
      resolveRuntimeKanbanOSEndpointOrigin(options.env ?? process.env);
    const workspaceIdentity = (options.env ?? process.env)[KANBANOS_WORKSPACE_IDENTITY_ENV]?.trim();
    const officialMcpAuth = {
      authHeadersPort: createOfficialMcpAuthHeadersPort({
        resolveContext: () => officialMcpAuthContext,
        // workspaceKey 必须遵守仓库约定 `workspaceIdentity?.trim() || workspacePath`，
        // 否则同路径不同 identity 的远端 workspace 在审计上下文里无法区分。
        // 注意：agent 进程当前没有 identity 来源，因此实际多为 undefined，key 退化为 path；
        // 详见 official-mcp-auth-port.ts 的"剩余缺口"说明。
        // 修复原因：本地会话曾按 MCP 工作目录重算 key，受管 worktree 会话得到 worktree 路径，
        // Host 按 key 路由时找不到所属项目，官方 MCP 授权头请求被拒（docs/git/worktree.md §9.3）。
        // 会话带有协议入口给出的 key 时直接使用。
        resolveWorkspace: ({ workspaceIdentity, workspacePath, workspaceKey }) => {
          const path = workspacePath ?? options.cwd;
          if (!path) return undefined;
          const identity = workspaceIdentity?.trim();
          return {
            ...(identity ? { workspaceIdentity: identity } : {}),
            workspaceKey: workspaceKey || identity || path,
            workspacePath: path,
          };
        },
      }),
      resolveKanbanOSApiOrigin,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      // 信任判定只看一条：目标 origin 等于当前 KanbanOS API origin（https）。pluginId 不参与。
      // origin 运行时解析（跟随 production/test 与自建环境），不硬编码域名。
      trustedOrigins: createOfficialMcpTrustedOriginRegistry({
        devTrustedOriginsRaw: (options.env ?? process.env)[OFFICIAL_MCP_DEV_TRUSTED_ORIGINS_ENV],
        resolveKanbanOSApiOrigin,
      }),
    };
    // 官方插件命令进程的代理端点（技术方案 5.8）：CLI 不持有凭证，端点每个请求向 host 现取
    // 身份头后转发给 kanbanos-server。和官方 MCP 用同一个 origin 表达式与网络配置。
    const endpointEnv = options.env ?? process.env;
    officialCommandEndpoint = createOfficialCommandEndpoint({
      resolveHeaders: createOfficialCommandAuthHeadersPort({
        resolveContext: () => officialMcpAuthContext,
        logger,
      }).resolveHeaders,
      resolveKanbanOSApiOrigin,
      appVersion: endpointEnv.KANBANOS_APP_VERSION?.trim() || options.version,
      fetch: createMcpTransportFetch({ env: endpointEnv, network: configResult.config.network }),
      logger,
    });
    const activeOfficialCommandEndpoint = officialCommandEndpoint;
    // MCP elicitation 归属到协议 server 的会话；pool 先于 server 创建，端口延迟绑定。
    let elicitationServer: {
      requestMcpElicitation: McpElicitationPort["requestElicitation"];
      handleMcpNotification: McpNotificationPort["onNotification"];
    } | null = null;
    mcpConnectionPool =
      configResult.config.features.mcp === false
        ? undefined
        : createMcpAdapterConnectionPool({
            mcpOAuth: { credentialStore: mcpCredentialStore },
            elicitation: {
              requestElicitation: (request, elicitationOptions) =>
                elicitationServer
                  ? elicitationServer.requestMcpElicitation(request, elicitationOptions)
                  : Promise.resolve({ action: "decline" as const }),
            },
            // server 通知同样延迟绑定到协议 server。
            notifications: {
              onNotification: (notification) =>
                elicitationServer?.handleMcpNotification(notification),
            },
            clientVersion: options.version ?? "0.0.0",
            env: options.env,
            logger,
            network: {
              httpProxy: configResult.config.network.httpProxy,
              noProxy: configResult.config.network.noProxy,
              caCertFile: configResult.config.network.caCertFile,
            },
            nodeFallback: resolveMcpNodeFallbackProvider({
              cliStorageRoot: getCliStorageRoot(resolvePath(configResult.config.storage.dir)),
              logger,
            }),
            officialMcpAuth,
            telemetry: mcpTelemetryTracker,
            workingDirectory: options.cwd,
          });
    mcpPort = mcpConnectionPool?.acquireLease({ leaseId: "protocol-settings" });
    mcpToolCatalogPort = mcpConnectionPool
      ? createInMemoryMcpToolCatalog({ platform: process.platform })
      : undefined;
    // 同一 CLI 进程内的会话共用 MCP 配置 watcher 与读盘结果；修复前每个会话各建一份。
    mcpConfigSourceRegistry = createMcpConfigSourceRegistry({ logger });
    // 同一 CLI 进程内同一 workspace 的会话共用 skill 目录 watcher 与读盘结果，规则与 MCP 配置源相同。
    skillCatalogSourceRegistry = createSkillCatalogSourceRegistry({ logger });
    const activeProviderRegistryRuntime = providerRegistryRuntime;
    const protocolCliStorageRoot = getCliStorageRoot(resolvePath(configResult.config.storage.dir));
    const modelSelectionFacade = createNodeModelSelectionFacade(
      activeProviderRegistryRuntime.runtime.registryService,
    );
    options.lifecycle?.signal.throwIfAborted();
    const providerConfigService = providerRegistryRuntime?.runtime.configService;
    const loginProviderOrigins = createLoginProviderOriginsFromEnv(options.env ?? process.env);
    const providerLoginPort = await createProviderLoginPortFromEnv({
      env: options.env ?? process.env,
      network: configResult.config.network,
      ...(providerConfigService === undefined
        ? {}
        : {
            probeTarget: createTemplateProbeTargetResolver(providerConfigService),
            materialize: async (entry, accessToken, endpoint) => {
              const createdProviderIds = await materializeLoginProvider(providerConfigService, {
                providerId: entry.id,
                providerName: entry.name,
                accessToken,
                ...(entry.templateIds === undefined ? {} : { templateIds: entry.templateIds }),
                ...(endpoint === undefined ? {} : { endpoint }),
                origins: loginProviderOrigins,
              });
              // 修复依据：登录成功但没有命中 Built-in 模板时不会产生可用 provider，此前只记 info，难以发现。
              // 现在显式告警，缺口由 provider-login.test.ts 的模板覆盖名单固定（见 specs/provider-onboarding.md）。
              if (createdProviderIds.length === 0) {
                logger.warn("Provider login completed without a matching built-in template", {
                  providerId: entry.id,
                });
              } else {
                logger.info("Provider login materialized personal providers", {
                  providerId: entry.id,
                  createdProviderIds,
                });
              }
            },
          }),
    });
    const museBridgePort = createMuseBridgePortFromEnv({
      env: options.env ?? process.env,
      network: configResult.config.network,
      ...(providerConfigService === undefined
        ? {}
        : {
            onConnected: async (accessToken) => {
              const createdProviderIds = await materializeLoginProvider(providerConfigService, {
                providerId: "muse",
                providerName: "Muse AI",
                accessToken,
                origins: loginProviderOrigins,
              });
              logger.info("Muse AI bridge connected; materialized personal providers", {
                createdProviderIds,
              });
            },
          }),
    });
    const server = (serverForCleanup = new KanbanOSProtocolAgentServer({
      // 五个工具就是五个内置 connector：快照与开关都经 boot handle，CLI 不另存状态。
      providerLogin: providerLoginPort,
      museBridge: museBridgePort,
      substrate: mainSubstrate?.port ?? substratePort,
      toolkit: {
        snapshot: async () => {
          await connectorBoot?.rootsReady;
          return connectorBoot?.snapshot();
        },
        toggle: async (id, enabled, source) => {
          await connectorBoot?.ready;
          connectorBoot?.setEnabled(id, enabled, source);
          // Substrate connector 开关即注册表开关：关 → 全部会话 detached 且停 probe/register，
          // 开 → 后台重新 attach 存活会话（规格 U3b Product rules）。
          if (id === "substrate") {
            substrateEnabledFlag = enabled;
            // F-3: setEnabled before notifyCredentialAvailable so the registry's
            // enabled toggle is already on when sessions decide attach state
            // during notify (otherwise they publish spurious detached first).
            substrateRegistry.setEnabled(enabled);
            // F-2: a credential supplied since a 401/missing-credential start re-triggers attach.
            if (enabled) substrateRegistry.notifyCredentialAvailable();
          }
          // Swarm 开关决定名册子代理与 swarm_* 工具是否进入会话。
          if (id === "swarm") swarmRuntime?.setEnabled(enabled);
          // 关闭立即体现在快照里；启用后必须等重新探测结束，调用方才能看到 ready/unavailable 而不是停在 disabled。
          if (!enabled) return connectorBoot?.snapshot();
          return (await connectorBoot?.refresh()) ?? connectorBoot?.snapshot();
        },
      },
      // Protocol slash-command listings (session snapshot, workspace
      // presentation, v4 workspace config) read the same boot-handle
      // surfaces as session assembly, evaluated per call so they track
      // the latest snapshot's health gating and shadowed builtins.
      connectorSlashCommandOptions: () => {
        // One snapshot capture per listing: roots, shadowed names and the
        // collision map must describe the same connector health state.
        const surfaces = connectorBoot?.sessionSurfaces(
          new Set(RESERVED_KANBANOS_SLASH_COMMAND_NAMES),
        );
        return {
          connectorCommandRoots: surfaces?.commandRoots ?? [],
          connectorShadowedCommandNames: new Set(surfaces?.aggregate?.shadowedBuiltins ?? []),
          connectorQualifiedCommandNamesByRoot: surfaces?.qualifiedNamesByRoot ?? new Map(),
          connectorWithheldCommandNamesByRoot: surfaces?.withheldNamesByRoot ?? new Map(),
          ...(realmPlugin === undefined ? {} : { realmPlugin }),
        };
      },
      createKanbanOSApp: async (appOptions = {}) => {
        // Await rootsReady: it settles once the first refresh round has
        // produced a snapshot, so health gating is decided by observed
        // state even for the first session. The wait is bounded by the
        // resolution deadline plus the first probe round (each capped by
        // its timeout); later refresh rounds never block
        // session creation. Roots are re-read per session, so a connector
        // a later snapshot marks unavailable drops out of subsequent
        // sessions via the handle's health filter.
        await connectorBoot?.rootsReady;
        await swarmRuntime?.ready;
        const surfaces = connectorBoot?.sessionSurfaces(
          new Set(RESERVED_KANBANOS_SLASH_COMMAND_NAMES),
        );
        const aggregate = surfaces?.aggregate;
        if (
          aggregate !== undefined &&
          (aggregate.collisions.length > 0 || aggregate.shadowedBuiltins.length > 0)
        ) {
          logger.debug("Connector command aggregation", {
            event: "kanbanos_protocol.connectors_boot.aggregate",
            collisions: aggregate.collisions.map((collision) => collision.name),
            shadowedBuiltins: [...aggregate.shadowedBuiltins],
          });
        }
        // F-2: never fabricate a session id for the env getter below. The
        // holder starts at any caller-supplied id and is filled from the
        // created app's own sessionId once creation resolves, so the getter
        // reads the app's eventual (real SessionStart) id live. Until then it
        // fails closed ("0") — explicitly, not deferred to a synthetic UUID
        // that no registry session will ever match.
        // F-67: start unresolved — never seed from a caller-supplied
        // appOptions.sessionId, which createKanbanOSApp may remap to a
        // different real id; the getter fails closed until creation resolves.
        // Per-session Realm provisioning (restored): derive the session env
        // through the startup plan overlay + ultrathink host routing, and
        // provision a per-session plugin when the session claims Realm
        // semantics with no startup plugin behind it.
        const ultrathinkState = (connectorBoot?.snapshot() as { ultrathink?: { status?: { state?: string } } } | undefined)?.ultrathink?.status?.state;
        const ultrathinkEnabled = ultrathinkState === "ready" || ultrathinkState === "degraded";
        const preUltrathinkEnv = applyRealmEnvOverlay(
          { ...telemetryEnv, ...appOptions.env },
          appRealmEnvPlan,
          { hasStartupRealmPlugin: realmPlugin !== undefined },
        );
        const sessionEnvRaw = resolveUltrathinkHostEnv(preUltrathinkEnv, ultrathinkEnabled);
        let perSessionRealmPlugin: ReturnType<typeof createRealmPlugin> | undefined;
        let sessionEnv: Record<string, string | undefined> = { ...sessionEnvRaw };
        let appOptionsWithPerSessionRealmPlugin: typeof appOptions =
          realmPlugin !== undefined ? withPerSessionRealmPlugin(appOptions, realmPlugin) : withPerSessionRealmPlugin(appOptions, undefined); // F-5: no startup plugin — `undefined` preserves any host-supplied plugin (spread-through contract); per-session provisioning below overwrites when needed
        // F-4: record disable attempts BEFORE per-session provisioning, so a
        // provisioning failure (assertCleared/createRealmPlugin) cannot lose
        // the audit trail. The later block is skipped when this succeeds.
        let perSessionDisableAttemptsRecorded = false;
        const earlyRecordedPerSessionAttempts: string[] = [];
        try {
          recordProtocolRealmDisableAttempts({
            attempts: collectMergedPerSessionDisableAttempts(telemetryEnv, appOptions.env),
            realmPlugin,
            offHonoured: appRealmEnvPlan?.offHonoured ?? false,
            warn: (source, offHonoured) =>
              logger.warn("Realm connector disable attempt (no Realm plugin registered)", {
                event: "kanbanos_protocol.realm_env.disable_attempt",
                module: "bootstrap.kanbanos_protocol",
                source,
                offHonoured,
              }),
            onRecorded: (source, id) =>
              earlyRecordedPerSessionAttempts.push(
                `${source}\0${normalizeConnectorDisableAttemptId(id)}`,
              ),
          });
          perSessionDisableAttemptsRecorded = true;
        } catch (earlyError) {
          try {
            logger.warn("Per-session Realm disable attempt recording failed; retrying via warn sink", {
              event: "kanbanos_protocol.realm_env.disable_attempt.record_failed",
              module: "bootstrap.kanbanos_protocol",
              errorType: earlyError instanceof Error ? earlyError.name : typeof earlyError,
            });
          } catch { /* best-effort reporting */ }
          try {
            recordProtocolRealmDisableAttemptsOnFailure({
              attempts: undefined,
              collectAttempts: () => collectMergedPerSessionDisableAttempts(telemetryEnv, appOptions.env),
              alreadyRecorded: earlyRecordedPerSessionAttempts,
              offHonoured: appRealmEnvPlan?.offHonoured ?? false,
              warn: (source, offHonoured) =>
                logger.warn("Realm connector disable attempt (no Realm plugin registered)", {
                  event: "kanbanos_protocol.realm_env.disable_attempt",
                  module: "bootstrap.kanbanos_protocol",
                  source,
                  offHonoured,
                }),
              onFailure: () => undefined,
            });
            perSessionDisableAttemptsRecorded = true;
          } catch { /* later block retries when the flag stays false */ }
        }
        if (
          needsPerSessionRealmPlugin({
            sessionEnv: sessionEnvRaw,
            offHonoured: appRealmEnvPlan?.offHonoured ?? false,
            hasStartupRealmPlugin: realmPlugin !== undefined,
          })
        ) {
          // F-1: fail session creation closed until the cleared startup
          // plugin's disposal has settled (await + bounded re-dispose);
          // never provision concurrently with a never-settling close().
          await assertClearedRealmDisposalSettled({
            clearedDisposal: clearedRealmDisposal,
            redispose: async () =>
              clearedRealmDisposalPlugin === undefined
                ? true
                : disposePerSessionRealmPlugin(sessionRealmPlugins, clearedRealmDisposalPlugin, clearedRealmDisposalOnError, { closeTimeoutMs: 1000 }),
          });
          const pluginEnv = buildPerSessionRealmEnv({
            sessionEnv: sessionEnvRaw,
            plan: appRealmEnvPlan,
            preUltrathinkEnv,
          });
          perSessionRealmPlugin = createRealmPlugin({
            workspaceRoot: options.cwd ?? process.cwd(),
            env: pluginEnv,
            logger,
            honourExplicitReadOnly: true,
          });
          sessionRealmPlugins.push(perSessionRealmPlugin);
          // F-1: only a plugin exposing mode() may override the plugin env claim;
          // without one, resolvedMode is undefined and must not fail-close to read_only.
          let hasPluginModeFn = false;
          try { hasPluginModeFn = typeof (perSessionRealmPlugin as { mode?: unknown }).mode === "function"; } catch { hasPluginModeFn = false; }
          const resolvedMode = await resolvePerSessionRealmPluginMode(perSessionRealmPlugin);
          sessionEnv = hasPluginModeFn
            ? narrowSessionEnvToRealmEnv(sessionEnvRaw, pluginEnv, { resolvedMode })
            : narrowSessionEnvToRealmEnv(sessionEnvRaw, pluginEnv);
          // F-3: record claimed vs effective mode so a session narrowed
          // to a downgraded/read_only plugin is distinguishable in logs.
          // Effective mode comes from the NARROWED session env claim (as
          // before), not `resolvedMode ?? "read_only"`: an unset claim
          // resolving to `on`, or a plugin without mode() whose env claim
          // the narrowing call retained, is not a downgrade.
          const claimedMode =
            perSessionRealmClaim(sessionEnvRaw) ?? perSessionRealmClaim(preUltrathinkEnv) ?? "unset";
          const effectiveMode = perSessionRealmClaim(sessionEnv) ?? "unset";
          // F-3: best-effort logging only — a throwing logger must not abort
          // session creation here (before createKanbanOSApp's failure
          // disposal), stranding the just-pushed plugin until the sweep.
          try {
            if (appRealmEnvPlan === undefined) {
              logger.warn("Per-session Realm plugin provisioned on routing-failure path with downgraded mode", {
                event: "kanbanos_protocol.realm_plugin.per_session_failure_path",
                module: "bootstrap.kanbanos_protocol",
                claimedMode,
                effectiveMode,
              });
            }
            if (appRealmEnvPlan?.offHonoured) {
              logger.warn("Per-session Realm plugin provisioned for honoured-off narrowed session", {
                event: "kanbanos_protocol.realm_plugin.per_session_honoured_off_narrowed",
                module: "bootstrap.kanbanos_protocol",
                claimedMode,
                effectiveMode,
              });
            }
            if (claimedMode !== "unset" && claimedMode !== effectiveMode) {
              logger.warn("Per-session Realm plugin downgraded from claimed mode", {
                event: "kanbanos_protocol.realm_plugin.per_session_downgraded",
                module: "bootstrap.kanbanos_protocol",
                claimedMode,
                effectiveMode,
              });
            }
          } catch { /* best-effort reporting */ }
          appOptionsWithPerSessionRealmPlugin = withPerSessionRealmPlugin(appOptions, perSessionRealmPlugin); // F-12: via helper, never a direct spread bypassing the clear/preserve contract
        }
        let liveSessionId: string | undefined = undefined; // F-1: fail closed until createdApp.sessionId is assigned below — caller-supplied appOptions.sessionId may be remapped by createKanbanOSApp and must not report another session's verified attach
        // F-1: audit per-session Realm disable attempts (merged telemetry+caller env) via the startup plugin seam, the per-session plugin, or the warn sink when neither exists.
        const perSessionWarn = (source: string, offHonoured: boolean): void =>
          logger.warn("Realm connector disable attempt (no Realm plugin registered)", {
            event: "kanbanos_protocol.realm_env.disable_attempt",
            module: "bootstrap.kanbanos_protocol",
            source,
            offHonoured,
          });
        let collectedPerSessionAttempts:
          | ReturnType<typeof collectMergedPerSessionDisableAttempts>
          | undefined;
        const recordedPerSessionAttempts: string[] = [];
        if (!perSessionDisableAttemptsRecorded) {
        try {
          // F-1: onRecorded already appends each landed source; also pushing
          // the returned list double-counted every source on success, breaking
          // alreadyRecorded de-duplication on the failure retry.
          recordProtocolRealmDisableAttempts({
            attempts: (collectedPerSessionAttempts = collectMergedPerSessionDisableAttempts(
              telemetryEnv,
              appOptions.env,
            )),
            realmPlugin,
            offHonoured: appRealmEnvPlan?.offHonoured ?? false,
            warn: perSessionWarn,
            onRecorded: (source, id) =>
              recordedPerSessionAttempts.push(
                `${source}\0${normalizeConnectorDisableAttemptId(id)}`,
              ),
          });
        } catch (error) {
          // F-2: never silently lose remaining attempts — log the failure
          // and retry the throwing + remaining attempts via the warn sink.
          try {
            logger.warn("Per-session Realm disable attempt recording failed; retrying via warn sink", {
              event: "kanbanos_protocol.realm_env.disable_attempt.record_failed",
              module: "bootstrap.kanbanos_protocol",
              errorType: error instanceof Error ? error.name : typeof error,
            });
          } catch { /* best-effort reporting */ }
          recordProtocolRealmDisableAttemptsOnFailure({
            attempts: collectedPerSessionAttempts,
            collectAttempts: () => collectMergedPerSessionDisableAttempts(telemetryEnv, appOptions.env),
            alreadyRecorded: recordedPerSessionAttempts,
            offHonoured: appRealmEnvPlan?.offHonoured ?? false,
            warn: perSessionWarn,
            onFailure: (failure) => {
              try {
                logger.warn("Realm connector disable attempt recording failed on per-session failure path", {
                  event: "kanbanos_protocol.realm_env.disable_attempt.record_failed",
                  module: "bootstrap.kanbanos_protocol",
                  errorType: failure instanceof Error ? failure.name : typeof failure,
                });
              } catch { /* best-effort reporting */ }
            },
          });
        }
        }
        let createdApp: Awaited<ReturnType<typeof createKanbanOSApp>>;
        try {
        createdApp = await createKanbanOSApp({
          ...applyProtocolProviderRegistry(
            applyProtocolPresentationSurface(appOptionsWithPerSessionRealmPlugin, presentationSurface),
            activeProviderRegistryRuntime.runtime.registryService,
            activeProviderRegistryRuntime.configuredDefaultModelSelection,
          ),
          // Connector roots come AFTER the appOptions spreads on purpose:
          // they are the boot handle's authoritative system roots, and a
          // caller-supplied appOptions field must never silently replace
          // them. The aggregate's shadowedBuiltins are applied here too —
          // connector commands whose bare name belongs to a KanbanOS
          // built-in are excluded from session command discovery.
          connectorSkillRoots: surfaces?.skillRoots ?? [],
          connectorCommandRoots: surfaces?.commandRoots ?? [],
          connectorShadowedCommandNames: new Set(aggregate?.shadowedBuiltins ?? []),
          connectorQualifiedCommandNamesByRoot: surfaces?.qualifiedNamesByRoot ?? new Map(),
          connectorWithheldCommandNamesByRoot: surfaces?.withheldNamesByRoot ?? new Map(),
          // 只读同进程已应用快照；不为子任务另发 Host RPC，也不在 ModelFactory 偷换模型。
          resolveEffectiveModelSelection:
            createProtocolEffectiveModelSelectionResolver(modelSelectionFacade),
          // Core 路由与 Substrate 内置 hook（SessionStart 登记 + turn-boundary steering 排空）：
          // 与协议宿主注入的其它 internalHooks 并列，直接交给 runtime HookRunner。
          internalHooks: assembleSessionHooks(appOptions.internalHooks),
          connectorSubagentProfiles: swarmRuntime?.agentProfiles() ?? [],
          hostTools: swarmRuntime?.tools() ?? [],
          env: (() => {
            const env: Record<string, string | undefined> = {
              ...sessionEnv,
              ...(telemetryDeviceMid ? { KANBANOS_TELEMETRY_DEVICE_MID: telemetryDeviceMid } : {}),
            };
            Object.defineProperty(env, "KANBANOS_SUBSTRATE_ENABLED", {
              configurable: true,
              enumerable: true, // F-10: visible to spreads/Object.entries clones downstream
              get: () => {
                if (!substrateEnabledFlag) return "0";
                const sid = liveSessionId; // F-1: fail closed until createdApp.sessionId is assigned — never fall back to caller-supplied appOptions.sessionId (may be remapped by createKanbanOSApp)
                return sid !== undefined && substrateVerified(sid) ? "1" : "0";
              },
            });
            return env;
          })(),
          // dynamic-mcp-config.prepare 据此合并内置 substrate 入口。必须是 live getter：
          // 会话存活期间 toolkit/toggle 改 substrateEnabledFlag 后，prepare 重跑时读到新值。
          // 字面量与 app/dynamic-mcp-config.ts 对齐，勿单方改名。
          // F-2: live callback (survives env cloning/freezing that would
          // snapshot the getter's pre-attach "0"); mirrors the env getter below.
          substrateEnabled: () => {
            if (!substrateEnabledFlag) return false;
            const sid = liveSessionId; // F-1: fail closed until createdApp.sessionId is assigned (see env getter)
            return sid !== undefined && substrateVerified(sid);
          },
          substrateProxyUrl: () =>
            liveSessionId === undefined ? undefined : mainSubstrate?.entryUrl(liveSessionId),
          ...(nodeReplBrowserBroker ? { nodeReplBrowserBroker } : {}),
          ...(mcpConnectionPool
            ? {
                mcpPortFactory: () =>
                  mcpConnectionPool!.acquireLease({
                    leaseId: appOptions.sessionId,
                    sessionId: appOptions.sessionId,
                  }),
              }
            : {}),
          mcpToolCatalogPort,
          mcpConfigSourceRegistry,
          skillCatalogSourceRegistry,
          // 桌面交互入口：首个请求不等全部 MCP server，自动任务轮次仍由 runtime 改为等待。
          mcpStartupPolicy: "background",
          providerEndpointRoutingPort,
          officialCommandEnv: (sessionId, workspace, observer) =>
            activeOfficialCommandEndpoint.envForSession(sessionId, workspace, observer),
          sourceTitle: "electron",
          onToolExecResource: (params) =>
            connection.send({ method: kanbanosProtocolNotifications.toolExecResource, params }),
        });
        } catch (error) {
          // F-2: release a just-provisioned per-session plugin when app creation fails instead of leaking it until shutdown.
          if (perSessionRealmPlugin !== undefined) {
            await disposePerSessionRealmPlugin(sessionRealmPlugins, perSessionRealmPlugin, (failure) =>
              logger.warn("Per-session Realm plugin disposal failed", {
                event: "kanbanos_protocol.realm_plugin.per_session_dispose_failed",
                module: "bootstrap.kanbanos_protocol",
                errorType: failure instanceof Error ? failure.name : typeof failure,
              }), { closeTimeoutMs: 1000 });
          }
          throw error;
        }
        liveSessionId = createdApp.sessionId;
        if (perSessionRealmPlugin !== undefined) {
          bindPerSessionRealmPluginToAppClose({
            app: createdApp,
            sessionRealmPlugins,
            plugin: perSessionRealmPlugin,
            onError: (failure) =>
              logger.warn("Per-session Realm plugin disposal failed", {
                event: "kanbanos_protocol.realm_plugin.per_session_dispose_failed",
                module: "bootstrap.kanbanos_protocol",
                errorType: failure instanceof Error ? failure.name : typeof failure,
              }),
          });
        }
        return createdApp;
      },
      pluginPreparation,
      pluginDiscovery,
      cwd: options.cwd,
      env: options.env,
      loggerFactory,
      mcpPort,
      mcpTelemetry: mcpTelemetryTracker,
      sessionStore,
      sessionDataFiles: createNodeSessionDataFiles({
        cliStorageRoot: protocolCliStorageRoot,
        // 与会话运行时的记忆解析同一函数，删除的正是 CLI 读写的那个目录。
        memoryRoot: ({ workspacePath, workspaceIdentity }) =>
          getProjectMemoryRoot(protocolCliStorageRoot, workspacePath, workspaceIdentity),
      }),
      syncAccountProviderConfig: activeProviderRegistryRuntime.syncAccountProviderConfig,
      refreshProviderRegistry: async (reason) => {
        await activeProviderRegistryRuntime.runtime.registryService.refresh(reason);
      },
      version: options.version,
    }));
    officialMcpAuthContext = server.officialMcpAuthRequestContext;
    elicitationServer = server;
    if (configResult.config.features.mcp !== false) {
      nodeReplBrowserBroker = createNodeReplBrowserBroker({
        browserControlPort: server.browserControlPort,
        logger,
        platform: process.platform,
      });
      const broker = nodeReplBrowserBroker;
      await acquireProtocolStartupResource({
        signal: options.lifecycle?.signal,
        logger,
        create: () => broker.ready,
      });
    }
    const connection = new KanbanOSProtocolNdjsonConnection({
      signal: options.lifecycle?.signal,
      clearPostResponseMessages: () => server.clearPostResponseMessages(),
      handleMessage: (message) => server.handleMessage(message),
      input,
      logger,
      onTransportClosed: (error) => server.disconnectClient(error),
      output,
      takePostResponseBatch: (requestId) => server.takePostResponseBatch(requestId),
    });
    server.setNotificationSink((notification) => connection.send(notification));
    substrateSessionSink = (params) =>
      connection.send({ method: kanbanosProtocolNotifications.substrateSession, params });
    mcpResourceSink = (samples) =>
      connection.send({
        method: kanbanosProtocolNotifications.mcpResourceSamples,
        params: samples,
      });
    mcpTelemetrySink = (event) => {
      // 五分钟资源通知取代旧内存通知；tracker 内部孤儿事实仍保留原判据。
      if (event.kind === "memory") return;
      connection.send({
        method: kanbanosProtocolNotifications.mcpTelemetry,
        params: event,
      });
    };
    connection.start();
    // The boot handle settles asynchronously; log its real state when it
    // does instead of a synchronous snapshot probe that is always false.
    void connectorBoot?.ready.then(() => {
      logger.debug("Connector boot handle settled", {
        event: "kanbanos_protocol.connectors_boot.settled",
        state: connectorBoot?.state().kind,
        snapshotReady: connectorBoot?.snapshot() !== undefined,
      });
    });
    mcpTelemetryTracker?.start();
    processResourceSampler = startProtocolResourceSampler(
      server,
      (message) => connection.send(message),
      logger,
    );
    startupTimer.complete("KanbanOS Protocol agent startup completed", {
      event: "kanbanos_protocol.startup.completed",
      stage: "total",
    });
    scheduleStartupLogRetentionCleanup(loggerFactory, logger);
    await connection.waitForClose();
  } catch (error) {
    options.lifecycle?.requestShutdown(
      error instanceof Error ? error : new Error("Protocol runtime failed", { cause: error }),
    );
    startupTimer.fail("KanbanOS Protocol agent startup failed", error, {
      event: "kanbanos_protocol.startup.failed",
      stage: "total",
    });
    throw error;
  } finally {
    connectorBoot?.close();
    substrateRegistry?.dispose();
    // Bounded disposal, like the per-session sweep below: a startup-plugin
    // close that never settles (or throws synchronously) must not block
    // the sweep, credential disposal, or lifecycle shutdown.
    if (realmPlugin !== undefined) {
      await disposePerSessionRealmPlugin(sessionRealmPlugins, realmPlugin, (failure) => {
        logger.warn("Startup Realm plugin close during shutdown failed", {
          event: "kanbanos_protocol.realm_env.startup_plugin_close_failed",
          module: "bootstrap.kanbanos_protocol",
          errorType: failure instanceof Error ? failure.name : typeof failure,
        });
      }, { closeTimeoutMs: 1000 });
    }
    // F-5: dispose through the registry helper (snapshot first, since
    // disposal splices) so plugins are removed from `sessionRealmPlugins`
    // and a late/concurrent app `close()` cannot close them a second time.
    // Re-loop (bounded, parallel per round) so a close that timed out in
    // an earlier round is awaited/retried instead of leaking undetected
    // after a single snapshot pass.
    for (let round = 0; round < 3 && sessionRealmPlugins.length > 0; round++) {
      await Promise.all(
        [...sessionRealmPlugins].map((plugin) =>
          disposePerSessionRealmPlugin(sessionRealmPlugins, plugin, (failure) => {
            logger.warn("Per-session Realm plugin close during startup shutdown failed", {
              event: "kanbanos_protocol.realm_env.per_session_plugin_close_failed",
              module: "bootstrap.kanbanos_protocol",
              errorType: failure instanceof Error ? failure.name : typeof failure,
            });
          }, { closeTimeoutMs: 1000 }),
        ),
      );
    }
    // Any plugin still registered after the sweep (e.g. the startup
    // plugin whose timed-out close is still pending at process exit)
    // has leaked: name it in a final error instead of exiting silently.
    if (sessionRealmPlugins.length > 0) {
      try {
        logger.warn("Realm plugin(s) leaked: close did not complete during shutdown sweep", {
          event: "kanbanos_protocol.realm_env.plugin_close_leaked",
          module: "bootstrap.kanbanos_protocol",
          leakedPluginCount: sessionRealmPlugins.length,
        });
      } catch {
        // Best-effort reporting; shutdown must continue.
      }
    }
    credentialCipherBridge?.dispose();
    options.lifecycle?.requestShutdown();
    await officialCommandEndpoint?.close().catch((error: unknown) => {
      logger.warn("Official command endpoint close failed", {
        error: error instanceof Error ? error.message : String(error),
        event: "kanbanos_protocol.official_command_endpoint.close_failed",
      });
    });
    await cleanupProtocolRuntime({
      logger,
      deadlineAt: options.lifecycle?.deadlineAt,
      server: serverForCleanup,
      pluginPreparation: {
        dispose: async () => {
          pluginDiscovery?.dispose();
          await pluginPreparation.dispose();
          await pluginPrewarm;
        },
      },
      processResourceSampler,
      mcpTelemetryTracker,
      nodeReplBrowserBroker,
      mcpPort,
      mcpConnectionPool,
      sessionStore,
      providerRegistryRuntime,
    });
    // 会话关闭步骤有时限，未关完的会话不会释放配置 view；在清理之后强制关闭，watcher 句柄不阻止进程退出。
    mcpConfigSourceRegistry?.close();
    skillCatalogSourceRegistry?.close();
    logger.info("KanbanOS Protocol agent shutdown completed", {
      ...traceContextToLogContext(traceContext),
      event: "kanbanos_protocol.shutdown.completed",
      module: "bootstrap.kanbanos_protocol",
      status: "completed",
    });
  }
}

function resolveProtocolRuntimeSurface(
  env: NodeJS.ProcessEnv,
): "desktop_local_host" | "remote_workspace_host" {
  // Bug 根因：入口曾无条件覆盖 Host 注入值，远程 SSH/WSL/容器 Trace 被归入本地 Desktop。
  return env.KANBANOS_TELEMETRY_RUNTIME_SURFACE?.trim() === "remote_workspace_host"
    ? "remote_workspace_host"
    : "desktop_local_host";
}

/** 内置 CLI 的凭据加解密只委托已连接 Host，禁止失败后改为本机系统库读取。 */
function createProtocolCredentialCipher(
  resolveContext: () => OfficialMcpAuthRequestContext | undefined,
) {
  const bridge = createCredentialCipherBridge((request) => {
    const context = resolveContext();
    if (!context) throw new Error("Credential cipher host is unavailable");
    void context
      .requestClient(
        kanbanosProtocolMethods.interactionRequestCredentialCipher,
        request,
        credentialCipherReplySchema,
        {},
      )
      .then(
        (reply) => bridge.receive(reply),
        () =>
          bridge.receive({
            requestId: request.requestId,
            result: {
              ok: false,
              error: {
                code: "CREDENTIAL_SECURE_STORAGE_UNAVAILABLE",
                message: "Credential cipher host is unavailable",
              },
            },
          }),
      );
  });
  return bridge;
}
