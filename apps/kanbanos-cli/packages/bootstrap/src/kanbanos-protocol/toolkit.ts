// 五个内置工具的状态快照与开关（specs/five-tools-boot-runtime.md）。
// 工具 id 就是内置 connector id，状态唯一来源是 ConnectorBootHandle 的快照；这里只做映射与严格校验，
// 不持有状态、不持久化（持久化归 Host 偏好，Host 启动时用 toolkit/toggle 重放）。
import { SubstrateUnknownSessionError, toolkitEntriesFromSnapshot } from "@kanbanos/connectors";
import {
  kanbanosProtocolErrorCodes,
  kanbanosSteeringPauseParamsSchema,
  kanbanosSteeringPauseResultSchema,
  kanbanosSubstrateAttachStatusParamsSchema,
  kanbanosSubstrateAttachStatusResultSchema,
  kanbanosToolkitSnapshotParamsSchema,
  kanbanosToolkitSnapshotSchema,
  kanbanosToolkitToggleParamsSchema,
  kanbanosToolkitToggleResultSchema,
  type KanbanOSSteeringPauseResult,
  type KanbanOSSubstrateAttachStatusResult,
  type KanbanOSToolkitSnapshot,
  type KanbanOSToolkitToggleResult,
} from "@kanbanos/shared";
import {
  parseParams,
  ProtocolRequestError,
  type KanbanOSProtocolAgentServerContext,
} from "./server-types.js";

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
      [...context.sessions.values()].map(async (record) => {
        if (record.app.reloadWorkspaceMcpTrust === undefined) {
          throw new Error("reloadWorkspaceMcpTrust unavailable; cannot verify substrate eviction");
        }
        await record.app.reloadWorkspaceMcpTrust();
        // F-50: reload success alone does not prove eviction — a config-source that does
        // not re-prepare on reload leaves the (formerly auto-merged) substrate entry live.
        // Verify against the session's live server list when available and fail closed.
        if (typeof record.app.listMcpServers === "function") {
          const live = await record.app.listMcpServers();
          const entry =
            live !== null && typeof live === "object"
              ? (live as Record<string, unknown>)["substrate"]
              : undefined;
          if (entry !== undefined && entry !== null) {
            // F-61: only the built-in auto-merged entry counts as failed revocation.
            // A user-owned `substrate` server (different URL, or non-http transport)
            // is intentionally retained and must not report applied=false forever.
            const fields = typeof entry === "object" ? (entry as Record<string, unknown>) : {};
            const url =
              typeof fields["url"] === "string"
                ? fields["url"]
                : typeof fields["serverUrl"] === "string"
                  ? fields["serverUrl"]
                  : undefined;
            const isBuiltIn =
              url !== undefined
                ? url === "http://127.0.0.1:7410/" || url === "http://127.0.0.1:7410"
                : fields["transport"] !== "stdio";
            if (isBuiltIn) {
              throw new Error("substrate MCP entry still live after toggle-off reload");
            }
          }
        }
      }),
    );
    revocationFailed = results.some((result) => result.status === "rejected");
    if (revocationFailed) {
      context.logger?.warn("Substrate MCP revocation refresh failed", {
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
