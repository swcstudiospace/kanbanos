// 五个内置工具的状态快照与开关（specs/five-tools-boot-runtime.md）。
// 工具 id 就是内置 connector id，状态唯一来源是 ConnectorBootHandle 的快照；这里只做映射与严格校验，
// 不持有状态、不持久化（持久化归 Host 偏好，Host 启动时用 toolkit/toggle 重放）。
import {
  isProvablyLiveSubstrateMcpEntry,
  SubstrateUnknownSessionError,
  toolkitEntriesFromSnapshot,
  type ConnectorId,
  type ConnectorSnapshot,
  type ToolkitToolEntry,
} from "@kanbanos/connectors";
import type { TurnSteeringPort } from "@kanbanos/core";
import { entryUrls, isSubstrateBearerEntry, urlTargets7410, urlTargetsLoopback7410 } from "@kanbanos/shared/substrate-mcp-entry";
import {
  kanbanosProtocolEmptyResultSchema,
  kanbanosProtocolErrorCodes,
  kanbanosProtocolMethods,
  kanbanosSteeringPauseParamsSchema,
  kanbanosSteeringPauseResultSchema,
  kanbanosSteeringDrainResultSchema,
  kanbanosSteeringReleaseResultSchema,
  kanbanosSubstrateAttachStatusParamsSchema,
  kanbanosSubstrateAttachStatusResultSchema,
  kanbanosSubstrateSessionBindingParamsSchema,
  type KanbanOSSubstrateSessionBindingParams,
  kanbanosToolkitSnapshotParamsSchema,
  kanbanosToolkitSnapshotSchema,
  kanbanosToolkitToggleParamsSchema,
  kanbanosToolkitToggleResultSchema,
  type KanbanOSSteeringPauseResult,
  type KanbanOSSubstrateAttachStatus,
  type KanbanOSSubstrateAttachStatusResult,
  type KanbanOSToolkitSnapshot,
  type KanbanOSToolkitToggleResult,
} from "@kanbanos/shared";
import {
  parseParams,
  ProtocolRequestError,
  type KanbanOSProtocolSubstratePort,
  type KanbanOSProtocolAgentServerContext,
} from "./server-types.js";
import { abortMcpUiToolCallsForSession, clearMcpUiAppToolsForSession } from "./mcp-ui/index.js";

export async function getToolkitSnapshot(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<KanbanOSToolkitSnapshot> {
  parseParams(kanbanosToolkitSnapshotParamsSchema, rawParams);
  const now = new Date();
  const snapshot = await context.toolkit?.snapshot();
  return kanbanosToolkitSnapshotSchema.parse({
    tools: toolkitEntries(context, snapshot, now),
    generatedAt: now.toISOString(),
  });
}

/**
 * 根因：connector 探测只看检出与运行时，Substrate 没有任何凭据时快照仍报 `ready`，
 * 用户看不出会话根本接不上。可用但无凭据 → `unavailable(credentials-missing)`。
 */
function toolkitEntries(
  context: KanbanOSProtocolAgentServerContext,
  snapshot: ConnectorSnapshot | undefined,
  now: Date,
): Record<ConnectorId, ToolkitToolEntry> {
  const entries = toolkitEntriesFromSnapshot(snapshot, now);
  if (entries.substrate.status.state !== "ready" || context.substrate?.hasCredential?.() !== false) {
    return entries;
  }
  return {
    ...entries,
    substrate: {
      ...entries.substrate,
      status: { state: "unavailable", reason: "credentials-missing" },
    },
  };
}

/**
 * `substrate/attachStatus`：注册表快照只读（规格 U3b）。没有 substrate 端口（嵌入/测试装配）
 * 时返回空快照，与 toolkit/snapshot 缺席端口时返回 not-bundled 条目的诚实降级一致。
 */
export async function getSubstrateAttachStatus(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<KanbanOSSubstrateAttachStatusResult> {
  const params = parseParams(kanbanosSubstrateAttachStatusParamsSchema, rawParams);
  return kanbanosSubstrateAttachStatusResultSchema.parse({
    sessions: context.substrate?.attachStatus(params.sessionId) ?? [],
  });
}

/**
 * `substrate/steeringPause`：未知会话是 typed unknown-session 协议错误（data.code 供 UI 本地化），
 * 注册表不为其新建状态；没有 substrate 端口时按 museBridge/* 的惯例拒绝并说明未配置。
 */
export async function pauseSubstrateSteering(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<KanbanOSSteeringPauseResult> {
  const params = parseParams(kanbanosSteeringPauseParamsSchema, rawParams);
  if (context.substrate === undefined) {
    throw new ProtocolRequestError(-32023, "Substrate session registry is not configured in this process");
  }
  try {
    return kanbanosSteeringPauseResultSchema.parse(
      context.substrate.steeringPause(params.sessionId, params.paused),
    );
  } catch (error) {
    if (error instanceof SubstrateUnknownSessionError) {
      throw new ProtocolRequestError(
        kanbanosProtocolErrorCodes.sessionUnavailable,
        `Unknown substrate session: ${params.sessionId}`,
        { code: "unknown-session", reason: error.reason },
      );
    }
    throw error;
  }
}

/** `substrate/sessionBinding`：应答不等 MCP 重装配；参数含密钥，不记录。 */
export async function bindSubstrateSession(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<Record<string, never>> {
  context.substrate?.bind?.(parseParams(kanbanosSubstrateSessionBindingParamsSchema, rawParams));
  return {};
}

/**
 * F-2/F-1: throw (tagged `provablyLive`) only when the built-in 7410 substrate
 * entry is provably still live in `app` after a revocation reload. Shared by
 * toolkit toggle-off and server `refreshSessionMcpTrust`.
 */
/**
 * Revocation live check (F-4): callers look the entry up under the
 * `substrate` key after a revocation reload, so revocation must be *proved*.
 * True for entries provably targeting 7410/bearing SUBSTRATE_TOKEN, and —
 * fail closed — for the real URL-less `listMcpServers()` projection
 * ({status:'connected',transport:'http',toolCount}) while it reports a live
 * status: no URL proves a distinct target, so a still-connected entry cannot
 * be distinguished from a successful revocation and must trigger retry/evict
 * instead of reporting success. URL-less entries with no live status, and
 * terminal statuses, prove unreachable and return false.
 */
type SubstrateLiveEnv = Record<string, string | undefined>;

/** F-2/F-35: live-check is fail-closed revocation proof — union hostEnv
 * and process.env token values/aliases so a renamed entry bearing only
 * the process.env token (hostEnv supplied rotated/absent) still counts. */
function substrateLiveTokenOpts(hostEnv?: SubstrateLiveEnv): { tokenValues: string[]; envVarValues: Record<string, string | undefined> } {
  // Fail-closed revocation proof: union hostEnv and process.env token
  // values/aliases, so a renamed distinct-URL entry bearing only a
  // process.env token literal or alias still counts live — matching the
  // canonical distinct-URL bearer verdict used at config level.
  const host = hostEnv ?? process.env;
  const tokenValues = [...new Set([host["SUBSTRATE_TOKEN"], process.env["SUBSTRATE_TOKEN"]].filter((v): v is string => typeof v === "string" && v !== ""))];
  const envVarValues: Record<string, string | undefined> = { ...process.env, ...host };
  // A token-valued alias must survive a same-name override in the other
  // channel (the merged record can only hold one value per name).
  for (const source of [process.env, host]) {
    for (const [k, v] of Object.entries(source)) if (v !== undefined && tokenValues.includes(v)) envVarValues[k] = v;
  }
  return { tokenValues, envVarValues };
}

export function isLiveSubstrateMcpEntryStillPresent(entry: unknown, hostEnv?: SubstrateLiveEnv): boolean {
  if (typeof entry === "string") {
    const s = entry.replace(/\u0000/g, "");
    return urlTargets7410(s) || isSubstrateBearerEntry(s, substrateLiveTokenOpts(hostEnv)); // F-3: any-host 7410
  }
  if (isProvablyLiveSubstrateMcpEntry(entry, substrateLiveTokenOpts(hostEnv))) return true;
  if (entry === null || typeof entry !== "object") return false;
  const rec = entry as Record<string, unknown>;
  // A supplied URL that is not provably 7410/bearer proves a distinct target.
  const conn = rec["connection"];
  const connRec = conn !== null && typeof conn === "object" && !Array.isArray(conn) ? (conn as Record<string, unknown>) : undefined;
  if (entryUrls(rec).length > 0) return false; // F-3: canonical walk includes nested connection.connection URLs — a distinct URL there proves a distinct target, not still-live
  // Fail closed (revocation proof, not the canonical provably-live predicate):
  // a URL-less connected/connecting projection over an explicit remote
  // transport may still be the pooled 7410 connection during reconcile lag,
  // so revocation is not proved until the projection is absent/terminal.
  const status = typeof rec["status"] === "string" ? rec["status"].trim().toLowerCase() : undefined;
  if (status !== "connected" && status !== "connecting") return false;
  const transport = [rec["type"], rec["transport"], connRec?.["type"], connRec?.["transport"]].find(
    (v): v is string => typeof v === "string" && v.trim() !== "",
  )?.trim().toLowerCase();
  return transport !== undefined && ["http", "https", "sse", "ws", "wss", "websocket", "streamable-http", "streamable_http", "streamablehttp"].includes(transport);
}

/**
 * F-4: names of live substrate entries in a listMcpServers() map. Real
 * projections carry no URL/bearer ({status:'connected',transport:'http',
 * toolCount}), so under the canonical `substrate` key the fail-closed
 * `isLiveSubstrateMcpEntryStillPresent` verdict alone counts — requiring
 * 7410/bearer evidence there would report revocation while the pooled
 * 7410 connection may still be live. Under any other key a URL-less
 * projection proves nothing about its target, so only provable
 * 7410-targeting or SUBSTRATE_TOKEN-bearing entries count — an unrelated
 * connected HTTP server must not fail revocation/evict the session.
 */
function has7410OrSubstrateBearer(entry: unknown, hostEnv?: SubstrateLiveEnv, seen = new Set<object>()): boolean {
  // F-11/F-35: canonical bearer check first (literal host- or process-channel
  // token via unioned env opts; string/callable included).
  if (isSubstrateBearerEntry(entry, substrateLiveTokenOpts(hostEnv))) return true;
  if (typeof entry === "string") {
    const s = entry.replace(/\u0000/g, "");
    return urlTargets7410(s) || isSubstrateBearerEntry(s, substrateLiveTokenOpts(hostEnv)); // F-3: any-host 7410
  }
  // Limited to canonical fields: URL fields (top-level + connection.*)
  // targeting loopback 7410, credential-subtree substrate_token, and
  // $SUBSTRATE_TOKEN expansions anywhere. Bare prose/args mentions excluded.
  if (entry === null || (typeof entry !== "object" && typeof entry !== "function")) return false;
  const rec = entry as Record<string, unknown>;
  // F-1: canonical entryUrls walk (top-level + nested connection.connection
  // chains), matching isLiveSubstrateMcpEntryStillPresent/isProvablyLive —
  // a renamed {connection:{connection:{url:7410}}} entry must count here too.
  const urls = entryUrls(rec);
  // F-4: canonical loopback-7410 predicate (shared substrate-mcp-entry) —
  // no local re-parse, so mapped-IPv6/trailing-dot handling cannot drift
  // from isProvablyLiveSubstrateMcpEntry.
  if (urls.some(urlTargets7410)) return true; // F-3: any-host 7410 (config evicts it; live check must agree)
  const CRED_KEY_RE = /(?:bearer|auth|token|credential|secret|api[-_]?key|password|^env$|^headers$)/i;
  const visit = (value: unknown, credential: boolean, visited: Set<object>): boolean => {
    if (typeof value === "string") return /\$\{?SUBSTRATE_TOKEN(?![A-Za-z0-9_])/i.test(value) || (credential && /substrate_token/i.test(value));
    if (value === null || (typeof value !== "object" && typeof value !== "function") || visited.has(value as object)) return false;
    visited.add(value);
    try {
      if (Array.isArray(value)) return value.some((item) => visit(item, credential, visited));
      return Reflect.ownKeys(value).some((k) => {
        if (typeof value === "function" && (k === "arguments" || k === "caller")) return false;
        const cred = credential || (typeof k === "string" && CRED_KEY_RE.test(k));
        if (cred && typeof k === "string" && /substrate_token/i.test(k)) return true;
        let val: unknown;
        const fd = Object.getOwnPropertyDescriptor(value, k);
        if (fd !== undefined && !("value" in fd)) return true; // F-9: accessor — fail closed without invoking
        try { val = fd !== undefined && "value" in fd ? fd.value : (value as Record<PropertyKey, unknown>)[k]; } catch { return true; }
        return visit(val, cred, visited);
      });
    } finally { visited.delete(value); }
  };
  return visit(entry, false, seen);
}
export function liveSubstrateMcpEntryNames(live: unknown, hostEnv?: SubstrateLiveEnv): string[] {
  if (live === null || typeof live !== "object" || Array.isArray(live)) return [];
  // F-19/F-4: a URL-less connected projection under `substrate` may be a legitimate
  // user-defined substrate-named server (kept by config removal) — counting it
  // live solely by key evicted every session. Require provable 7410/bearer
  // evidence for every key; a URL-less projection has none.
  return Object.entries(live as Record<string, unknown>)
    // URL-less clause only under the canonical `substrate` key: under any
    // other key a {connected,http} projection proves no substrate target
    // (an unrelated HTTP server has the same shape), so require provable
    // 7410/bearer evidence there instead of evicting on any-key shape.
    .filter(([name, entry]) => name === "substrate"
      ? isLiveSubstrateMcpEntryStillPresent(entry, hostEnv)
      : isLiveSubstrateMcpEntryStillPresent(entry, hostEnv) && has7410OrSubstrateBearer(entry, hostEnv))
    .map(([name]) => name);
}

/** Per-entry provable verdict for the trusted path: 7410/bearer evidence
 * only — a URL-less projection proves no target under any key, including
 * `substrate` (a legitimate user-defined `substrate` server at a distinct
 * URL has exactly that projection and must not fail trusted verification
 * or be disconnected as built-in). */
function isProvablyLiveSubstrateEntry(entry: unknown, hostEnv?: SubstrateLiveEnv, _name?: string): boolean {
  // F-2: trusted verification counts ONLY provable loopback-7410 evidence
  // (hasProvablyLiveSubstrateMcpEntry's documented contract). A bearer-
  // bearing entry at a distinct URL is a legitimate user-defined server —
  // scrub/revocation treat it as built-in, but trusted verification must
  // not disconnect it or fail on it. URL-less projections likewise prove
  // no target (revocation-only clause).
  try {
    // F-1/F-2: trusted path counts any-host 7410 AND bearer-bearing entries (matching canonical provably-live/config eviction) — a distinct-URL bearer entry is disconnected here, not silently left live.
    if (typeof entry === "string") { const s = entry.replace(/\u0000/g, ""); return urlTargets7410(s) || (!/:\/\//.test(s) && isSubstrateBearerEntry(s, substrateLiveTokenOpts(hostEnv))); }
    // F-1: callable entries carry url/status like records (canonical predicates include them) — never skip before the URL/bearer check.
    if (entry === null || (typeof entry !== "object" && typeof entry !== "function")) return false;
    const rec = entry as Record<string, unknown>;
    const status = typeof rec["status"] === "string" ? rec["status"].trim().toLowerCase() : undefined;
    if (status !== undefined && status !== "connected" && status !== "connecting") return false;
    const urls = entryUrls(rec);
    if (urls.some(urlTargets7410)) return true;
    // A distinct (non-7410) URL proves a distinct target: a bearer there
    // is a legitimate user server (config scrub kept it) and must not be
    // disconnected on the trusted path. Bearer evidence counts only
    // URL-less, where no distinct target is proved.
    if (urls.length > 0) return false;
    return isSubstrateBearerEntry(rec, substrateLiveTokenOpts(hostEnv));
  } catch { return true; } // F-39: unreadable entry fail-closes to still-live
}

export function provablyLiveSubstrateMcpEntryNames(live: unknown, hostEnv?: SubstrateLiveEnv): string[] {
  if (live === null || typeof live !== "object" || Array.isArray(live)) return [];
  return Object.entries(live as Record<string, unknown>)
    .filter(([name, entry]) => isProvablyLiveSubstrateEntry(entry, hostEnv, name))
    .map(([name]) => name);
}

export function hasLiveSubstrateMcpEntry(live: unknown, hostEnv?: SubstrateLiveEnv): boolean {
  return liveSubstrateMcpEntryNames(live, hostEnv).length > 0;
}

/** Trusted verification counts only provable 7410/bearer evidence:
 * a URL-less connected/connecting projection proves no target under any
 * key, including `substrate` (a legitimate user-defined substrate server
 * at a distinct URL has exactly that projection). The fail-closed
 * URL-less clause applies only on the revocation path. */
export function hasProvablyLiveSubstrateMcpEntry(live: unknown, hostEnv?: SubstrateLiveEnv): boolean {
  if (live === null || typeof live !== "object" || Array.isArray(live)) return false;
  // Delegate to the same predicate as provablyLiveSubstrateMcpEntryNames by
  // construction: loopback-7410 only (no bearer, no URL-less clause).
  return Object.entries(live as Record<string, unknown>).some(([name, entry]) => isProvablyLiveSubstrateEntry(entry, hostEnv, name));
}

export async function toggleToolkitTool(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<KanbanOSToolkitToggleResult> {
  const params = parseParams(kanbanosToolkitToggleParamsSchema, rawParams);
  const snapshot = await context.toolkit?.toggle(params.tool, params.enabled, params.source);
  const entry = toolkitEntries(context, snapshot, new Date())[params.tool];
  context.logger?.info("Toolkit tool toggled", {
    enabled: params.enabled,
    event: "kanbanos_protocol.toolkit.toggle",
    module: "bootstrap.kanbanos_protocol",
    source: params.source,
    state: entry.status.state,
    tool: params.tool,
  });
  // F-23: toggling Substrate off must revoke the token-bearing MCP entry from
  // already-live sessions now, not only on a future re-prepare.
  // F-36: a failed reload must surface, not be swallowed — the token-bearing entry may
  // still be live while the UI reports disabled. Verify via allSettled and fail `applied`.
  let revocationFailed = false;
  if (params.tool === "substrate" && !params.enabled) {
    const results = await Promise.allSettled(
      [...context.sessions.entries()].map(async ([sessionId, record]) => {
        // F-65: identity guard BEFORE any side effect on the snapshotted
        // record — a session released/reused after the entries snapshot must
        // not have reload/list executed against its old app. Re-checked
        // after every await below before the next side effect.
        if (context.sessions.get(sessionId) !== record) return;
        // F-7: capture the epoch for THIS snapshotted record before any await;
        // re-reading it at eviction time could bind a reused sessionId's epoch.
        const capturedEpoch = context.substrate?.substrateEpoch?.(sessionId);
        // F-2: a re-enabled session republishes `attaching` (trusted=false)
        // without bumping the epoch, so epoch+verified checks alone cannot
        // tell a pending re-attach from a still-revoked session — defer
        // eviction while attaching (or a re-verify is in flight) instead of
        // destroying the session a lagging live projection still shows.
        const isAttachingNow = (): boolean => {
          try {
            if (context.substrate?.isReverifyInFlight?.(sessionId) === true) return true;
            const sub = context.substrate;
            if (typeof sub?.attachStatus !== "function") return false;
            const statuses = sub.attachStatus(sessionId) ?? [];
            if (statuses.some((s) => s.state === "attaching")) return true;
            // F-9 (round2): a stale `attached` projection (registry not yet republished after toggle-on, epoch unchanged) with no fresh verified attach is also a pending re-attach — defer late eviction instead of destroying the re-enabled session.
            return statuses.some((s) => s.state === "attached") && context.substrate?.hasVerifiedAttach?.(sessionId) !== true;
          } catch { return false; }
        };
        // F-2: bound every app-operation await (reload/list/close) so a hung
        // app cannot hang the toggle RPC indefinitely; reload mirrors the
        // 25s bound in refreshSessionMcpTrust, timeouts surface as transient
        // (non-provablyLive) failures via the catch below.
        // F-25: a timed-out op is not cancelled — its late settlement is
        // observed via onLate so a late-completing reload that reconnects
        // the substrate entry triggers re-verification/eviction instead of
        // leaving the token-bearing entry live unobserved.
        // op 不再接受额外的 `| undefined`：旧签名下 race 结果为 `T | undefined`，与返回类型 Promise<T> 不符；需要 undefined 的调用方（如 close?.()）由 T 自身承载。
        // boundedApp 是本函数内的局部闭包，全部调用点都在下方，T 由 op 推断（close?.() 推断为含 undefined 的类型），不影响外部契约。
        const boundedApp = async <T>(op: () => Promise<T> | T, ms: number, label: string, onLate?: (value: T) => void): Promise<T> => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          let timedOut = false;
          const raw = Promise.resolve().then(op);
          raw.then((v) => { if (timedOut) { try { onLate?.(v); } catch { /* late watcher isolated */ } } }, () => { /* late failure: nothing to observe */ });
          try {
            return await Promise.race([
              raw,
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => { timedOut = true; reject(new Error(`substrate revocation ${label} timed out`)); }, ms);
                timer.unref?.();
              }),
            ]);
          } finally { if (timer !== undefined) clearTimeout(timer); }
        };
        const boundedClose = async (): Promise<void> => {
          try { await boundedApp(() => record.app.close?.(), 5_000, "close timed out"); } catch { /* eviction continues */ }
        };
        // F-25: late-settlement watcher — re-verify and evict if the entry
        // is (again) provably live, under the same identity/epoch guards.
        const evictLateIfLive = async (): Promise<void> => {
          if (context.sessions.get(sessionId) !== record) return;
          if (context.substrate?.substrateEpoch?.(sessionId) !== capturedEpoch) return;
          let live: unknown;
          try {
            if (typeof record.app.listMcpServers !== "function") return;
            live = await boundedApp(() => record.app.listMcpServers!(), 5_000, "listMcpServers timed out");
          } catch { return; }
          if (context.sessions.get(sessionId) !== record) return;
          if (context.substrate?.substrateEpoch?.(sessionId) !== capturedEpoch) return;
          if (!hasLiveSubstrateMcpEntry(live, context.deps?.env)) return; // F-35: union host+process tokens
          // F-4: a late reload settling after toggle-on re-enabled substrate and
          // legitimately re-merged the entry (verified attach fresh again) must
          // not evict the now-trusted session.
          if (context.substrate?.hasVerifiedAttach?.(sessionId) === true) return;
          if (isAttachingNow()) return; // F-2: pending re-attach — defer to it, do not end the session
          if (context.sessions.get(sessionId) !== record || context.substrate?.substrateEpoch?.(sessionId) !== capturedEpoch || context.substrate?.hasVerifiedAttach?.(sessionId) === true || isAttachingNow()) return; // F-12: synchronous final recheck immediately before endSession/delete (no await since list)
          try { capturedEpoch === undefined ? context.substrate?.endSession?.(sessionId) : context.substrate?.endSession?.(sessionId, capturedEpoch); } catch { /* continues */ }
          context.sessions.delete(sessionId);
          try { abortMcpUiToolCallsForSession(sessionId); clearMcpUiAppToolsForSession(context, sessionId); } catch { /* continues */ }
          // F-4: mirror the main eviction — release+finish the gateway
          // projection so no state keyed by sessionId survives reuse.
          const lateReused = (): boolean => {
            const c = context.sessions.get(sessionId);
            if (c !== undefined) return c !== record;
            const nowEpoch = context.substrate?.substrateEpoch?.(sessionId);
            return nowEpoch !== undefined && nowEpoch !== capturedEpoch;
          };
          const boundedLateGateway = async (op: () => Promise<unknown> | undefined): Promise<void> => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                Promise.resolve().then(op),
                new Promise<never>((_resolve, reject) => {
                  timer = setTimeout(() => reject(new Error("substrate revocation gateway release timed out")), 5_000);
                  timer.unref?.();
                }),
              ]);
            } catch { /* eviction continues */ } finally {
              if (timer !== undefined) clearTimeout(timer);
            }
          };
          try { if (!lateReused()) await boundedLateGateway(() => (lateReused() ? undefined : context.v4Gateway?.releaseSessionProjection(sessionId))); } catch { /* continues */ }
          try { if (!lateReused()) await boundedLateGateway(() => (lateReused() ? undefined : context.v4Gateway?.finishSessionRelease(sessionId))); } catch { /* continues */ }
          await boundedClose();
        };
        try {
          if (record.app.reloadWorkspaceMcpTrust === undefined) {
            throw new Error("reloadWorkspaceMcpTrust unavailable; cannot verify substrate eviction");
          }
          await boundedApp(() => record.app.reloadWorkspaceMcpTrust!(), 25_000, "reloadWorkspaceMcpTrust timed out", () => { void evictLateIfLive().catch(() => { /* late eviction isolated */ }); });
          // F-11: reuse during the await is a revocation failure, not silent success.
          if (context.sessions.get(sessionId) !== record) throw Object.assign(new Error("substrate session reused during reload; revocation unproven"), { provablyLive: true as const });
          if (typeof record.app.listMcpServers !== "function") {
            throw new Error("listMcpServers unavailable; cannot verify substrate eviction");
          }
          const live = await boundedApp(() => record.app.listMcpServers!(), 5_000, "listMcpServers timed out", (lateLive) => { if (hasLiveSubstrateMcpEntry(lateLive, context.deps?.env)) void evictLateIfLive().catch(() => { /* late eviction isolated */ }); }); // F-35
          if (context.sessions.get(sessionId) !== record) throw Object.assign(new Error("substrate session reused during list; revocation unproven"), { provablyLive: true as const }); // F-11
          // F-4: scan every key — a renamed 7410/token-bearing entry is live too.
          if (hasLiveSubstrateMcpEntry(live, context.deps?.env)) { // F-35: union host+process tokens
            throw Object.assign(new Error("substrate MCP entry still live after toggle-off reload"), {
              provablyLive: true as const,
            });
          }
        } catch (error) {
          // F-7: transient verification failures (reload/list unavailable or throwing)
          // report applied=false via allSettled but must NOT evict/destroy the session.
          // Only a provably-still-live built-in entry (tagged above) evicts.
          if (!(error instanceof Error) || (error as { provablyLive?: boolean }).provablyLive !== true) {
            // F-8: transient reload/list failures must NOT evict/destroy the
            // session (a flaky listMcpServers is recoverable data loss).
            // Report applied=false only; the next toggle/refresh re-verifies.
            throw error;
          }
          // F-76/F-2: deregister substrate and drop the record synchronously
          // (single delete) before any await, mirroring server
          // evictSessionForFailedMcpRevocation — a hanging gateway release must
          // not leave the token/attach live, and a reused sessionId must not be
          // destroyed by a late endSession/delete.
          if (context.sessions.get(sessionId) !== record) {
            await boundedClose();
            throw error;
          }
          // F-2: mirror evictLateIfLive — a session toggled back on and
          // freshly verified during the awaited reload/list must not be
          // evicted. Recheck epoch/verified-attach synchronously before
          // endSession/delete/close (no await between check and delete).
          if (context.substrate?.substrateEpoch?.(sessionId) !== capturedEpoch) throw error;
          if (context.substrate?.hasVerifiedAttach?.(sessionId) === true) throw error;
          if (isAttachingNow()) throw error; // F-2: re-enabled and re-attaching — report failure without evicting
          // F-9: pass the epoch captured for THIS record so a late cleanup
          // cannot delete a reused sessionId's substrate markers.
          const epoch = capturedEpoch;
          try { epoch === undefined ? context.substrate?.endSession?.(sessionId) : context.substrate?.endSession?.(sessionId, epoch); } catch { /* eviction continues */ }
          context.sessions.delete(sessionId);
          try {
            abortMcpUiToolCallsForSession(sessionId);
            clearMcpUiAppToolsForSession(context, sessionId);
          } catch { /* eviction continues */ }
          // F-5: mirror server evictSessionForFailedMcpRevocation/releaseSessionRecord —
          // release+finish the gateway projection so no residue survives reuse.
          // F-3: identity re-check before each awaited gateway call so a
          // sessionId reused during a prior await is never released/finished.
          const reused = () => {
            const c = context.sessions.get(sessionId);
            if (c !== undefined) return c !== record;
            // F-7: absent from the map is also reuse if a new substrate epoch
            // for this id exists (re-attached before insertion into sessions).
            const nowEpoch = context.substrate?.substrateEpoch?.(sessionId);
            return nowEpoch !== undefined && nowEpoch !== capturedEpoch;
          };
          // F-6: bound gateway awaits (mirrors server evictSessionForFailedMcpRevocation)
          // so a hanging release cannot wedge toggle-off eviction indefinitely.
          const boundedGateway = async (op: () => Promise<unknown> | undefined): Promise<void> => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                Promise.resolve().then(op),
                new Promise<never>((_resolve, reject) => {
                  timer = setTimeout(() => reject(new Error("substrate revocation gateway release timed out")), 5_000);
                  timer.unref?.();
                }),
              ]);
            } catch { /* eviction continues */ } finally {
              if (timer !== undefined) clearTimeout(timer);
            }
          };
          // F-6: re-check identity synchronously inside the gateway op (check-and-invoke atomic in the same tick), closing the microtask gap between the reused() check and the awaited call during which the id may be reused.
          if (!reused()) await boundedGateway(() => (reused() ? undefined : context.v4Gateway?.releaseSessionProjection(sessionId)));
          if (!reused()) await boundedGateway(() => (reused() ? undefined : context.v4Gateway?.finishSessionRelease(sessionId)));
          await boundedClose();
          throw error;
        }
      }),
    );
    revocationFailed = results.some((result) => result.status === "rejected");
    if (revocationFailed) {
      context.logger?.warn("Substrate MCP revocation refresh failed; affected sessions evicted", {
        event: "kanbanos_protocol.substrate.revoke_failed",
        module: "bootstrap.kanbanos_protocol",
      });
    }
  }
  // 没有 toolkit 端口（嵌入/测试，或 connectors 根无法解析）时开关没有落地。
  const applied =
    !revocationFailed &&
    context.toolkit !== undefined &&
    snapshot !== undefined &&
    (entry.status.state === "disabled") === !params.enabled;
  return kanbanosToolkitToggleResultSchema.parse({ applied, entry });
}

const SUBSTRATE_REFRESH_ATTEMPTS = 5;
/** steering 不能挡住提交：Host 不应答时本轮不带 steering。 */
const STEERING_REQUEST_TIMEOUT_MS = 5_000;

export interface MainSubstrateBindingOptions {
  notify(params: { sessionId: string; event: "start" | "end" }): void;
  /** Re-prepares the session's MCP config after its entry appeared or was withdrawn. */
  refresh(sessionId: string): Promise<void>;
  hasCredential: boolean;
  requestHost: KanbanOSProtocolAgentServerContext["requestClient"];
  warn(message: string, meta: Record<string, unknown>): void;
}

/**
 * CLI side of the Main-owned Substrate attach (specs/phoenix-supervision.md §7): this process only
 * reports session start/end and mirrors the bindings the Host pushes. Attach state, attestation and
 * every secret stay in Main and the session's client process.
 */
export function createMainSubstrateBinding(options: MainSubstrateBindingOptions) {
  const sessions = new Map<string, KanbanOSSubstrateSessionBindingParams["proxy"]>();

  /** The session may still be under construction when its first binding arrives. */
  const refresh = async (sessionId: string): Promise<void> => {
    for (let attempt = 1; sessions.has(sessionId); attempt += 1) {
      try {
        await options.refresh(sessionId);
        return;
      } catch (error) {
        if (attempt === SUBSTRATE_REFRESH_ATTEMPTS) {
          options.warn("Substrate session MCP refresh failed", {
            event: "kanbanos_protocol.substrate.mcp_trust_refresh_failed",
            sessionId,
            errorType: error instanceof Error ? error.name : typeof error,
          });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)).unref());
      }
    }
  };

  const queued = new Map<string, Promise<void>>();

  const statusOf = (sessionId: string): KanbanOSSubstrateAttachStatus => {
    const bound = sessions.get(sessionId);
    return bound
      ? { sessionId, state: "attached", agentId: bound.agentId, steeringPaused: false }
      : { sessionId, state: "attaching", steeringPaused: false };
  };

  const port: KanbanOSProtocolSubstratePort = {
    attachStatus: (sessionId) =>
      sessionId === undefined
        ? [...sessions.keys()].map(statusOf)
        : sessions.has(sessionId)
          ? [statusOf(sessionId)]
          : [],
    hasCredential: () => options.hasCredential,
    hasVerifiedAttach: (sessionId) => sessions.get(sessionId) !== undefined,
    steeringPause: (sessionId) => {
      // 暂停归 Main 注册表；Host 不会把它路由到这里。
      throw new SubstrateUnknownSessionError(sessionId);
    },
    bind: ({ sessionId, proxy }) => {
      if (!sessions.has(sessionId)) return;
      const previous = sessions.get(sessionId);
      sessions.set(sessionId, proxy);
      if (previous?.url === proxy?.url) return;
      const next = (queued.get(sessionId) ?? Promise.resolve()).then(() => refresh(sessionId));
      queued.set(sessionId, next);
    },
    endSession: (sessionId) => {
      queued.delete(sessionId);
      if (sessions.delete(sessionId)) options.notify({ sessionId, event: "end" });
    },
  };

  const steering: TurnSteeringPort = {
    async drain(sessionId, visible) {
      // 未接入的会话 Main 没有可交付的请求，不发起往返。
      if (!sessions.get(sessionId)) return [];
      const result = await options.requestHost(
        kanbanosProtocolMethods.substrateSteeringDrain,
        { sessionId, visible, deadlineMs: Date.now() + STEERING_REQUEST_TIMEOUT_MS },
        kanbanosSteeringDrainResultSchema,
        { timeoutMs: STEERING_REQUEST_TIMEOUT_MS },
      );
      return result.applications;
    },
    async release(sessionId, requestIds) {
      await options.requestHost(
        kanbanosProtocolMethods.substrateSteeringRelease,
        { sessionId, requestIds },
        kanbanosSteeringReleaseResultSchema,
        { timeoutMs: STEERING_REQUEST_TIMEOUT_MS },
      );
    },
  };

  return {
    port,
    steering,
    sessionStart(sessionId: string): void {
      if (sessions.has(sessionId)) return;
      sessions.set(sessionId, undefined);
      options.notify({ sessionId, event: "start" });
    },
    /** The session's `substrate` entry URL while it is attached. */
    entryUrl: (sessionId: string): string | undefined => sessions.get(sessionId)?.url,
  };
}
