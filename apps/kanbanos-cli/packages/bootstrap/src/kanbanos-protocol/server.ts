import { resolve } from "node:path";
import { resolveWorkspaceHookTrustIdentityForWorkspace } from "@kanbanos/adapters/config";
import type { SessionId } from "@kanbanos/contracts";
import {
  sessionLifecycleActivationParamsSchema,
  sessionLifecycleParamsSchema,
  sessionLifecycleSnapshotSchema,
  type KanbanOSWorkspaceRef,
} from "@kanbanos/shared";
import { querySessionDebug } from "./session-debug.js";
import { offPeakControlParamsSchema, offPeakControlResultSchema } from "@kanbanos/shared";
import { getConversationContextComposition } from "./context-composition/index.js";
import { createNodeNetworkCapture } from "@kanbanos/shared/node";
import { networkCaptureControlSchema, kanbanosProtocolNotifications } from "@kanbanos/shared";
import {
  kanbanosPluginsCancelOperationParamsSchema,
  kanbanosProtocolMethods,
  kanbanosRuntimeCapabilitiesParamsSchema,
  kanbanosWorkspaceCancelGenerateTextParamsSchema,
  kanbanosWorkspaceHookTrustGrantParamsSchema,
} from "@kanbanos/shared";
import type { BrowserControlPort } from "@kanbanos/contracts";
import type {
  McpElicitationRequest,
  McpElicitationResult,
  McpServerNotification,
} from "@kanbanos/contracts";
import { requestMcpElicitation } from "./interaction-broker.js";
import { InMemoryWorkspaceHookPolicyProvider } from "@kanbanos/core";
import {
  V4_METHODS,
  V4_NOTIFICATIONS,
  parseConversationTopic,
  parseSessionsIndexTopic,
  parseWorkspaceConfigTopic,
} from "@kanbanos/shared/kanbanos-protocol-v4";
import type {
  KanbanOSProtocolError,
  KanbanOSProtocolMessage,
  KanbanOSProtocolMethod,
  KanbanOSProtocolNotification,
  KanbanOSProtocolRequest,
  KanbanOSProtocolRequestId,
  KanbanOSProtocolResponse,
} from "@kanbanos/shared";
import {
  cancelBackgroundTask,
  closeSession,
  releaseSessionsUnderDirectory,
  compactSession,
  createSession,
  forkSession,
  generateWorkspaceText,
  goalSession,
  getTaskTokenUsage,
  getUsageStats,
  listSessions,
  listSessionSubagents,
  readEvents,
  readMessages,
  readSession,
  resumeSession,
  sendPrompt,
  setMode,
  setModel,
  setThoughtLevel,
  stopSession,
  subscribeSession,
} from "./server-operations.js";
import { listChildProcesses } from "./process-child-processes.js";
import { ProtocolRuntimeResources } from "./runtime-resources.js";
import {
  ConversationInputPredictionHandler,
  createInputPredictionSessionLoader,
} from "./input-prediction-handler.js";
import {
  readWorkspacePresentation,
  testProviderModelConnectivity,
} from "./workspace-model-runtime.js";
import {
  addPluginMarketplace,
  configurePlugin,
  describePlugin,
  getPluginsOverview,
  installPlugin,
  listPlugins,
  removePluginMarketplace,
  resetPluginConfig,
  restoreBuiltinPlugin,
  setPluginEnabled,
  setPluginWorkspaceTrust,
  uninstallPlugin,
  updatePlugin,
  updatePluginMarketplace,
  validatePlugin,
} from "./plugins.js";
import {
  getSubstrateAttachStatus,
  getToolkitSnapshot,
  hasLiveSubstrateMcpEntry,
  hasProvablyLiveSubstrateMcpEntry,
  liveSubstrateMcpEntryNames,
  provablyLiveSubstrateMcpEntryNames,
  pauseSubstrateSteering,
  receiveSubstrateSteering,
  toggleToolkitTool,
  getSwarmHealth,
} from "./toolkit.js";
import {
  beginProviderLogin,
  cancelProviderLogin,
  listProviderLoginCatalog,
  pollProviderLogin,
  validateProviderCredentials,
} from "./provider-login.js";
import {
  connectMuseBridge,
  disconnectMuseBridge,
  getMuseBridgeStatus,
  verifyMuseBridge,
} from "./muse-bridge.js";
import {
  getPluginReferenceCatalog,
  resolveSuggestedPluginReference,
} from "./plugin-reference-catalog.js";
import { getSkillReferenceCatalog } from "./skill-reference-catalog.js";
import { readPluginUserOptions } from "./plugin-user-options.js";
import { getPluginMentionItems } from "./plugin-mention-items.js";
import {
  deleteSavedWorkflowOp,
  getSavedWorkflowOp,
  listSavedWorkflowRunsOp,
  listSavedWorkflowsOp,
  moveSavedWorkflowOp,
  updateSavedWorkflowMetaOp,
} from "./saved-workflows.js";
import { findSavedWorkflowForRunOp, saveSavedWorkflowFromRunOp } from "./saved-workflows-run.js";
import { listMcpServers, setWorkspaceMcpTrust } from "./mcp.js";
import {
  callMcpUiTool,
  sampleMcpUi,
  cancelMcpUiSampling,
  abortMcpUiToolCallsForSession,
  cancelMcpUiToolCall,
  clearMcpUiAppToolsForSession,
  listMcpUiResourceTemplates,
  listMcpUiResources,
  claimMcpUiAppToolCall,
  registerMcpUiAppTools,
  resolveMcpUiAppToolCall,
  unregisterMcpUiAppTools,
  readMcpUiResource,
  readMcpUiResourceForUi,
  routeMcpServerNotification,
  subscribeMcpUiResource,
  unsubscribeMcpUiResource,
} from "./mcp-ui/index.js";
import { listPluginUiSurfaces } from "./plugin-ui-surfaces.js";
import { updateInteractionPreferences } from "./interaction-preferences.js";
import { refreshProviderRegistry, updateAccountProviderConfig } from "./account-provider-config.js";
import { updateModelIoPreferences } from "./model-io-preferences.js";
import { updateOffPeakToolPolicy } from "./off-peak-tool-policy.js";
import { updateDynamicWorkflowPolicy } from "./dynamic-workflow-policy.js";
import { grantWorkspaceHookTrustForProtocol } from "./workspace-hook-trust.js";
import {
  V4InteractionRegistry,
  resolveV4InteractionRegistryOptionsFromEnv,
} from "../kanbanos-protocol-v4/interaction-registry.js";
import { createConversationV4Gateway } from "./v4-bridge.js";
import {
  createSessionResidentPoolHost,
  getSessionLifecycle,
  shutdownSessionRuntime,
} from "./session-residency.js";
import {
  measureSessionData,
  purgeSessionData,
  previewSessionDeletion,
  previewSessionDeletions,
  executeSessionDeletion,
} from "./session-data/index.js";
import {
  DEFAULT_SESSION_RESIDENT_HIGH_WATER_COUNT,
  SessionResidentPool,
} from "./session-resident-pool.js";
import { createProtocolBrowserControlBroker } from "./browser-control-broker.js";
import {
  createProtocolLogger,
  isErrorResponse,
  isNotification,
  isRequest,
  isResponse,
  PROTOCOL_CLIENT_REQUEST_ERROR_CODES,
  ProtocolRequestError,
  type ParamsSchema,
  parseParams,
  toProtocolError,
  type KanbanOSProtocolClientRequestOptions,
  type KanbanOSProtocolAgentDependencies,
  type KanbanOSProtocolAgentServerContext,
  type KanbanOSProtocolSessionRecord,
} from "./server-types.js";
import { createInMemorySessionEventStore } from "@kanbanos/contracts";

export type { KanbanOSProtocolAgentDependencies, KanbanOSProtocolSessionRecord };

import { closeMcpUiInstance, openMcpUiInstance, validateMcpUiInstance } from "./mcp-ui/index.js";
const PLUGIN_PREPARATION_MUTATION_METHODS = new Set<string>([
  kanbanosProtocolMethods.pluginsSetEnabled,
  kanbanosProtocolMethods.pluginsInstall,
  kanbanosProtocolMethods.pluginsUninstall,
  kanbanosProtocolMethods.pluginsUpdate,
  kanbanosProtocolMethods.pluginsRestoreBuiltin,
  kanbanosProtocolMethods.pluginsConfigure,
  kanbanosProtocolMethods.pluginsMarketplaceAdd,
  kanbanosProtocolMethods.pluginsMarketplaceRemove,
  kanbanosProtocolMethods.pluginsMarketplaceUpdate,
]);

const MAX_CLIENT_REQUEST_REANNOUNCE_INTERVAL_MS = 10_000;

type KanbanOSProtocolOutboundMessage = KanbanOSProtocolNotification | KanbanOSProtocolRequest;

/**
 * Trust store 落盘后各 session 的 coordinator
 * 内存镜像（仅创建时 load）不会自动更新，已信任 Hook 继续被拒、banner pendingCount
 * 停留旧值。pretrust 授权成功后按 workspaceKey 通知所有匹配的活跃 session 重载。
 * 独立导出为纯调度函数（不触网、不发事件），便于回归测试直接构造 sessions Map。
 */
export async function notifyWorkspaceHookTrustGrantSessions(input: {
  grantedWorkspace?: KanbanOSWorkspaceRef;
  sessions: Map<string, KanbanOSProtocolSessionRecord>;
}): Promise<void> {
  if (!input.grantedWorkspace) return;
  // Trust record 按 Trust identity 共享（D23）：源仓库授予后，同进程内它的受管 worktree
  // session 也必须重载；按 workspaceKey 过滤会漏掉 worktree。跨进程的通知由 Host 负责。
  const trustIdentityOf = (workspace: KanbanOSWorkspaceRef) =>
    resolveWorkspaceHookTrustIdentityForWorkspace({
      workspacePath: resolve(workspace.workspacePath),
      ...(workspace.workspaceIdentity?.trim()
        ? { workspaceIdentity: workspace.workspaceIdentity.trim() }
        : {}),
    });
  const granted = await trustIdentityOf(input.grantedWorkspace);
  const records = [...input.sessions.values()];
  const identities = await Promise.all(records.map((record) => trustIdentityOf(record.workspace)));
  await Promise.all(
    records
      .filter((_record, index) => identities[index] === granted)
      .map((record) => record.app.reloadWorkspaceHookTrust()),
  );
}

function collectResidencySessionIds(params: unknown): string[] {
  if (!params || typeof params !== "object") return [];
  const candidate = params as {
    commands?: unknown;
    sessionId?: unknown;
    topic?: unknown;
  };
  const sessionIds = new Set<string>();
  if (typeof candidate.sessionId === "string" && candidate.sessionId.length > 0) {
    sessionIds.add(candidate.sessionId);
  }
  if (typeof candidate.topic === "string") {
    const topicSessionId = parseConversationTopic(candidate.topic);
    if (topicSessionId) sessionIds.add(topicSessionId);
  }
  if (Array.isArray(candidate.commands)) {
    for (const command of candidate.commands) {
      if (!command || typeof command !== "object") continue;
      const sessionId = (command as { sessionId?: unknown }).sessionId;
      if (typeof sessionId === "string" && sessionId.length > 0) {
        sessionIds.add(sessionId);
      }
    }
  }
  return [...sessionIds];
}

function getPluginOperationId(params: unknown): string | undefined {
  if (!params || typeof params !== "object") return undefined;
  const operationId = (params as { operationId?: unknown }).operationId;
  return typeof operationId === "string" && operationId.trim().length > 0
    ? operationId.trim()
    : undefined;
}

function getOperationId(params: unknown): string | undefined {
  if (!params || typeof params !== "object") return undefined;
  const operationId = (params as { operationId?: unknown }).operationId;
  return typeof operationId === "string" && operationId.trim().length > 0
    ? operationId.trim()
    : undefined;
}

export interface KanbanOSProtocolPostResponseBatch {
  readonly messages: readonly KanbanOSProtocolOutboundMessage[];
  commit(): boolean;
}

interface PendingClientRequest<T> {
  method: string;
  reject: (error: Error) => void;
  resolve: (value: T) => void;
  resultSchema: ParamsSchema<T>;
  requestKeys: Set<string>;
  signal?: AbortSignal;
  timeout?: ReturnType<typeof setTimeout>;
  reannounceTimer?: ReturnType<typeof setTimeout>;
  abortHandler?: () => void;
}

export class KanbanOSProtocolAgentServer {
  private readonly networkCapture = createNodeNetworkCapture("cli", (batch) => {
    this.messageSink?.({
      method: kanbanosProtocolNotifications.processNetworkRequests,
      params: batch,
    });
  });
  private readonly runtimeResources: ProtocolRuntimeResources;
  private shutdownPromise?: Promise<void>;
  readonly browserControlPort: BrowserControlPort;
  /**
   * 官方 MCP 身份头端口所需的最小上下文。
   * MCP 连接池的构造早于 server，需要在 server 就绪后回填闭包持有的引用——
   * 与 v4Gateway 同样的构造顺序收口方式。只暴露 requestClient，不外泄整个 context。
   */
  /** MCP server 发起的 elicitation/create → 用户提问。 */
  requestMcpElicitation(
    request: McpElicitationRequest,
    options?: { signal?: AbortSignal },
  ): Promise<McpElicitationResult> {
    return requestMcpElicitation(this.context, request, options);
  }

  /** MCP server 通知 → 会话 live 事件 / agent 日志。 */
  handleMcpNotification(notification: McpServerNotification): void {
    routeMcpServerNotification(this.context, notification);
  }

  get officialMcpAuthRequestContext(): Pick<KanbanOSProtocolAgentServerContext, "requestClient"> {
    return this.context;
  }

  /** F-56: re-prepare one live session's MCP config (substrate verified-attach just flipped). */
  async refreshSessionMcpTrust(sessionId: string): Promise<void> {
    // F-18: dedupe per session — concurrent callers (timeout retry) share one
    // attempt; the entry clears only when that attempt actually settles.
    // F-2: dedupe by incarnation (record identity), not sessionId alone —
    // a released/recreated id must start its own refresh, not join the old.
    const recordAtCall = this.context.sessions.get(sessionId);
    const inFlight = this.substrateRefreshInFlight.get(sessionId);
    if (inFlight !== undefined && recordAtCall !== undefined && inFlight.record === recordAtCall) return inFlight.promise;
    const pending = this.#refreshSessionMcpTrustOnce(sessionId, recordAtCall);
    const entry = { record: recordAtCall, promise: pending };
    this.substrateRefreshInFlight.set(sessionId, entry);
    const clear = () => {
      if (this.substrateRefreshInFlight.get(sessionId) === entry) this.substrateRefreshInFlight.delete(sessionId);
    };
    void pending.then(clear, clear);
    return pending;
  }

  async #refreshSessionMcpTrustOnce(sessionId: string, expectedRecord?: KanbanOSProtocolSessionRecord): Promise<void> {
    // F-79: fail loudly (caller logs/retries) instead of optional-chaining away a
    // missing session/reload and silently leaving stale MCP trust.
    const record = this.context.sessions.get(sessionId);
    if (record === undefined || (expectedRecord !== undefined && record !== expectedRecord)) throw new Error(`refreshSessionMcpTrust: unknown session ${sessionId}`);
    // F-2: re-check incarnation before acting after every await; a reused
    // id must throw (retry) instead of reporting success on the old record.
    const assertCurrent = () => {
      if (this.context.sessions.get(sessionId) !== record) throw new Error(`refreshSessionMcpTrust: session ${sessionId} released or recreated; retry`);
    };
    if (typeof record.app.reloadWorkspaceMcpTrust !== "function") {
      throw new Error(`refreshSessionMcpTrust: reloadWorkspaceMcpTrust unavailable for session ${sessionId}`);
    }
    // F-3/F-5/F-18: fail closed. Trusted = attached AND fresh HMAC proof
    // (absent checker = untrusted), judged BEFORE the reload await. When
    // untrusted, start disconnecting the pooled substrate entry
    // immediately — before awaiting reloadWorkspaceMcpTrust, which a
    // stalling responder can hold open — so the live connection is dropped
    // at expiry instead of remaining usable throughout the reload/retry
    // window. Revocation must still be proved post-reload: a provably live
    // substrate entry (7410-targeting or SUBSTRATE_TOKEN-bearing, via
    // isLiveSubstrate) throws so the entrypoint retry/evict path fires
    // instead of treating it as success. Fail closed: URL-less
    // connected/connecting projections are still-live by
    // isLiveSubstrateMcpEntryStillPresent.
    const substrate = this.context.substrate;
    const isTrustedNow = () =>
      substrate !== undefined &&
      (substrate.attachStatus(sessionId) ?? []).some((status) => status.state === "attached") &&
      substrate.hasVerifiedAttach?.(sessionId) === true;
    // Attached but proof expired: wait (bounded) for the in-flight/scheduled
    // re-verify to land fresh instead of judging untrusted at an expired
    // moment, reloading the untrusted snapshot, and reporting success while
    // the entry is absent with no further publish scheduled.
    if (substrate !== undefined && !isTrustedNow() && (substrate.attachStatus(sessionId) ?? []).some((s) => s.state === "attached")) {
      const deadline = Date.now() + 10_000;
      while (!isTrustedNow() && (substrate.attachStatus(sessionId) ?? []).some((s) => s.state === "attached") && Date.now() < deadline) {
        await new Promise((resolve) => { const t = setTimeout(resolve, 25); t.unref?.(); });
      }
      if ((substrate.attachStatus(sessionId) ?? []).some((s) => s.state === "attached") && !isTrustedNow()) {
        throw new Error(`refreshSessionMcpTrust: verified attach expired for session ${sessionId}; retry`);
      }
    }
    const trustedAtEntry = isTrustedNow();
    // F-63: await the disconnect before the reload and surface its failure —
    // fire-and-forget could leave the pooled connection usable through the
    // reload window with the error discarded. The reload/live-check below
    // still prove (or fail) revocation; a stored disconnect error is thrown
    // after that proof so the caller retry/evict path fires instead of
    // reporting success over a connection that was never dropped.
    // F-3: bound list/disconnect awaits too — an unbounded stall would leave
    // this promise unsettled, wedging the substrateRefreshInFlight dedupe
    // entry forever and never reaching the final revocation proof.
    // op 不再接受额外的 `| undefined`：旧签名下 race 结果为 `T | undefined`，与返回类型 Promise<T> 不符；需要 undefined 的调用方由 T 自身承载。
    // boundedApp 是本方法内的局部闭包，所有调用点（listMcpServers / disconnectMcpServer）都在下方，且 T 均由 op 推断，不影响外部契约。
    const boundedApp = async <T>(op: () => Promise<T> | T, label: string): Promise<T> => {
      assertCurrent();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          Promise.resolve().then(op),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`refreshSessionMcpTrust: ${label} timed out for session ${sessionId}`)), 5_000);
            timer.unref?.();
          }),
        ]);
      } finally { if (timer !== undefined) clearTimeout(timer); }
    };
    // F-4: the trusted path must prove the spec's absent-entry state — until
    // the §7 Main proxy entry lands, resolveEffectiveMcpConfiguration removes
    // built-in 7410 entries whenever substrateEnabled is defined (true on
    // verified attach) and no production code merges a replacement, so a
    // correct trusted reload leaves NO live substrate entry. A still-live
    // entry (e.g. prepare-failure strip serving last-good, or a stale pooled
    // connection not yet disconnected) is a failure the caller retries,
    // not a success; requiring a live entry here could only pass on that
    // stale connection and would wedge the entrypoint in reload retries.
    let disconnectError: unknown;
    // F-57: a disconnect that was actually needed (discovered entry, or
    // discovery itself failed) is never discarded on the list projection
    // alone — reconnect lag can render the projection absent/terminal
    // while the pooled connection is still usable.
    let disconnectUnproven = false;
    const assertDisconnectProved = (): void => {
      if (!disconnectUnproven) return;
      throw disconnectError instanceof Error ? disconnectError : new Error(`refreshSessionMcpTrust: substrate disconnect unproven for session ${sessionId}; retry`);
    };
    const verifyTrustedLive = async (): Promise<void> => {
      if (typeof record.app.listMcpServers !== "function") {
        throw new Error(`refreshSessionMcpTrust: listMcpServers unavailable; cannot verify substrate enrollment for session ${sessionId}`);
      }
      let liveNow = await boundedApp(() => record.app.listMcpServers!(), "listMcpServers");
      assertCurrent();
      if (!isTrustedNow()) throw new Error(`refreshSessionMcpTrust: verified attach expired for session ${sessionId}; retry`);
      // F-2(rev): trusted verification counts only provable 7410/bearer
      // evidence — a URL-less connected projection under `substrate` may be
      // a legitimate user-defined server at a distinct URL (same shape), so
      // it must neither be disconnected here nor fail trusted verification.
      let stillBuiltIn = hasProvablyLiveSubstrateMcpEntry(liveNow, this.context.deps.env);
      // F-3: a correct trusted reload leaves NO entry (resolveEffective removes
      // built-in 7410 even when enabled), so a still-reported entry here is
      // disconnect-lag in the pooled projection until proven otherwise —
      // retry disconnect+relist a bounded number of times (even when no
      // provably-live names are reported, and even after a transient
      // disconnect/relist failure) instead of failing trusted verification
      // on the first lagging projection.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (!stillBuiltIn && !disconnectUnproven) break;
        assertCurrent();
        if (!isTrustedNow()) throw new Error(`refreshSessionMcpTrust: verified attach expired for session ${sessionId}; retry`);
        const provablyNames = provablyLiveSubstrateMcpEntryNames(liveNow, this.context.deps.env);
        // Trusted path disconnects only provably loopback-7410 names — never fall
        // back to liveSubstrateMcpEntryNames (URL-less `substrate` may be a
        // legitimate user server at a distinct URL) even when disconnectUnproven.
        const disconnectNames = provablyNames;
        let attemptUnproven = false;
        for (const name of disconnectNames) {
          if (typeof record.app.disconnectMcpServer !== "function") { disconnectError ??= new Error(`refreshSessionMcpTrust: disconnectMcpServer unavailable for session ${sessionId}`); disconnectUnproven = true; attemptUnproven = true; continue; }
          try { await boundedApp(() => record.app.disconnectMcpServer!(name), "disconnectMcpServer"); } catch (error) { disconnectError ??= error; disconnectUnproven = true; attemptUnproven = true; }
        }
        assertCurrent();
        if (!isTrustedNow()) throw new Error(`refreshSessionMcpTrust: verified attach expired for session ${sessionId}; retry`);
        let relisted: typeof liveNow;
        try {
          relisted = await boundedApp(() => record.app.listMcpServers!(), "listMcpServers");
        } catch (error) {
          // Transient relist failure: retry the disconnect+relist cycle
          // (bounded by the loop) instead of failing verification outright.
          disconnectError ??= error; disconnectUnproven = true; attemptUnproven = true;
          continue;
        }
        assertCurrent();
        if (!isTrustedNow()) throw new Error(`refreshSessionMcpTrust: verified attach expired for session ${sessionId}; retry`);
        liveNow = relisted;
        stillBuiltIn = hasProvablyLiveSubstrateMcpEntry(relisted, this.context.deps.env);
        if (!stillBuiltIn && !attemptUnproven) { disconnectUnproven = false; disconnectError = undefined; }
      }
      // F-3: untagged transient retry — never `provablyLive` on the trusted
      // path, so a lagging projection cannot drive eviction of a legitimately
      // verified-attached session (the entrypoint only evicts on the
      // untrusted path, and a trust flip during the awaits above must not be
      // misread as failed revocation).
      if (stillBuiltIn) throw new Error(`refreshSessionMcpTrust: substrate MCP entry still live after trusted reload for session ${sessionId}; retry`);
      assertDisconnectProved();
    };
    let noLiveFallbackProvenPending = false;
    if (substrate !== undefined && !trustedAtEntry) {
      // F-4: disconnect every live substrate-shaped entry (any key), discovered
      // best-effort from the pre-reload live map; fall back to 'substrate'.
      let names = ["substrate"];
      let discovered = false;
      let discoveryFailed = false;
      try {
        if (typeof record.app.listMcpServers === "function") {
          const found = liveSubstrateMcpEntryNames(await boundedApp(() => record.app.listMcpServers!(), "listMcpServers"), this.context.deps.env); // F-35
          if (found.length > 0) { names = found; discovered = true; }
        }
      } catch (error) { /* fall back to the literal key; discovery failure itself is unproven (F-57) */ discoveryFailed = true; disconnectError ??= error; disconnectUnproven = true; }
      // F-2: a successful fallback disconnect of the literal 'substrate' key does NOT prove revocation when no live entry was discovered — a renamed pooled 7410 entry may still be live under its real name (reconnect-lag projection can hide it post-reload), so keep the disconnect unproven on the revocation path.
      if (!discovered && discoveryFailed) { disconnectError ??= new Error(`refreshSessionMcpTrust: substrate disconnect unproven (no live entry discovered) for session ${sessionId}; retry`); disconnectUnproven = true; }
      let disconnectFailed = false;
      for (const name of names) {
        try {
          if (typeof record.app.disconnectMcpServer !== "function") throw new Error(`refreshSessionMcpTrust: disconnectMcpServer unavailable for session ${sessionId}`); // F-1: absent disconnect resolves undefined in boundedApp and silently proved revocation — treat as unproven (F-57)
          await boundedApp(() => record.app.disconnectMcpServer!(name), "disconnectMcpServer");
        } catch (error) {
          disconnectFailed = true;
          disconnectError ??= error;
          // F-2: a failed fallback disconnect (no live names discovered)
          // is equally unproven — the pooled 7410 connection may never
          // have been dropped, so never discard it on the absent
          // projection alone (F-57/F-63 fail-closed).
          disconnectUnproven = true;
        }
      }
      // No live entry discovered (list succeeded) + fallback disconnect
      // succeeded: pending the post-reload absent projection below, that
      // proves revocation (resolveEffective leaves no live direct-7410
      // entry, so this is the common case) — clear the unproven flag
      // there instead of retrying forever.
      if (!discovered && !discoveryFailed && !disconnectFailed) noLiveFallbackProvenPending = true;
    }
    // F-37: bound the reload at this layer so a hung reload cannot wedge the
    // dedup map entry forever (caller timeout races keep stacking otherwise).
    const reloadBounded = async () => {
      assertCurrent();
      // 闭包内类型收窄失效；显式守卫，方法缺失时抛出明确错误而非 TypeError。
      const reloadWorkspaceMcpTrust = record.app.reloadWorkspaceMcpTrust;
      if (reloadWorkspaceMcpTrust === undefined) throw new Error(`refreshSessionMcpTrust: reloadWorkspaceMcpTrust unavailable for session ${sessionId}`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          reloadWorkspaceMcpTrust.call(record.app),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`refreshSessionMcpTrust: reloadWorkspaceMcpTrust timed out for session ${sessionId}`)), 25_000);
            timer.unref?.();
          }),
        ]);
        assertCurrent();
        return result;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    await reloadBounded();
    if (substrate === undefined) return;
    // F-46: trust flipped back to attached during that reload (the attached-
    // flip caller joins this same in-flight promise via the dedupe above), so
    // the reload just completed ran with the untrusted snapshot and the
    // substrate entry is absent. Reload again with the trusted snapshot
    // before returning instead of leaving it absent until a later read.
    // F-8: a trust flip whose re-verify is still in flight must not early-return
    // success on a reload taken with the pre-flip snapshot — fall through to the
    // re-verify wait below, which reloads again once the attempt settles.
    if (isTrustedNow() && substrate.isReverifyInFlight?.(sessionId) !== true) {
      if (!trustedAtEntry) await reloadBounded();
      await verifyTrustedLive(); // F-4: prove the entry is actually enrolled/live
      return;
    }
    // F-3: trust flipped to untrusted during the first reload — that reload ran
    // with the trusted snapshot, so reload again with the untrusted snapshot
    // before the live-entry proof below judges revocation.
    if (trustedAtEntry && !isTrustedNow() && substrate.isReverifyInFlight?.(sessionId) !== true) {
      await reloadBounded();
      if (isTrustedNow()) { await reloadBounded(); await verifyTrustedLive(); return; } // F-4
    }
    // F-12: an expiry-flap flip (attached -> attaching at the 1s deadline)
    // fires this refresh while the #runAttach re-verification is still in
    // flight. The reload above already dropped the entry from the new
    // snapshot, but the pooled connection may still report connected until
    // it reconciles — judging that as failed revocation would retry+evict
    // a session whose re-verify is about to succeed. Wait (bounded, well
    // under caller timeouts) for the in-flight attempt to settle: success
    // returns here and the attached-flip refresh re-trusts; failure falls
    // through to the live-entry check below (no longer in flight) so a
    // terminal detach still retry/evicts.
    if (substrate.isReverifyInFlight?.(sessionId) === true) {
      const deadline = Date.now() + 10_000;
      while (substrate.isReverifyInFlight?.(sessionId) === true && Date.now() < deadline) {
        if (isTrustedNow()) { await reloadBounded(); await verifyTrustedLive(); return; } // F-46+F-4: re-trust needs a fresh, verified reload
        // F-64: unref the poll timer so a stalled re-verification cannot
        // keep an otherwise-idle shutting-down process alive for the wait.
        await new Promise((resolve) => { const t = setTimeout(resolve, 25); t.unref?.(); });
      }
      if (isTrustedNow()) { await reloadBounded(); await verifyTrustedLive(); return; } // F-38+F-4: re-trust needs a fresh, verified reload so the entry is re-prepared, not absent/stale
      // F-5: re-verify still in flight after the bounded wait — transient retry, never fall through to the still-live check that would evict a session whose re-verify may yet succeed.
      if (substrate.isReverifyInFlight?.(sessionId) === true) {
        throw new Error(`refreshSessionMcpTrust: verified attach expired for session ${sessionId}; retry`);
      }
    }
    if ((substrate.attachStatus(sessionId) ?? []).some((s) => s.state === "attached") && !isTrustedNow()) {
      throw new Error(`refreshSessionMcpTrust: verified attach expired for session ${sessionId}; retry`);
    }
    if (typeof record.app.listMcpServers !== "function") {
      throw new Error(`refreshSessionMcpTrust: listMcpServers unavailable; cannot verify substrate revocation for session ${sessionId}`);
    }
    const live = await boundedApp(() => record.app.listMcpServers!(), "listMcpServers");
    assertCurrent();
    // F-4: scan every key — a renamed 7410/token-bearing entry still live fails proof.
    if (hasLiveSubstrateMcpEntry(live, this.context.deps.env)) { // F-35: union host+process tokens
      // F-8: a re-verify may have started/flipped trust to attached after the
      // checks above but during the listMcpServers await — never evict a
      // now-trusted session on the stale untrusted judgement.
      if (isTrustedNow()) { await reloadBounded(); await verifyTrustedLive(); return; } // F-4
      if (substrate.isReverifyInFlight?.(sessionId) === true) {
        const deadline = Date.now() + 10_000;
        while (substrate.isReverifyInFlight?.(sessionId) === true && Date.now() < deadline) {
          if (isTrustedNow()) { await reloadBounded(); await verifyTrustedLive(); return; } // F-4
          await new Promise((resolve) => { const t = setTimeout(resolve, 25); t.unref?.(); });
        }
        if (isTrustedNow()) { await reloadBounded(); await verifyTrustedLive(); return; } // F-4
        // F-5: still in flight after the wait — retry transiently instead of evicting via still-live.
        if (substrate.isReverifyInFlight?.(sessionId) === true) {
          throw new Error(`refreshSessionMcpTrust: verified attach expired for session ${sessionId}; retry`);
        }
      }
      throw Object.assign(new Error(`refreshSessionMcpTrust: substrate MCP entry still live after revocation reload for session ${sessionId}`), { provablyLive: true as const });
    }
    // F-57: revocation via the list projection alone does not prove a
    // needed disconnect landed (reconnect lag) — surface it as a transient
    // retry instead of discarding disconnectError after the proof.
    if (noLiveFallbackProvenPending) { disconnectUnproven = false; disconnectError = undefined; }
    assertDisconnectProved();
    // F-46: trust flipped back during the live check — reload trusted snapshot.
    if (!trustedAtEntry && isTrustedNow()) { await reloadBounded(); await verifyTrustedLive(); } // F-4: flipped back during the live check — prove enrollment
  }

  /** F-88: evict a live session whose substrate MCP trust could not be revoked
   *  (mirrors toolkit toggle-off F-76): deregister substrate, drop the record so
   *  it cannot reach the stale 7410 entry again this boot, then close the app.
   *  Unknown sessions are a no-op — there is no live session to evict. */
  /** Returns false when eviction was deferred (session re-attaching) or the
   *  caller epoch is stale — the entrypoint must keep its trusted/epoch
   *  markers (and pending-eviction state) so the attach's terminal publish
   *  retries refresh+eviction instead of early-returning on absent markers. */
  async evictSessionForFailedMcpRevocation(sessionId: string, expectedEpoch?: number): Promise<boolean> {
    const record = this.context.sessions.get(sessionId);
    if (record === undefined) return true;
    // F-9: a stale caller (epoch from a previous incarnation of this id) must
    // not evict the session that now owns the id.
    if (expectedEpoch !== undefined && this.context.substrate?.substrateEpoch?.(sessionId) !== expectedEpoch) return false;
    // F-3: epoch alone cannot distinguish a stale eviction from a session
    // re-enabling and re-attaching (attaching publish, trusted=false, epoch
    // unchanged) — defer to the pending attach instead of ending it.
    const reattachingNow = (): boolean => {
      try {
        const sub = this.context.substrate;
        return typeof sub?.attachStatus === "function" && (sub.attachStatus(sessionId) ?? []).some((s) => s.state === "attaching");
      } catch { return false; }
    };
    if (reattachingNow()) return false;
    const epoch = this.context.substrate?.substrateEpoch?.(sessionId);
    // F-8: revocation first — deregister substrate and drop the record before
    // closing, so even a throwing close() cannot leave the stale token-bearing
    // 7410 entry reachable via the live record (or the last-good MCP snapshot
    // serving it) with no retry scheduled.
    if (reattachingNow()) return false; // F-3: re-checked synchronously before ending the session
    try { epoch === undefined ? this.context.substrate?.endSession?.(sessionId) : this.context.substrate?.endSession?.(sessionId, epoch); } catch { /* eviction continues */ }
    this.context.sessions.delete(sessionId);
    // F-8: abort/clear MCP-UI calls+tools keyed by sessionId (toolkit toggle-off /
    // releaseSessionRecord parity) so they cannot bleed into a reused sessionId.
    // 这两个符号此前未导入：ReferenceError 被下面的 catch 吞掉，MCP-UI 清理从未执行。
    // 现在清理真正执行；失败不能阻断驱逐，但必须留下 warn 而非静默吞掉（与 releaseSessionRecord 的 mcp_ui_release 上报对齐）。
    try {
      abortMcpUiToolCallsForSession(sessionId);
      clearMcpUiAppToolsForSession(this.context, sessionId);
    } catch (error) {
      this.logger?.warn("Substrate revocation eviction: MCP-UI cleanup failed", {
        event: "kanbanos_protocol.substrate.evict_mcp_ui_cleanup_failed",
        sessionId,
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
    // Release the v4 gateway projection like releaseSessionRecord, so no
    // gateway residue keyed by sessionId survives eviction/reuse. F-3: re-check
    // identity before each awaited gateway call — if the id was released and
    // reused during a prior await, the call must not touch the new record.
    const reused = () => {
      const current = this.context.sessions.get(sessionId);
      if (current !== undefined) return current !== record;
      // F-5: absent from the map is also reuse if a new substrate epoch for
      // this id exists (re-attached before insertion into sessions) — mirrors
      // the toolkit toggle-off path.
      const nowEpoch = this.context.substrate?.substrateEpoch?.(sessionId);
      return nowEpoch !== undefined && nowEpoch !== epoch;
    };
    // F-6: bound each gateway await so a hanging release cannot wedge the
    // eviction (and the entrypoint marker cleanup gated on it) forever;
    // two 5s bounds settle well inside the caller's 30s race. Identity is
    // re-checked before each call (above) and after each bounded settle.
    const boundedGateway = async (op: () => Promise<unknown> | undefined): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(op),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("substrate revocation gateway release timed out")), 5_000);
          }),
        ]);
      } catch { /* eviction continues */ } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    if (!reused()) await boundedGateway(() => (reused() ? undefined : this.context.v4Gateway?.releaseSessionProjection(sessionId)));
    if (!reused()) await boundedGateway(() => (reused() ? undefined : this.context.v4Gateway?.finishSessionRelease(sessionId)));
    // F-4: bound close (5s, toolkit boundedClose parity) so a hanging close
    // cannot outlive the caller's 30s race and wedge marker cleanup.
    {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(() => record.app.close?.()),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("substrate revocation session close timed out")), 5_000);
          }),
        ]);
      } catch (error) {
      this.logger?.warn("Substrate revocation eviction: session close failed", {
        event: "kanbanos_protocol.substrate.evict_close_failed",
        sessionId,
        errorType: error instanceof Error ? error.name : typeof error,
      });
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    return true;
  }

  private messageSink?: (message: KanbanOSProtocolOutboundMessage) => void;
  private clientDisconnectError?: Error;
  private readonly context: KanbanOSProtocolAgentServerContext;
  private readonly logger;
  private readonly pendingClientRequests = new Map<string, PendingClientRequest<unknown>>();
  private readonly pluginOperationControllers = new Map<string, AbortController>();
  private readonly workspaceGenerateTextControllers = new Map<string, AbortController>();
  private readonly inputPrediction: ConversationInputPredictionHandler;
  /**
   * subscribe initial frame 按 JSON-RPC request id 隔离。connection 必须先 take，
   * 再写 response line，最后按数组顺序写 notification，不能靠 microtask 猜时序。
   */
  private readonly postResponseOutbox = new Map<
    KanbanOSProtocolRequestId,
    KanbanOSProtocolPostResponseBatch
  >();
  private nextClientRequestId = 1;
  /** F-18: in-flight substrate MCP-trust refresh per session — a retry after a
   *  caller-side timeout reuses the same attempt instead of racing a second reload. */
  private readonly substrateRefreshInFlight = new Map<string, { record: KanbanOSProtocolSessionRecord | undefined; promise: Promise<void> }>();

  constructor(deps: KanbanOSProtocolAgentDependencies) {
    this.runtimeResources = new ProtocolRuntimeResources((options) =>
      deps.createKanbanOSApp({
        ...options,
        ...(deps.pluginPreparation ? { pluginPreparation: deps.pluginPreparation } : {}),
        ...(deps.pluginDiscovery ? { pluginDiscovery: deps.pluginDiscovery } : {}),
      }),
    );
    const resolvedDeps = {
      ...deps,
      createKanbanOSApp: this.runtimeResources.create,
      // 默认 turn 窗口保留策略。
      createSessionEventStore:
        deps.createSessionEventStore ?? (() => createInMemorySessionEventStore()),
      workspaceHookPolicyProvider:
        deps.workspaceHookPolicyProvider ?? new InMemoryWorkspaceHookPolicyProvider(),
    };
    this.logger = createProtocolLogger(resolvedDeps);
    this.context = {
      assertServing: () => this.runtimeResources.assertServing(),
      connectorSlashCommandOptions: deps.connectorSlashCommandOptions,
      toolkit: deps.toolkit,
      swarm: deps.swarm,
      providerLogin: deps.providerLogin,
      museBridge: deps.museBridge,
      substrate: deps.substrate,
      deps: resolvedDeps,
      logger: this.logger,
      appRuntimePreferences: {
        askUserQuestionAutoResolutionEnabled: true,
        modelIoFullRetentionEnabled: false,
        offPeakToolEnabled: false,
        // 动态工作流灰度门 fail-closed：Host 必须显式 workspace/updateDynamicWorkflowPolicy
        // 才开启。
        dynamicWorkflowEnabled: false,
      },
      notify: (notification) => this.messageSink?.(notification),
      requestClient: (method, params, resultSchema, options) =>
        this.requestClient(method, params, resultSchema, options),
      sessions: new Map<string, KanbanOSProtocolSessionRecord>(),
      // 交互应答登记表（broker 反向请求 × v4 resolveInteraction 命令的汇合点）。
      v4Interactions: new V4InteractionRegistry(
        resolveV4InteractionRegistryOptionsFromEnv(deps.env ?? process.env),
      ),
    };
    // v4 通道：gateway 闭包持有 context 做帧出口与命令副作用，构造完立即挂回。
    this.context.v4Gateway = createConversationV4Gateway(this.context);
    this.inputPrediction = new ConversationInputPredictionHandler({
      loadSession: createInputPredictionSessionLoader({
        sessions: this.context.sessions,
        sessionStore: resolvedDeps.sessionStore,
      }),
      logger: this.logger,
    });
    this.browserControlPort = createProtocolBrowserControlBroker(this.context);
    const sessionResidentTargetCount =
      deps.sessionResidentPoolOptions?.targetCount ?? deps.sessionResidentTargetCount;
    const sessionResidentHighWaterCount =
      deps.sessionResidentPoolOptions?.highWaterCount ??
      (sessionResidentTargetCount === undefined
        ? undefined
        : Math.max(DEFAULT_SESSION_RESIDENT_HIGH_WATER_COUNT, sessionResidentTargetCount));
    // 单 CLI resident session 池：协议 request release 主动收敛，资源 sampler 只作兜底。
    this.context.sessionResidentPool = new SessionResidentPool(
      createSessionResidentPoolHost(this.context),
      {
        ...deps.sessionResidentPoolOptions,
        // legacy target 曾同时覆盖 high/low，导致迟滞窗口塌为 0；只覆盖 low。
        // 仅配置 target 且超过默认 high 时抬升隐式 high，显式非法组合仍由 pool 拒绝。
        highWaterCount: sessionResidentHighWaterCount,
        targetCount: sessionResidentTargetCount,
      },
    );
  }

  /** 低频 sampler 兜底入口；正常收敛由每个协议 request 的 operation lease 释放触发。 */
  rebalanceResidentSessions(): void {
    this.context.sessionResidentPool?.rebalance();
  }

  /**
   * 借同一 60s 节拍做 event store 的时间兜底淘汰：
   * subagent 子 session 只有一个 turn，等不到下一个 turn_started，只能按时间清。返回淘汰条数。
   */
  pruneSessionEventStores(nowMs: number = Date.now()): number {
    let evicted = 0;
    for (const record of this.context.sessions.values()) {
      evicted += record.eventStore.pruneTransientEvents?.(nowMs) ?? 0;
    }
    return evicted;
  }

  /** 同一 60s 节拍：释放已终态、无订阅者、无 record 的 detached subagent child publisher。 */
  pruneDetachedChildPublishers(nowMs: number = Date.now()): number {
    return this.context.v4Gateway?.pruneDetachedChildPublishers(nowMs) ?? 0;
  }

  /**
   * 内存诊断计数器；完整事件统计沿用 60s 周期，不触碰 session 状态。
   * getStats 会扫描历史事件，15s 分配诊断必须跳过，避免长对话因采集增加 CPU 开销。
   */
  collectMemoryDiagnostics(options?: { includeEventStats?: boolean }): Record<string, number> {
    const counters: Record<string, number> = {
      sessions: this.context.sessions.size,
    };
    if (options?.includeEventStats !== false) {
      counters.eventRows = 0;
      counters.eventEvicted = 0;
      counters.eventTransientRetained = 0;
      for (const record of this.context.sessions.values()) {
        const stats = record.eventStore.getStats?.();
        counters.eventRows += stats?.events ?? 0;
        counters.eventEvicted += stats?.evictedEvents ?? 0;
        counters.eventTransientRetained += stats?.retainedTransient ?? 0;
      }
    }
    const v4 = this.context.v4Gateway?.collectMemoryDiagnostics();
    if (v4) {
      for (const [key, value] of Object.entries(v4)) {
        counters[`v4.${key}`] = value;
      }
    }
    return counters;
  }

  setNotificationSink(sink: (message: KanbanOSProtocolOutboundMessage) => void): void {
    this.runtimeResources.assertServing();
    this.clientDisconnectError = undefined;
    this.messageSink = sink;
  }

  disconnectClient(error: Error): void {
    this.networkCapture.setCaptureId(null);
    this.clientDisconnectError = error;
    // 连接关闭后反向请求已不可能收到响应，必须先结束 pending，
    // 否则正在物化 Session 的 handler 会阻塞 connection 的关闭流程。
    const pendingRequests = new Set(this.pendingClientRequests.values());
    for (const pending of pendingRequests) {
      this.cleanupClientRequest(pending);
      pending.reject(error);
    }
    // Bug 原因：Server Core 被 SIGKILL 后，Agent 的 stdin 虽然收到 EOF，但连接关闭
    // 只拒绝了反向请求，没有打断已经进入 Bash/工具循环的前台执行。transport 会继续
    // 等待该请求自然结束，旧 Agent 因而成为 PPID 1 的孤儿并在新 Core generation 之外
    // 继续写文件。协议 owner 消失就是本进程全部前台执行的终止边界，必须同步取消。
    for (const record of this.context.sessions.values()) {
      try {
        record.app.runtime.stopActiveForegroundExecution?.({
          reason: "KanbanOS Protocol owner disconnected",
        });
      } catch (cause) {
        this.logger?.warn("Failed to stop foreground execution after protocol disconnect", {
          errorType: cause instanceof Error ? cause.name : typeof cause,
          sessionId: record.app.sessionId,
        });
      }
      record.activeAbortController?.abort(error);
    }
    for (const controller of this.workspaceGenerateTextControllers.values()) {
      controller.abort(error);
    }
    this.workspaceGenerateTextControllers.clear();
    this.inputPrediction.dispose(error);
    for (const controller of this.pluginOperationControllers.values()) {
      controller.abort(error);
    }
    this.pluginOperationControllers.clear();
  }

  /** 进程资源关闭，不使用会删除产品会话/发布 session.removed 的 session/close。 */
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    // abort listener 可以同步重入；在通知任何 owner 前先占有同一个关闭结果。
    const shutdown = Promise.withResolvers<void>();
    this.shutdownPromise = shutdown.promise;
    const closingResources = this.runtimeResources.close();
    const closingSessions: Promise<void>[] = [];
    const error = new Error("KanbanOS Protocol runtime stopping");
    this.disconnectClient(error);
    this.messageSink = undefined;
    this.clearPostResponseMessages();
    for (const controller of this.pluginOperationControllers.values()) controller.abort(error);
    for (const controller of this.workspaceGenerateTextControllers.values())
      controller.abort(error);
    for (const record of this.context.sessions.values()) {
      record.activeAbortController?.abort(error);
      if (getSessionLifecycle(this.context).isReady(record.app.sessionId)) {
        closingSessions.push(shutdownSessionRuntime(this.context, record.app.sessionId));
        continue;
      }
      try {
        record.unsubscribe?.();
      } catch {
        this.logger?.warn("Session unsubscribe failed during protocol shutdown", {
          event: "kanbanos_protocol.session.unsubscribe.failed",
        });
      }
      // F-53: non-ready records never reach releaseSessionRecord; still drop substrate state.
      try {
        this.context.substrate?.endSession?.(record.app.sessionId);
      } catch {
        // Cleanup failure must not block shutdown.
      }
    }
    void Promise.allSettled([closingResources, ...closingSessions]).then((results) => {
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (errors.length)
        shutdown.reject(new AggregateError(errors, "Protocol runtime shutdown failed"));
      else shutdown.resolve();
    });
    return this.shutdownPromise;
  }

  /** app drain 有界结束后释放投影；即使某个 app.close 挂起也必须执行。 */
  disposeProjections(): void {
    this.context.v4Gateway?.dispose();
    // F-53: records cleared here bypass releaseSessionRecord; drop substrate state first
    // so steering tokens/ghosts cannot outlive the session (or a reused sessionId).
    for (const sessionId of this.context.sessions.keys()) {
      try {
        this.context.substrate?.endSession?.(sessionId);
      } catch {
        // Cleanup failure must not block disposal.
      }
    }
    this.context.sessions.clear();
  }

  /** 一次性取走某 request 的 post-response messages；重复 take 返回空数组。 */
  takePostResponseMessages(
    requestId: KanbanOSProtocolRequestId,
  ): KanbanOSProtocolOutboundMessage[] {
    const batch = this.takePostResponseBatch(requestId);
    batch?.commit();
    return [...(batch?.messages ?? [])];
  }

  /** production NDJSON 取完整 batch；只有全部 write 成功后才调 commit。 */
  takePostResponseBatch(
    requestId: KanbanOSProtocolRequestId,
  ): KanbanOSProtocolPostResponseBatch | null {
    const batch = this.postResponseOutbox.get(requestId) ?? null;
    this.postResponseOutbox.delete(requestId);
    return batch;
  }

  /** connection close / server dispose 时释放尚未写出的 initial frame 引用。 */
  clearPostResponseMessages(): void {
    this.postResponseOutbox.clear();
  }

  async handleMessage(
    message: KanbanOSProtocolMessage,
  ): Promise<KanbanOSProtocolError | KanbanOSProtocolResponse | undefined> {
    this.runtimeResources.assertServing();
    if (isResponse(message)) {
      this.resolveClientRequest(message.id, message.result);
      return undefined;
    }
    if (isErrorResponse(message)) {
      this.rejectClientRequest(
        message.id,
        new ProtocolRequestError(message.error.code, message.error.message, message.error.data),
      );
      return undefined;
    }
    if (isRequest(message)) {
      return await this.handleRequest(message);
    }
    if (isNotification(message)) {
      if (message.method === kanbanosProtocolMethods.processNetworkCapture) {
        const control = networkCaptureControlSchema.safeParse(message.params);
        if (control.success) this.networkCapture.setCaptureId(control.data.captureId);
        return undefined;
      }
      this.logger?.debug("KanbanOS Protocol notification ignored", {
        event: "kanbanos_protocol.notification.ignored",
        method: message.method,
        module: "bootstrap.kanbanos_protocol",
      });
    }
    return undefined;
  }

  private async handleRequest(
    request: KanbanOSProtocolRequest,
  ): Promise<KanbanOSProtocolError | KanbanOSProtocolResponse> {
    // request id 可在前一请求完成后复用；新请求不能继承未消费的旧 outbox。
    this.postResponseOutbox.delete(request.id);
    let releaseResidencyOperation: (() => void) | undefined;
    const deletionRequest =
      request.method === V4_METHODS.sessionDeletionPreview ||
      request.method === V4_METHODS.sessionDeletionPreviewBatch ||
      request.method === V4_METHODS.sessionDeletionExecute;
    const requestSessionIds = deletionRequest ? [] : collectResidencySessionIds(request.params);
    const requestCounts = (this.context.sessionRequestCounts ??= new Map<string, number>());
    // 运行态还未进入 busy 的异步请求也必须阻止删除，避免确认期间恢复与删除交错。
    for (const id of requestSessionIds) requestCounts.set(id, (requestCounts.get(id) ?? 0) + 1);
    const changesPlugins = PLUGIN_PREPARATION_MUTATION_METHODS.has(request.method);
    // 变更前仍按源元数据校验；只在完成后失效，避免一次写入反复打断并发读。
    try {
      // subscribe hydration、workspace 配置与 resume 都可能跨 await。若只看
      // session 当前状态，sampler 会在 handler 持有旧 record 时把它关闭。进程级 lease
      // 覆盖整个 request；能识别的 sessionIds 额外用于冷恢复闸门与 LRU touch。
      const lifecycleQuery = request.method === kanbanosProtocolMethods.sessionLifecycleGetState;
      const lifecycleMutation =
        request.method === kanbanosProtocolMethods.sessionLifecycleEnsureReady ||
        request.method === kanbanosProtocolMethods.sessionLifecycleStop ||
        request.method === kanbanosProtocolMethods.sessionLifecycleRestart;
      // 查询不能续期或触发回收。生命周期变更使用进程 lease，按 session 的互斥由 owner 管理。
      const sessionIds = lifecycleMutation ? [] : collectResidencySessionIds(request.params);
      if (!lifecycleQuery) {
        // 若先一步取得自动重载资格，新请求等新实例就绪才获取租约，不能在旧 Inbox 留下输入。
        for (const id of sessionIds) {
          const flight = this.context.sessionLifecycle?.idleRestartInProgress(id);
          if (flight) await flight;
        }
        releaseResidencyOperation =
          await this.context.sessionResidentPool?.acquireOperation(sessionIds);
      }
      if (!deletionRequest)
        for (const id of collectResidencySessionIds(request.params))
          await this.context.deps.sessionStore?.assertSessionNotDeleting?.(id as SessionId);
      const result = await this.dispatchRequest(request);
      return this.ok(request.id, result);
    } catch (error) {
      this.postResponseOutbox.delete(request.id);
      const protocolError = toProtocolError(error);
      return this.fail(request.id, protocolError.code, protocolError.message, protocolError.data);
    } finally {
      if (changesPlugins) {
        this.context.deps?.pluginPreparation?.invalidate();
        this.context.deps?.pluginDiscovery?.invalidate?.();
      }
      releaseResidencyOperation?.();
      for (const id of requestSessionIds) {
        const remaining = (requestCounts.get(id) ?? 1) - 1;
        if (remaining) requestCounts.set(id, remaining);
        else requestCounts.delete(id);
      }
    }
  }

  private async dispatchRequest(request: KanbanOSProtocolRequest) {
    switch (request.method) {
      // ── v4 conversation 通道（竖切，与旧 session/* 并存）──
      case V4_METHODS.connectionFlow: {
        this.requireV4Gateway().setConnectionFlowState(request.params);
        return {};
      }
      case V4_METHODS.conversationSubscribe: {
        // 同一 subscribe 方法按 topic 前缀分派：
        // sessions-index/* → 列表订阅；workspace-config/* → 配置目录订阅；否则 conversation。
        const gateway = this.requireV4Gateway();
        const topic = (request.params as { topic?: unknown } | null)?.topic;
        let dispatch;
        if (typeof topic === "string" && parseSessionsIndexTopic(topic) !== null) {
          dispatch = await gateway.subscribeSessionsIndexReserved(request.params);
        } else if (typeof topic === "string" && parseWorkspaceConfigTopic(topic) !== null) {
          dispatch = await gateway.subscribeWorkspaceConfigReserved(request.params);
        } else {
          dispatch = await gateway.subscribeReserved(request.params);
        }
        if (dispatch.initialWires.length > 0) {
          this.postResponseOutbox.set(request.id, {
            messages: dispatch.initialWires.map((wire) => ({
              method: V4_NOTIFICATIONS.conversationFrame,
              params: wire,
            })),
            commit: dispatch.commit,
          });
        }
        return { ack: dispatch.ack };
      }
      case V4_METHODS.conversationResync: {
        // same-sub recovery 与 subscribe 共用确定性 post-response outbox；公共
        // response 仍 strict ACK-only，physical recovery 只能在 ACK line 后发送。
        const dispatch = this.requireV4Gateway().resyncReserved(request.params);
        if (dispatch.initialWires.length > 0) {
          this.postResponseOutbox.set(request.id, {
            messages: dispatch.initialWires.map((wire) => ({
              method: V4_NOTIFICATIONS.conversationFrame,
              params: wire,
            })),
            commit: dispatch.commit,
          });
        }
        return { ack: dispatch.ack };
      }
      case V4_METHODS.conversationUnsubscribe: {
        // topic + subscriptionId + connectionId 精确命中唯一 publisher；禁止按裸
        // subId 对 conversation/sessions-index/workspace-config 广撒网。
        this.requireV4Gateway().unsubscribe(request.params);
        return {};
      }
      // ── 行分页 query（独立分支，便于与帧分派改动合并）──
      case V4_METHODS.conversationRowsRange:
        return await this.requireV4Gateway().rowsRange(request.params);
      // 手机输入预测：只读、无状态；同会话新请求替代旧请求。
      case V4_METHODS.conversationInputPrediction:
        return await this.inputPrediction.handle(request.params);
      case V4_METHODS.conversationPlans:
        return await this.requireV4Gateway().plans(request.params);
      case V4_METHODS.backgroundBashOutput:
        return await this.requireV4Gateway().backgroundBashOutput(request.params);
      case V4_METHODS.offPeakControl: {
        const params = offPeakControlParamsSchema.parse(request.params);
        const record = this.context.sessions.get(params.sessionId);
        // 生命周期只存在于驻留 runtime；换票不能恢复冷会话或重放原始输入。
        return offPeakControlResultSchema.parse(
          record ? await record.app.runtime.controlOffPeakExecution(params) : { accepted: false },
        );
      }
      case V4_METHODS.conversationFileChanges:
        return await this.requireV4Gateway().fileChanges(request.params);
      case V4_METHODS.conversationFileRewindPreview:
        return await this.requireV4Gateway().fileRewindPreview(request.params);
      // workflow run 事件日志分页（只读、无状态、超时重发安全；新方法天然偏斜安全）。
      case V4_METHODS.conversationWorkflowRunEvents:
        return await this.requireV4Gateway().workflowRunEvents(request.params);
      // dwf run 枚举（重启后的发现查询）。
      case V4_METHODS.conversationWorkflowRuns:
        return await this.requireV4Gateway().workflowRuns(request.params);
      // dwf 用户面产物的三个读面。同族：只读、无状态、
      // 超时重发安全；ArtifactRead 的授权在宿主端口侧，网关只校参数与分块。
      case V4_METHODS.conversationWorkflowRunArtifacts:
        return await this.requireV4Gateway().workflowRunArtifacts(request.params);
      case V4_METHODS.conversationWorkflowRunArtifactData:
        return await this.requireV4Gateway().workflowRunArtifactData(request.params);
      case V4_METHODS.conversationWorkflowRunArtifactRead:
        return await this.requireV4Gateway().workflowRunArtifactRead(request.params);
      // dwf 工作区 transcript 的两个读面。同族。
      case V4_METHODS.conversationWorkflowRunWorkspace:
        return await this.requireV4Gateway().workflowRunWorkspace(request.params);
      case V4_METHODS.conversationWorkflowRunNodeResult:
        return await this.requireV4Gateway().workflowRunNodeResult(request.params);
      // 附件只能走小 RPC transaction，禁止 full-data attachment/put 单行。
      case V4_METHODS.attachmentBegin:
        return await this.requireV4Gateway().attachmentBegin(request.params);
      case V4_METHODS.attachmentChunk:
        return await this.requireV4Gateway().attachmentChunk(request.params);
      case V4_METHODS.attachmentCommit:
        return await this.requireV4Gateway().attachmentCommit(request.params);
      case V4_METHODS.attachmentAbort:
        await this.requireV4Gateway().attachmentAbort(request.params);
        return {};
      case V4_METHODS.attachmentRead:
        return await this.requireV4Gateway().attachmentRead(request.params);
      case V4_METHODS.conversationAttachmentRead:
        return await this.requireV4Gateway().conversationAttachmentRead(request.params);
      case V4_METHODS.conversationAttachmentStat:
        return await this.requireV4Gateway().conversationAttachmentStat(request.params);
      case V4_METHODS.attachmentPreviewSource:
        return await this.requireV4Gateway().attachmentPreviewSource(request.params);
      // ── usage query（additive）：与旧 usage/stats、session/usage 同一数据访问
      // 层（usage store 聚合），仅换 v4 名字空间——不经 v4Gateway（无会话投影依赖），
      // 也不经旧 op 分派（无桥）。旧 case 保留到旧词删除（老 host 版本兼容）。──
      case V4_METHODS.usageStats:
        return await getUsageStats(this.context, request.params);
      case V4_METHODS.conversationUsage:
        return await getTaskTokenUsage(this.context, request.params);
      case V4_METHODS.conversationContextComposition:
        return await getConversationContextComposition(this.context, request.params);
      // 项目数据彻底删除：不经 v4Gateway 会话投影，直接操作本进程的 store 与会话注册表。
      case V4_METHODS.sessionDeletionPreview:
        return previewSessionDeletion(this.context, request.params);
      case V4_METHODS.sessionDeletionPreviewBatch:
        return previewSessionDeletions(this.context, request.params);
      case V4_METHODS.sessionDeletionExecute:
        return executeSessionDeletion(this.context, request.params);
      case V4_METHODS.sessionDataMeasure:
        return await measureSessionData(this.context, request.params);
      case V4_METHODS.sessionDataPurge:
        return await purgeSessionData(this.context, request.params);
      case V4_METHODS.command:
        return this.requireV4Gateway().handleCommand(request.params);
      case V4_METHODS.commandsQuery:
        return this.requireV4Gateway().queryCommands(request.params);
      case V4_METHODS.sessionsIndexReconcile:
        return this.requireV4Gateway().reconcileSessions(request.params);
      case kanbanosProtocolMethods.sessionCreate:
        return await createSession(this.context, request.params, request.trace);
      case kanbanosProtocolMethods.sessionLifecycleGetState: {
        const { sessionId } = parseParams(sessionLifecycleParamsSchema, request.params);
        return sessionLifecycleSnapshotSchema.parse(
          await getSessionLifecycle(this.context).getState(sessionId),
        );
      }
      case kanbanosProtocolMethods.sessionLifecycleStop: {
        const { sessionId } = parseParams(sessionLifecycleParamsSchema, request.params);
        await getSessionLifecycle(this.context).stop(sessionId);
        return { completed: true as const };
      }
      case kanbanosProtocolMethods.sessionLifecycleEnsureReady:
      case kanbanosProtocolMethods.sessionLifecycleRestart: {
        const { sessionId, workspace } = parseParams(
          sessionLifecycleActivationParamsSchema,
          request.params,
        );
        const lifecycle = getSessionLifecycle(this.context);
        if (request.method === kanbanosProtocolMethods.sessionLifecycleEnsureReady)
          await lifecycle.ensureReady(sessionId, workspace);
        else await lifecycle.restart(sessionId, workspace);
        return { completed: true as const };
      }
      case kanbanosProtocolMethods.sessionResume:
        return await resumeSession(this.context, request.params);
      case kanbanosProtocolMethods.sessionList:
        return await listSessions(this.context, request.params);
      case kanbanosProtocolMethods.sessionSubagents:
        return await listSessionSubagents(this.context, request.params);
      case kanbanosProtocolMethods.sessionRead:
        return await readSession(this.context, request.params);
      case kanbanosProtocolMethods.sessionMessages:
        return await readMessages(this.context, request.params);
      case kanbanosProtocolMethods.sessionEvents:
        return await readEvents(this.context, request.params);
      case kanbanosProtocolMethods.sessionSubscribe:
        return await subscribeSession(this.context, request.params);
      case kanbanosProtocolMethods.sessionSend:
        return await sendPrompt(this.context, request.params);
      case kanbanosProtocolMethods.sessionStop:
        return await stopSession(this.context, request.params);
      case kanbanosProtocolMethods.sessionCancelBackgroundTask:
        return await cancelBackgroundTask(this.context, request.params);
      case kanbanosProtocolMethods.sessionFork:
        return await forkSession(this.context, request.params);
      case kanbanosProtocolMethods.sessionCompact:
        return await compactSession(this.context, request.params);
      case kanbanosProtocolMethods.sessionGoal:
        return await goalSession(this.context, request.params);
      case kanbanosProtocolMethods.sessionSetModel:
        return await setModel(this.context, request.params);
      case kanbanosProtocolMethods.sessionSetThoughtLevel:
        return await setThoughtLevel(this.context, request.params);
      case kanbanosProtocolMethods.sessionSetMode:
        return await setMode(this.context, request.params);
      case kanbanosProtocolMethods.sessionClose:
        return await closeSession(this.context, request.params);
      case kanbanosProtocolMethods.sessionReleaseUnderDirectory:
        return await releaseSessionsUnderDirectory(this.context, request.params);
      case kanbanosProtocolMethods.workspaceReadPresentation:
        return await readWorkspacePresentation(this.context, request.params);
      case kanbanosProtocolMethods.workspaceHookTrustGrant: {
        const grantResult = await grantWorkspaceHookTrustForProtocol(request.params, {
          appVersion: this.context.deps.version,
          policyProvider: this.context.deps.workspaceHookPolicyProvider,
        });
        if (grantResult.accepted) {
          const grantedParams = kanbanosWorkspaceHookTrustGrantParamsSchema.safeParse(
            request.params,
          );
          await notifyWorkspaceHookTrustGrantSessions({
            // dispatch 层的 params 是弱类型；grant 内部已用同一 schema parse 过，这里
            // safeParse 只为取出 workspace 做匹配，失败即跳过通知（防御，正常必成功）。
            grantedWorkspace: grantedParams.success ? grantedParams.data.workspace : undefined,
            sessions: this.context.sessions,
          });
        }
        return grantResult;
      }
      case kanbanosProtocolMethods.providerUpdateAccountConfig:
        return await updateAccountProviderConfig(this.context, request.params);
      case kanbanosProtocolMethods.providerRefreshRegistry:
        return await refreshProviderRegistry(this.context, request.params);
      case kanbanosProtocolMethods.workspaceUpdateInteractionPreferences:
        return await updateInteractionPreferences(this.context, request.params);
      case kanbanosProtocolMethods.workspaceUpdateModelIoPreferences:
        return await updateModelIoPreferences(this.context, request.params);
      case kanbanosProtocolMethods.workspaceUpdateOffPeakToolPolicy:
        return await updateOffPeakToolPolicy(this.context, request.params);
      case kanbanosProtocolMethods.workspaceUpdateDynamicWorkflowPolicy:
        return await updateDynamicWorkflowPolicy(this.context, request.params);
      case kanbanosProtocolMethods.workspaceGenerateText:
        return await this.withWorkspaceGenerateTextSignal(request, (signal) =>
          generateWorkspaceText(this.context, request.params, signal),
        );
      case kanbanosProtocolMethods.workspaceCancelGenerateText:
        return this.cancelWorkspaceGenerateText(request.params);
      case kanbanosProtocolMethods.providerTestModelConnectivity:
        return await testProviderModelConnectivity(this.context, request.params);
      case kanbanosProtocolMethods.workspaceMcpTrust:
        return await setWorkspaceMcpTrust(this.context, request.params);
      case kanbanosProtocolMethods.mcpList:
        return await listMcpServers(this.context, request.params);
      case kanbanosProtocolMethods.mcpReadResource:
        return await readMcpUiResource(this.context, request.params);
      case kanbanosProtocolMethods.mcpUiOpenInstance:
        return openMcpUiInstance(this.context, request.params);
      case kanbanosProtocolMethods.mcpUiValidateInstance:
        return validateMcpUiInstance(this.context, request.params);
      case kanbanosProtocolMethods.mcpUiCloseInstance:
        return closeMcpUiInstance(this.context, request.params);
      case kanbanosProtocolMethods.mcpUiSampling:
        return sampleMcpUi(this.context, request.params);
      case kanbanosProtocolMethods.mcpUiCancelSampling:
        return cancelMcpUiSampling(this.context, request.params);
      case kanbanosProtocolMethods.mcpUiCallTool:
        return await callMcpUiTool(this.context, request.params);
      case kanbanosProtocolMethods.mcpUiCancelCall:
        return await cancelMcpUiToolCall(this.context, request.params);
      case kanbanosProtocolMethods.mcpUiReadResource:
        return await readMcpUiResourceForUi(this.context, request.params);
      case kanbanosProtocolMethods.mcpUiListResources:
        return await listMcpUiResources(this.context, request.params);
      case kanbanosProtocolMethods.mcpUiListResourceTemplates:
        return await listMcpUiResourceTemplates(this.context, request.params);
      case kanbanosProtocolMethods.mcpUiSubscribeResource:
        return await subscribeMcpUiResource(this.context, request.params);
      case kanbanosProtocolMethods.mcpUiUnsubscribeResource:
        return await unsubscribeMcpUiResource(this.context, request.params);
      case kanbanosProtocolMethods.mcpUiRegisterAppTools:
        return await registerMcpUiAppTools(this.context, request.params);
      case kanbanosProtocolMethods.mcpUiUnregisterAppTools:
        return await unregisterMcpUiAppTools(this.context, request.params);
      case kanbanosProtocolMethods.mcpUiClaimAppToolCall:
        return await claimMcpUiAppToolCall(this.context, request.params);
      case kanbanosProtocolMethods.mcpUiResolveAppToolCall:
        return await resolveMcpUiAppToolCall(this.context, request.params);
      case kanbanosProtocolMethods.toolkitSnapshot:
        return await getToolkitSnapshot(this.context, request.params);
      case kanbanosProtocolMethods.toolkitToggle:
        return await toggleToolkitTool(this.context, request.params);
      case kanbanosProtocolMethods.swarmHealth:
        return await getSwarmHealth(this.context, request.params);
      case kanbanosProtocolMethods.substrateAttachStatus:
        return await getSubstrateAttachStatus(this.context, request.params);
      case kanbanosProtocolMethods.substrateSteeringPause:
        return await pauseSubstrateSteering(this.context, request.params);
      case kanbanosProtocolMethods.substrateSteering:
        return await receiveSubstrateSteering(this.context, request.params);
      case kanbanosProtocolMethods.providerLoginCatalog:
        return await listProviderLoginCatalog(this.context, request.params);
      case kanbanosProtocolMethods.providerLoginBegin:
        return await beginProviderLogin(this.context, request.params);
      case kanbanosProtocolMethods.providerLoginPoll:
        return await pollProviderLogin(this.context, request.params);
      case kanbanosProtocolMethods.providerLoginCancel:
        return await cancelProviderLogin(this.context, request.params);
      case kanbanosProtocolMethods.providerValidate:
        return await validateProviderCredentials(this.context, request.params);
      case kanbanosProtocolMethods.museBridgeStatus:
        return await getMuseBridgeStatus(this.context, request.params);
      case kanbanosProtocolMethods.museBridgeConnect:
        return await connectMuseBridge(this.context, request.params);
      case kanbanosProtocolMethods.museBridgeVerify:
        return await verifyMuseBridge(this.context, request.params);
      case kanbanosProtocolMethods.museBridgeDisconnect:
        return await disconnectMuseBridge(this.context, request.params);
      case kanbanosProtocolMethods.pluginsList:
        return await listPlugins(this.context, request.params);
      case kanbanosProtocolMethods.pluginsReferenceCatalogWithCategory:
        return await getPluginReferenceCatalog(this.context, request.params, true);
      case kanbanosProtocolMethods.pluginsReferenceCatalog:
        return await getPluginReferenceCatalog(this.context, request.params);
      case kanbanosProtocolMethods.pluginsListUiSurfaces:
        return await listPluginUiSurfaces(this.context, request.params);
      case kanbanosProtocolMethods.skillsReferenceCatalog:
        return await getSkillReferenceCatalog(this.context, request.params);
      case kanbanosProtocolMethods.workflowsList:
        return await listSavedWorkflowsOp(this.context, request.params);
      case kanbanosProtocolMethods.workflowsGet:
        return await getSavedWorkflowOp(this.context, request.params);
      case kanbanosProtocolMethods.workflowsUpdateMeta:
        return await updateSavedWorkflowMetaOp(this.context, request.params);
      case kanbanosProtocolMethods.workflowsDelete:
        return await deleteSavedWorkflowOp(this.context, request.params);
      case kanbanosProtocolMethods.workflowsRuns:
        return await listSavedWorkflowRunsOp(this.context, request.params);
      case kanbanosProtocolMethods.workflowsMove:
        return await moveSavedWorkflowOp(this.context, request.params);
      case kanbanosProtocolMethods.workflowsSave:
        return await saveSavedWorkflowFromRunOp(this.context, request.params);
      case kanbanosProtocolMethods.workflowsForRun:
        return await findSavedWorkflowForRunOp(this.context, request.params);
      case kanbanosProtocolMethods.pluginsResolveSuggestedReference:
        return await this.withPluginOperationSignal(request, (signal) =>
          resolveSuggestedPluginReference(this.context, request.params, signal),
        );
      case kanbanosProtocolMethods.pluginsSetEnabled:
        return await this.withPluginOperationSignal(request, (signal) =>
          setPluginEnabled(this.context, request.params, signal),
        );
      case kanbanosProtocolMethods.pluginsWorkspaceTrust:
        return await setPluginWorkspaceTrust(this.context, request.params);
      case kanbanosProtocolMethods.pluginsOverview:
        return await getPluginsOverview(this.context, request.params);
      case kanbanosProtocolMethods.processChildProcesses:
        return listChildProcesses(this.context.deps.mcpTelemetry?.listProcesses() ?? []);
      case kanbanosProtocolMethods.runtimeCapabilities: {
        const params = kanbanosRuntimeCapabilitiesParamsSchema.parse(request.params ?? {});
        // 旧 Host 的严格 schema 不接收新增字段；先协商，再发布目录来源。
        this.context.sessionDirectorySourceEnabled ||=
          params.hostCapabilities?.sessionDirectorySource === true;
        this.context.sessionWorkspaceRoutingEnabled ||=
          params.hostCapabilities?.sessionWorkspaceRouting === true;
        return {
          sessionLifecycleWorkspace: true,
          sessionWorkspaceRouting: true,
          independentPlanState: true,
          highspeedCardOwner: true,
          historyFirst: true,
          pluginDiscoveryUi: true,
          sessionDirectorySource: true,
          residentRowsRange: true,
          genUiContext: true,
          // 会话 cwd 可与 workspace 不同（受管 worktree）：createSession.cwd / worktreeCreation、
          // forkAssistant.targetCwd、按 Host workspace key 冷恢复。旧 Host 的结果 schema 非 strict。
          worktreeCwd: true,
          // 认识 {kind:"extension"} 输入来源（sendText / createSession.firstInput）。旧 CLI 会拒绝或
          // 静默剥掉它，Host 据此决定能否代扩展发消息（docs/design/v2/conversation-input-source.md §7）。
          extensionInputSource: true,
          // 对话引用的 comment / agent 字段会进入模型输入（选区批注）；旧 CLI 会静默剥掉。
          conversationQuoteComment: true,
          // plugins/overview 认识 includeExtensionSummary，并按它在商店信息里带扩展摘要
          // （docs/design/v2/plugin-compat.md「Extension summary」）。
          pluginExtensionSummary: true,
        };
      }
      case kanbanosProtocolMethods.pluginsMarketplaceAdd:
        return await this.withPluginOperationSignal(request, (signal) =>
          addPluginMarketplace(this.context, request.params, signal),
        );
      case kanbanosProtocolMethods.pluginsMarketplaceRemove:
        return await removePluginMarketplace(this.context, request.params);
      case kanbanosProtocolMethods.pluginsMarketplaceUpdate:
        return await this.withPluginOperationSignal(request, (signal) =>
          updatePluginMarketplace(this.context, request.params, signal),
        );
      case kanbanosProtocolMethods.pluginsInstall:
        return await this.withPluginOperationSignal(request, (signal) =>
          installPlugin(this.context, request.params, signal),
        );
      case kanbanosProtocolMethods.pluginsCancelOperation:
        return this.cancelPluginOperation(request.params);
      case kanbanosProtocolMethods.pluginsUninstall:
        return await uninstallPlugin(this.context, request.params);
      case kanbanosProtocolMethods.pluginsUpdate:
        return await updatePlugin(this.context, request.params);
      case kanbanosProtocolMethods.pluginsRestoreBuiltin:
        return await restoreBuiltinPlugin(this.context, request.params);
      case kanbanosProtocolMethods.pluginsConfigure:
        return await configurePlugin(this.context, request.params);
      case kanbanosProtocolMethods.pluginsResetConfig:
        return await resetPluginConfig(this.context, request.params);
      case kanbanosProtocolMethods.pluginsValidate:
        return await validatePlugin(this.context, request.params);
      case kanbanosProtocolMethods.pluginsDescribe:
        return await describePlugin(this.context, request.params);
      case kanbanosProtocolMethods.pluginsReadUserOptions:
        return await readPluginUserOptions(this.context, request.params);
      case kanbanosProtocolMethods.pluginsMentionItems:
        return await getPluginMentionItems(this.context, request.params);
      case kanbanosProtocolMethods.usageStats:
        return await getUsageStats(this.context, request.params);
      case kanbanosProtocolMethods.sessionDebug:
        return querySessionDebug(this.context, request.params);
      case kanbanosProtocolMethods.sessionUsage:
        return await getTaskTokenUsage(this.context, request.params);
      default:
        throw new ProtocolRequestError(-32601, `Method not found: ${request.method}`);
    }
  }

  private requireV4Gateway() {
    if (!this.context.v4Gateway) {
      throw new ProtocolRequestError(-32603, "v4 gateway is not initialized");
    }
    return this.context.v4Gateway;
  }

  private async withPluginOperationSignal<T>(
    request: KanbanOSProtocolRequest,
    run: (signal?: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const operationId = getPluginOperationId(request.params);
    if (!operationId) return await run();

    const controller = new AbortController();
    this.pluginOperationControllers.set(operationId, controller);
    try {
      return await run(controller.signal);
    } finally {
      if (this.pluginOperationControllers.get(operationId) === controller) {
        this.pluginOperationControllers.delete(operationId);
      }
    }
  }

  private cancelPluginOperation(rawParams: unknown) {
    const params = parseParams(kanbanosPluginsCancelOperationParamsSchema, rawParams);
    const controller = this.pluginOperationControllers.get(params.operationId);
    if (!controller) return { operationId: params.operationId, cancelled: false };
    // 插件同步的可取消能力必须保留在 V4 server；仅按 operationId 中止对应链路。
    controller.abort();
    this.pluginOperationControllers.delete(params.operationId);
    return { operationId: params.operationId, cancelled: true };
  }

  private async withWorkspaceGenerateTextSignal<T>(
    request: KanbanOSProtocolRequest,
    run: (signal?: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const operationId = getOperationId(request.params);
    if (!operationId) return await run();

    if (this.workspaceGenerateTextControllers.has(operationId)) {
      // 重复 operationId 会覆盖首个请求的 AbortController，导致首个请求失去取消能力。
      // 活跃 operationId 必须保持唯一；请求结束后 finally 会释放，之后才允许复用。
      throw new ProtocolRequestError(
        -32600,
        `Workspace generate operation is already active: ${operationId}`,
      );
    }

    const controller = new AbortController();
    this.workspaceGenerateTextControllers.set(operationId, controller);
    try {
      return await run(controller.signal);
    } finally {
      if (this.workspaceGenerateTextControllers.get(operationId) === controller) {
        this.workspaceGenerateTextControllers.delete(operationId);
      }
    }
  }

  private cancelWorkspaceGenerateText(rawParams: unknown) {
    const params = parseParams(kanbanosWorkspaceCancelGenerateTextParamsSchema, rawParams);
    const controller = this.workspaceGenerateTextControllers.get(params.operationId);
    if (!controller) return { operationId: params.operationId, cancelled: false };
    controller.abort(new DOMException("Workspace model request cancelled", "AbortError"));
    this.workspaceGenerateTextControllers.delete(params.operationId);
    return { operationId: params.operationId, cancelled: true };
  }

  private ok(id: KanbanOSProtocolRequestId, result: unknown): KanbanOSProtocolResponse {
    return { id, result };
  }

  private fail(
    id: KanbanOSProtocolRequestId,
    code: number,
    message: string,
    data?: unknown,
  ): KanbanOSProtocolError {
    return { error: { code, data, message }, id };
  }

  private requestClient<T>(
    method: KanbanOSProtocolMethod,
    params: unknown,
    resultSchema: ParamsSchema<T>,
    options?: KanbanOSProtocolClientRequestOptions,
  ): Promise<T> {
    if (this.clientDisconnectError) {
      throw this.clientDisconnectError;
    }
    if (!this.messageSink) {
      throw new ProtocolRequestError(
        PROTOCOL_CLIENT_REQUEST_ERROR_CODES.noClientAttached,
        `No KanbanOS Protocol client is attached for ${method}`,
      );
    }

    return new Promise<T>((resolve, reject) => {
      let active = true;
      const pending: PendingClientRequest<T> = {
        method,
        reject,
        resolve,
        resultSchema,
        requestKeys: new Set(),
        signal: options?.signal,
      };
      const cleanup = () => {
        active = false;
        this.cleanupClientRequest(pending);
      };
      pending.abortHandler = () => {
        cleanup();
        reject(
          new ProtocolRequestError(
            PROTOCOL_CLIENT_REQUEST_ERROR_CODES.cancelled,
            `Client request cancelled: ${method}`,
          ),
        );
      };
      if (options?.signal?.aborted) {
        pending.abortHandler();
        return;
      }
      if (options?.timeoutMs !== undefined) {
        pending.timeout = setTimeout(() => {
          cleanup();
          reject(
            new ProtocolRequestError(
              PROTOCOL_CLIENT_REQUEST_ERROR_CODES.timedOut,
              `Client request timed out: ${method}`,
              {
                timeoutMs: options.timeoutMs,
              },
            ),
          );
        }, options.timeoutMs);
      }
      options?.signal?.addEventListener("abort", pending.abortHandler, { once: true });
      const sendClientRequest = () => {
        if (!active) {
          return;
        }
        const id = `server-${this.nextClientRequestId++}`;
        const key = String(id);
        pending.requestKeys.add(key);
        this.pendingClientRequests.set(key, pending as PendingClientRequest<unknown>);
        this.messageSink?.({
          id,
          method,
          params,
          ...(options?.trace ? { trace: options.trace } : {}),
        });
      };
      sendClientRequest();
      const reannounceIntervalMs =
        options?.reannounceIntervalMs !== undefined &&
        Number.isFinite(options.reannounceIntervalMs) &&
        options.reannounceIntervalMs > 0
          ? Math.floor(options.reannounceIntervalMs)
          : undefined;
      if (reannounceIntervalMs !== undefined) {
        let nextReannounceIntervalMs = reannounceIntervalMs;
        const scheduleReannounce = () => {
          pending.reannounceTimer = setTimeout(() => {
            if (!active) {
              return;
            }
            sendClientRequest();
            nextReannounceIntervalMs = Math.min(
              nextReannounceIntervalMs * 2,
              MAX_CLIENT_REQUEST_REANNOUNCE_INTERVAL_MS,
            );
            scheduleReannounce();
          }, nextReannounceIntervalMs);
        };
        scheduleReannounce();
      }
    });
  }

  private resolveClientRequest(id: KanbanOSProtocolRequestId, result: unknown): void {
    const key = String(id);
    const pending = this.pendingClientRequests.get(key);
    if (!pending) {
      return;
    }
    this.cleanupClientRequest(pending);
    try {
      pending.resolve(pending.resultSchema.parse(result));
    } catch (error) {
      pending.reject(
        error instanceof Error ? error : new Error(`Invalid response: ${pending.method}`),
      );
    }
  }

  private rejectClientRequest(id: KanbanOSProtocolRequestId, error: Error): void {
    const key = String(id);
    const pending = this.pendingClientRequests.get(key);
    if (!pending) {
      return;
    }
    this.cleanupClientRequest(pending);
    pending.reject(error);
  }

  private cleanupClientRequest<T>(pending: PendingClientRequest<T>): void {
    if (pending.timeout) {
      clearTimeout(pending.timeout);
    }
    if (pending.reannounceTimer) {
      clearTimeout(pending.reannounceTimer);
    }
    if (pending.abortHandler) {
      pending.signal?.removeEventListener("abort", pending.abortHandler);
    }
    for (const requestKey of pending.requestKeys) {
      this.pendingClientRequests.delete(requestKey);
    }
    pending.requestKeys.clear();
  }
}
