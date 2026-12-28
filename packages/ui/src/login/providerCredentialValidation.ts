import type { IKanbanOSAgentService } from "@kanbanos/services";
import type { KanbanOSProviderValidateResult } from "@kanbanos/shared";

/**
 * - ok：允许保存；
 * - rejected：凭据本身有问题（缺字段/被拒绝），只能修改后重试；
 * - unverified：没能完成校验（传输失败、断网、不支持探测），由用户选择重试或仍然保存。
 */
export type ProviderCredentialCheck =
  | { readonly status: "ok" }
  | {
      readonly status: "rejected" | "unverified";
      readonly messageId: string;
      readonly values?: Record<string, string>;
    };

/**
 * 保存凭据/开始凭据录入登录之前经 provider/validate 校验（规格 specs/provider-onboarding.md）。
 * 凭据只出现在请求的 fields 中，不进入日志或错误信息。
 */
export async function validateProviderCredential(
  agentService: Pick<IKanbanOSAgentService, "validateProviderCredentials">,
  input: { readonly providerId: string; readonly fields: Record<string, string> },
): Promise<ProviderCredentialCheck> {
  let result: KanbanOSProviderValidateResult;
  try {
    result = await agentService.validateProviderCredentials(input);
  } catch {
    // 根因修复：以前这里吞掉传输异常并当作校验通过，断网用户会在不知情时保存未校验的凭据。
    return { status: "unverified", messageId: "login.apiKey.invalid.network" };
  }
  if (result.status === "configured") return { status: "ok" };
  if (result.status === "partial") {
    return {
      status: "rejected",
      messageId: "login.apiKey.validationPartial",
      values: { fields: result.missingFields.join(", ") },
    };
  }
  // 根因修复：以前把原始枚举值拼进文案，且把 network 当成“被拒绝”。
  // 显式映射每个 reason，未知 reason（新后端枚举）回退到通用文案而不是渲染缺失的 key id。
  const invalidReasonMessageIds: Partial<Record<string, string>> = {
    rejected: "login.apiKey.invalid.rejected",
    network: "login.apiKey.invalid.network",
    unsupported: "login.apiKey.invalid.unsupported",
  };
  return {
    status: result.reason === "rejected" ? "rejected" : "unverified",
    messageId: invalidReasonMessageIds[result.reason] ?? "login.apiKey.invalid.unknown",
  };
}

/** @deprecated Renamed to {@link validateProviderCredential}; kept so existing importers keep compiling. */
export const validateProviderApiKey = validateProviderCredential;

/** @deprecated Renamed to {@link ProviderCredentialCheck}; kept so existing importers keep compiling. */
export type ValidateProviderApiKeyResult = ProviderCredentialCheck;
