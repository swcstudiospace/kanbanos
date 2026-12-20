import type { IKanbanOSAgentService } from "@kanbanos/services";
import type { KanbanOSProviderValidateResult } from "@kanbanos/shared";

export interface ValidateProviderApiKeyResult {
  readonly ok: boolean;
  /** 拒绝保存时显示的 i18n id 与参数；ok 时为 undefined。 */
  readonly messageId?: string;
  readonly values?: Record<string, string>;
}

/**
 * 保存 API Key 之前经 provider/validate 校验（规格 specs/provider-onboarding.md）。
 * - configured：允许保存；
 * - partial / invalid：拒绝保存并给出原因；
 * - 校验端口不可用（CLI 未挂载登录端口等）时放行，由保存失败兜底，不让登录被校验服务阻断。
 * API Key 只出现在请求的 fields 中，不进入日志或错误信息。
 */
export async function validateProviderApiKey(
  agentService: Pick<IKanbanOSAgentService, "validateProviderCredentials">,
  input: { readonly providerId: string; readonly apiKey: string },
): Promise<ValidateProviderApiKeyResult> {
  let result: KanbanOSProviderValidateResult;
  try {
    result = await agentService.validateProviderCredentials({
      providerId: input.providerId,
      fields: { apiKey: input.apiKey },
    });
  } catch {
    return { ok: true };
  }
  if (result.status === "configured") return { ok: true };
  if (result.status === "partial") {
    return {
      ok: false,
      messageId: "login.apiKey.validationPartial",
      values: { fields: result.missingFields.join(", ") },
    };
  }
  return {
    ok: false,
    messageId: "login.apiKey.validationInvalid",
    values: { reason: result.reason },
  };
}
