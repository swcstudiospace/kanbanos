// provider/loginBegin|loginPoll|loginCancel|validate 协议入口（规格：specs/provider-onboarding.md）。
// 这里只做参数校验与结果归一；登录会话、规则映射和凭据持久化归 providerLogin 端口
// （生产由 provider-login-port.ts 用 @kanbanos/auth 的 ProviderLoginEngine 实现）。
import {
  kanbanosProviderLoginCatalogParamsSchema,
  kanbanosProviderLoginCatalogResultSchema,
  kanbanosProviderLoginBeginParamsSchema,
  kanbanosProviderLoginBeginResultSchema,
  kanbanosProviderLoginCancelParamsSchema,
  kanbanosProviderLoginPollParamsSchema,
  kanbanosProviderLoginPollResultSchema,
  kanbanosProviderValidateParamsSchema,
  kanbanosProviderValidateResultSchema,
  type KanbanOSProviderLoginBeginResult,
  type KanbanOSProviderLoginCatalogResult,
  type KanbanOSProviderLoginPollResult,
  type KanbanOSProviderValidateResult,
} from "@kanbanos/shared";
import {
  parseParams,
  ProtocolRequestError,
  type KanbanOSProtocolAgentServerContext,
  type KanbanOSProtocolProviderLoginPort,
} from "./server-types.js";

function requireProviderLogin(
  context: KanbanOSProtocolAgentServerContext,
): KanbanOSProtocolProviderLoginPort {
  const port = context.providerLogin;
  if (port === undefined) {
    throw new ProtocolRequestError(-32023, "Provider login is not configured in this process");
  }
  return port;
}

export async function listProviderLoginCatalog(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<KanbanOSProviderLoginCatalogResult> {
  parseParams(kanbanosProviderLoginCatalogParamsSchema, rawParams);
  const result = await requireProviderLogin(context).catalog();
  return kanbanosProviderLoginCatalogResultSchema.parse(result);
}

export async function beginProviderLogin(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<KanbanOSProviderLoginBeginResult> {
  const params = parseParams(kanbanosProviderLoginBeginParamsSchema, rawParams);
  const result = await requireProviderLogin(context).begin(params);
  return kanbanosProviderLoginBeginResultSchema.parse(result);
}

export async function pollProviderLogin(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<KanbanOSProviderLoginPollResult> {
  const params = parseParams(kanbanosProviderLoginPollParamsSchema, rawParams);
  const result = await requireProviderLogin(context).poll(params);
  return kanbanosProviderLoginPollResultSchema.parse(result);
}

export async function cancelProviderLogin(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<Record<string, never>> {
  const params = parseParams(kanbanosProviderLoginCancelParamsSchema, rawParams);
  await requireProviderLogin(context).cancel(params);
  return {};
}

export async function validateProviderCredentials(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<KanbanOSProviderValidateResult> {
  const params = parseParams(kanbanosProviderValidateParamsSchema, rawParams);
  const result = await requireProviderLogin(context).validate(params);
  return kanbanosProviderValidateResultSchema.parse(result);
}
