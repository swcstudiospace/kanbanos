// 凭据录入型登录（Cloudflare AI Gateway,同 oh-my-pi loginCloudflareGateway 的 serializeCloudflareCredential）：
// 用户在表单直接填 token + accountId + gatewayId,无 OAuth 跳转。begin 只做校验与会话登记,
// 首次 poll 即完成：credential.accessToken 为序列化 JSON（凭据库口径）,poll.apiKey 为原始 token
// （materialize 用）,credential.endpoint 为 {accountId, gatewayId} JSON（端点 token 替换用）。
import type { OAuthCredential } from "#auth/credential";
import { AuthError } from "#auth/errors";
import { Secret } from "#auth/secret";

/** 凭据录入流的字段形状（各 provider 的字段名由 bootstrap 端口按 flow kind 组装）。 */
export interface ProviderCredentialEntryFlow {
  readonly kind: "credential-entry";
  readonly providerId: string;
  readonly token: string;
  readonly accountId: string;
  readonly gatewayId: string;
  readonly timeoutMs?: number;
}

export interface CredentialEntryResult {
  readonly credential: OAuthCredential;
  readonly apiKey: Secret;
}

const CLOUDFLARE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

function requireField(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new AuthError("invalid_credential", `${label} is required`);
  }
  return trimmed;
}

/** account/gateway id 只允许字母数字与 -_（将原样拼入 URL 路径段，杜绝 /..?#% 注入）。 */
function requireId(value: string, label: string): string {
  const trimmed = requireField(value, label);
  if (!CLOUDFLARE_ID_PATTERN.test(trimmed)) {
    throw new AuthError(
      "invalid_credential",
      `${label} may only contain letters, digits, '-' and '_'`,
    );
  }
  return trimmed;
}

/** 组装凭据录入结果；字段缺失在 begin 期即拒绝（端口层先行协议错误,引擎层再兜底）。 */
export function credentialEntryResult(
  flow: ProviderCredentialEntryFlow,
  nowMs: number,
): CredentialEntryResult {
  const token = requireField(flow.token, "Cloudflare AI Gateway token");
  const accountId = requireId(flow.accountId, "Cloudflare account id");
  const gatewayId = requireId(flow.gatewayId, "Cloudflare gateway id");
  const serialized = JSON.stringify({ token, accountId, gatewayId });
  const apiKey = new Secret(token);
  return {
    credential: {
      kind: "oauth",
      accessToken: new Secret(serialized),
      expiresAt: nowMs + 3650 * 24 * 60 * 60 * 1000,
      scopes: [],
      tokenType: "Bearer",
      endpoint: JSON.stringify({ accountId, gatewayId }),
    },
    apiKey,
  };
}

/** Engine session record for a credential-entry login (structural SessionBase fields + flow). */
export interface CredentialEntrySession {
  readonly kind: "credential-entry";
  readonly loginId: string;
  readonly providerId: string;
  readonly deadlineAt: number;
  readonly flow: ProviderCredentialEntryFlow;
}
