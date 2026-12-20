// museBridge/status|connect|verify|disconnect 协议入口（规格：specs/muse-bridge.md）。
// 只做参数/结果校验与未配置拒绝；token 校验、持久化与错误分类归 muse-bridge-port。
import {
  kanbanosMuseBridgeConnectParamsSchema,
  kanbanosMuseBridgeConnectResultSchema,
  kanbanosMuseBridgeDisconnectResultSchema,
  kanbanosMuseBridgeEmptyParamsSchema,
  kanbanosMuseBridgeStatusSchema,
  kanbanosMuseBridgeVerifyResultSchema,
  type KanbanOSMuseBridgeStatus,
  type KanbanOSMuseBridgeConnectResult,
  type KanbanOSMuseBridgeVerifyResult,
} from "@kanbanos/shared";
import {
  parseParams,
  ProtocolRequestError,
  type KanbanOSProtocolAgentServerContext,
  type KanbanOSProtocolMuseBridgePort,
} from "./server-types.js";

function requireMuseBridge(
  context: KanbanOSProtocolAgentServerContext,
): KanbanOSProtocolMuseBridgePort {
  const port = context.museBridge;
  if (port === undefined) {
    throw new ProtocolRequestError(-32023, "Muse AI bridge is not configured in this process");
  }
  return port;
}

export async function getMuseBridgeStatus(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<KanbanOSMuseBridgeStatus> {
  parseParams(kanbanosMuseBridgeEmptyParamsSchema, rawParams);
  return kanbanosMuseBridgeStatusSchema.parse(await requireMuseBridge(context).status());
}

export async function connectMuseBridge(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<KanbanOSMuseBridgeConnectResult> {
  const params = parseParams(kanbanosMuseBridgeConnectParamsSchema, rawParams);
  return kanbanosMuseBridgeConnectResultSchema.parse(await requireMuseBridge(context).connect(params));
}

export async function verifyMuseBridge(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<KanbanOSMuseBridgeVerifyResult> {
  parseParams(kanbanosMuseBridgeEmptyParamsSchema, rawParams);
  return kanbanosMuseBridgeVerifyResultSchema.parse(await requireMuseBridge(context).verify());
}

export async function disconnectMuseBridge(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<KanbanOSMuseBridgeStatus> {
  parseParams(kanbanosMuseBridgeEmptyParamsSchema, rawParams);
  return kanbanosMuseBridgeDisconnectResultSchema.parse(await requireMuseBridge(context).disconnect());
}
