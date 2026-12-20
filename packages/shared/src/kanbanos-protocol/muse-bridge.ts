// Muse AI 桥接连接的线格式（规格：specs/muse-bridge.md）。
// 凭据（桥接 token）只出现在 connect 请求里；任何 status / result 都只回报结论与最近验证时间，
// 绝不含 token。status 与 result 全部 strict，额外字段（如误传的 token）一律拒绝。
import { z } from "zod";

const nonEmptyString = z.string().trim().min(1);

export const KANBANOS_MUSE_BRIDGE_FAILURE_REASONS = [
  "token_rejected",
  "unreachable",
  "timeout",
  "not_configured",
  "not_connected",
  "invalid_endpoint",
  "unexpected_response",
] as const;
export const kanbanosMuseBridgeFailureReasonSchema = z.enum(KANBANOS_MUSE_BRIDGE_FAILURE_REASONS);
export type KanbanOSMuseBridgeFailureReason = z.infer<typeof kanbanosMuseBridgeFailureReasonSchema>;

export const kanbanosMuseBridgeStatusSchema = z
  .object({
    connected: z.boolean(),
    /** 生效的桥接端点 URL（来自已保存端点或宿主环境变量），非凭据。 */
    endpoint: z.string().trim().min(1).max(2048).optional(),
    /** 最近一次主动校验成功的时间（ISO-8601）。 */
    verifiedAt: z.string().trim().min(1).max(64).optional(),
  })
  .strict();
export type KanbanOSMuseBridgeStatus = z.infer<typeof kanbanosMuseBridgeStatusSchema>;

export const kanbanosMuseBridgeEmptyParamsSchema = z.object({}).strict();

export const kanbanosMuseBridgeConnectParamsSchema = z
  .object({
    token: nonEmptyString.max(4096),
    /** 可选端点覆盖；缺省取已保存端点，再取宿主 KANBANOS_MUSE_BRIDGE_URL。 */
    endpoint: z.string().trim().min(1).max(2048).optional(),
  })
  .strict();
export type KanbanOSMuseBridgeConnectParams = z.infer<typeof kanbanosMuseBridgeConnectParamsSchema>;

export const kanbanosMuseBridgeConnectResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), status: kanbanosMuseBridgeStatusSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: kanbanosMuseBridgeFailureReasonSchema,
      detail: z.string().max(300).optional(),
    })
    .strict(),
]);
export type KanbanOSMuseBridgeConnectResult = z.infer<typeof kanbanosMuseBridgeConnectResultSchema>;

export const kanbanosMuseBridgeVerifyResultSchema = kanbanosMuseBridgeConnectResultSchema;
export type KanbanOSMuseBridgeVerifyResult = KanbanOSMuseBridgeConnectResult;

export const kanbanosMuseBridgeDisconnectResultSchema = kanbanosMuseBridgeStatusSchema;
export type KanbanOSMuseBridgeDisconnectResult = KanbanOSMuseBridgeStatus;
