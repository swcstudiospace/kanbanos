// 五个内置工具的状态快照与开关（specs/five-tools-boot-runtime.md）。
// 工具 id 就是内置 connector id，状态唯一来源是 ConnectorBootHandle 的快照；这里只做映射与严格校验，
// 不持有状态、不持久化（持久化归 Host 偏好，Host 启动时用 toolkit/toggle 重放）。
import { isProvablyLiveSubstrateMcpEntry, SubstrateUnknownSessionError, toolkitEntriesFromSnapshot } from "@kanbanos/connectors";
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
 * F-2/F-1: throw (tagged `provablyLive`) only when the built-in 7410 substrate
 * entry is provably still live in `app` after a revocation reload. Shared by
 * toolkit toggle-off and server `refreshSessionMcpTrust`.
 */
/**
 * Provable-only live check: the real `listMcpServers()` projection is URL-less
 * ({status,transport,toolCount}), so it cannot distinguish the built-in 7410
 * entry from a legit user-defined substrate entry on a distinct non-7410 port
 * (kept by `removeSubstrateMcpEntry` after reload). URL-less entries are
 * therefore NOT provablyLive and never evict; only a URL (or bearer var)
 * provably targeting loopback 7410 — `isBuiltInSubstrateMcpEntry` — evicts.
 */
export function isLiveSubstrateMcpEntryStillPresent(entry: unknown): boolean {
  if (isProvablyLiveSubstrateMcpEntry(entry)) return true;
  if (entry === null || typeof entry !== "object") return false;
  const e = entry as Record<string, unknown>;
  const transport = (typeof e["type"] === "string" ? e["type"] : typeof e["transport"] === "string" ? e["transport"] : undefined)?.toLowerCase();
  if (transport === "stdio") return false;
  if (typeof e["url"] === "string" || typeof e["serverUrl"] === "string") return false;
  // Real listMcpServers() projection is URL-less ({status,transport,toolCount}):
  // a still-connected http entry after a revocation reload cannot prove
  // revocation, so fail closed (retry/evict, applied=false) instead of the
  // vacuous provable-only false. Terminal statuses prove it is not live.
  const status = typeof e["status"] === "string" ? e["status"] : undefined;
  if (status === "disconnected" || status === "failed" || status === "disabled" || status === "untrusted") return false;
  return transport === "http" || status === "connected" || status === "connecting";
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
          if (!(error instanceof Error) || (error as { provablyLive?: boolean }).provablyLive !== true) {
            // F-3: unverified revocation must not strand the session reachable
            // to a 7410 squatter — retry reload/list with backoff, then evict.
            void (async () => {
              for (const delayMs of [25, 50, 100]) {
                await new Promise((r) => setTimeout(r, delayMs));
                if (context.sessions.get(sessionId) !== record) return;
                try {
                  if (record.app.reloadWorkspaceMcpTrust === undefined || typeof record.app.listMcpServers !== "function") continue;
                  await record.app.reloadWorkspaceMcpTrust();
                  const live2 = await record.app.listMcpServers();
                  const e2 = live2 !== null && typeof live2 === "object" ? (live2 as Record<string, unknown>)["substrate"] : undefined;
                  if (!isLiveSubstrateMcpEntryStillPresent(e2)) return; // revocation proved
                } catch { /* keep retrying */ }
              }
              if (context.sessions.get(sessionId) !== record) return;
              try { context.substrate?.endSession?.(sessionId); } catch { /* eviction continues */ }
              context.sessions.delete(sessionId);
              try { abortMcpUiToolCallsForSession(sessionId); clearMcpUiAppToolsForSession(context, sessionId); } catch { /* eviction continues */ }
              try { await context.v4Gateway?.releaseSessionProjection(sessionId); } catch { /* eviction continues */ }
              try { await context.v4Gateway?.finishSessionRelease(sessionId); } catch { /* eviction continues */ }
              try { await record.app.close?.(); } catch { /* eviction already dropped the record */ }
            })();
            throw error;
          }
          // F-76/F-2: deregister substrate and drop the record synchronously
          // (single delete) before any await, mirroring server
          // evictSessionForFailedMcpRevocation — a hanging gateway release must
          // not leave the token/attach live, and a reused sessionId must not be
          // destroyed by a late endSession/delete.
          try { context.substrate?.endSession?.(sessionId); } catch { /* eviction continues */ }
          context.sessions.delete(sessionId);
          try {
            abortMcpUiToolCallsForSession(sessionId);
            clearMcpUiAppToolsForSession(context, sessionId);
          } catch { /* eviction continues */ }
          // F-5: mirror server evictSessionForFailedMcpRevocation/releaseSessionRecord —
          // release+finish the gateway projection so no residue survives reuse.
          try { await context.v4Gateway?.releaseSessionProjection(sessionId); } catch { /* eviction continues */ }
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
