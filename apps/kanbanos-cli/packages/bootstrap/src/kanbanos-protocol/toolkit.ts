// 五个内置工具的状态快照与开关（specs/five-tools-boot-runtime.md）。
// 工具 id 就是内置 connector id，状态唯一来源是 ConnectorBootHandle 的快照；这里只做映射与严格校验，
// 不持有状态、不持久化（持久化归 Host 偏好，Host 启动时用 toolkit/toggle 重放）。
import { isBuiltInSubstrateMcpEntry, SubstrateUnknownSessionError, toolkitEntriesFromSnapshot } from "@kanbanos/connectors";
import {
  kanbanosProtocolErrorCodes,
  kanbanosSteeringPauseParamsSchema,
  kanbanosSteeringPauseResultSchema,
  kanbanosSteeringReceiveResultSchema,
  kanbanosSteeringRequestSchema,
  kanbanosSubstrateAttachStatusParamsSchema,
  kanbanosSubstrateAttachStatusResultSchema,
  kanbanosToolkitSnapshotParamsSchema,
  kanbanosToolkitSnapshotSchema,
  kanbanosToolkitToggleParamsSchema,
  kanbanosToolkitToggleResultSchema,
  type KanbanOSSteeringPauseResult,
  type KanbanOSSteeringReceiveResult,
  type KanbanOSSubstrateAttachStatusResult,
  type KanbanOSToolkitSnapshot,
  type KanbanOSToolkitToggleResult,
} from "@kanbanos/shared";
import {
  parseParams,
  ProtocolRequestError,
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
    tools: toolkitEntriesFromSnapshot(snapshot, now),
    generatedAt: now.toISOString(),
  });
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

/** `substrate/steering`: production intake into the registry pending queue (drained at turn boundaries). */
export async function receiveSubstrateSteering(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<KanbanOSSteeringReceiveResult> {
  const params = parseParams(kanbanosSteeringRequestSchema, rawParams);
  if (context.substrate?.receiveSteering === undefined) {
    throw new ProtocolRequestError(-32023, "Substrate session registry is not configured in this process");
  }
  return kanbanosSteeringReceiveResultSchema.parse(context.substrate.receiveSteering(params));
}

/**
 * F-2: throw (tagged `provablyLive`) when the built-in 7410 substrate entry is
 * still live in `app` after a revocation reload, and when liveness cannot be
 * verified at all — a resolved reload over a stale last-good snapshot must
 * never be treated as successful revocation. Shared by toolkit toggle-off
 * and server `refreshSessionMcpTrust`.
 */
/**
 * F-4: provably-live ONLY. The real `listMcpServers()` projection is URL-less
 * ({status,transport,toolCount}), so a legitimate user-defined http substrate
 * entry on a distinct port (e.g. 9999) is indistinguishable there from the
 * built-in 7410 entry. Treating URL-less as provably live evicted whole
 * sessions on toggle-off, contradicting removeSubstrateMcpEntry/mcp-config
 * (which keep provably distinct non-7410 entries). URL-less therefore does
 * NOT count as still-live here; revocation of the built-in is proven by the
 * URL-aware config path (reloadWorkspaceMcpTrust re-prepare).
 */
export function isLiveSubstrateMcpEntryStillPresent(entry: unknown): boolean {
  if (entry === undefined || entry === null || typeof entry !== "object") return false;
  if (isBuiltInSubstrateMcpEntry(entry)) return true;
  const transport =
    typeof entry["transport"] === "string"
      ? entry["transport"]
      : typeof entry["type"] === "string"
        ? entry["type"]
        : undefined;
  if (transport !== undefined && transport.toLowerCase() === "stdio") return false;
  const url =
    typeof entry["url"] === "string"
      ? entry["url"]
      : typeof entry["serverUrl"] === "string"
        ? entry["serverUrl"]
        : undefined;
  // F-3/F-5: a parseable URL cleared by isBuiltInSubstrateMcpEntry is provably
  // distinct (e.g. user server on 9999). A URL-less entry (the real
  // listMcpServers() projection) is likewise not provably the built-in 7410
  // entry: a distinct user entry looks identical there, so URL-less does NOT
  // count as still-live (provable-only); revocation of the built-in is proven
  // by the URL-aware config path (removeSubstrateMcpEntry / re-prepare).
  if (url !== undefined) {
    try {
      new URL(url);
      return false;
    } catch {
      return true;
    }
  }
  return false;
}

export async function verifySubstrateMcpEntryRevoked(app: {
  listMcpServers?: () => Promise<Record<string, unknown>>;
}): Promise<void> {
  if (typeof app.listMcpServers !== "function") {
    throw new Error("listMcpServers unavailable; cannot verify substrate eviction");
  }
  const live = await app.listMcpServers();
  const entry = live !== null && typeof live === "object" ? live["substrate"] : undefined;
  if (isLiveSubstrateMcpEntryStillPresent(entry)) {
    throw Object.assign(new Error("substrate MCP entry still live after revocation reload"), {
      provablyLive: true as const,
    });
  }
}

export async function toggleToolkitTool(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<KanbanOSToolkitToggleResult> {
  const params = parseParams(kanbanosToolkitToggleParamsSchema, rawParams);
  const snapshot = await context.toolkit?.toggle(params.tool, params.enabled, params.source);
  const entry = toolkitEntriesFromSnapshot(snapshot, new Date())[params.tool];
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
        try {
          if (record.app.reloadWorkspaceMcpTrust === undefined) {
            throw new Error("reloadWorkspaceMcpTrust unavailable; cannot verify substrate eviction");
          }
          await record.app.reloadWorkspaceMcpTrust();
          if (typeof record.app.listMcpServers !== "function") {
            throw new Error("listMcpServers unavailable; cannot verify substrate eviction");
          }
          const live = await record.app.listMcpServers();
          const entry =
            live !== null && typeof live === "object"
              ? (live as Record<string, unknown>)["substrate"]
              : undefined;
          // F-4: URL-less projections cannot prove the built-in 7410 entry
          // (a distinct user entry on 9999 looks identical there), so they
          // are not provablyLive and never evict the session; URL-provable
          // 7410 entries (isBuiltInSubstrateMcpEntry) still evict below.
          if (isLiveSubstrateMcpEntryStillPresent(entry)) {
            throw Object.assign(new Error("substrate MCP entry still live after toggle-off reload"), {
              provablyLive: true as const,
            });
          }
        } catch (error) {
          // F-7: transient verification failures (reload/list unavailable or throwing)
          // report applied=false via allSettled but must NOT evict/destroy the session.
          // Only a provably-still-live built-in entry (tagged above) evicts.
          if (!(error instanceof Error) || (error as { provablyLive?: boolean }).provablyLive !== true) throw error;
          context.sessions.delete(sessionId); // F-11: drop record synchronously before any await (double-close race)
          // F-76: revocation failure must not leave a live session trusting 7410.
          // Evict the session (substrate deregister + app close + map removal) so it
          // cannot reach the unauthenticated/token-bearing entry again this boot.
          // F-6: deregister/drop the record regardless of close() outcome — a throwing
          // close must not retain the live record and its stale substrate entry.
          // F-5: mirror server evictSessionForFailedMcpRevocation/releaseSessionRecord —
          // release+finish the gateway projection and abort MCP UI calls so no
          // gateway/MCP-UI residue survives reuse of this sessionId.
          try { await context.v4Gateway?.releaseSessionProjection(sessionId); } catch { /* eviction continues */ }
          try {
            abortMcpUiToolCallsForSession(sessionId);
            clearMcpUiAppToolsForSession(context, sessionId);
          } catch { /* eviction continues */ }
          try { context.substrate?.endSession?.(sessionId); } catch { /* eviction continues */ }
          context.sessions.delete(sessionId);
          try { await context.v4Gateway?.finishSessionRelease(sessionId); } catch { /* eviction continues */ }
          try { await record.app.close?.(); } catch { /* eviction already dropped the record */ }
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
