// 凭据录入型登录（Cloudflare AI Gateway,同 oh-my-pi loginCloudflareGateway 的 serializeCloudflareCredential）：
// 用户在表单直接填 token + accountId + gatewayId,无 OAuth 跳转。begin 只做校验与会话登记,
// 首次 poll 即完成：credential.accessToken 为序列化 JSON（凭据库口径）,poll.apiKey 为原始 token
// （materialize 用）,credential.endpoint 为 {accountId, gatewayId} JSON（端点 token 替换用）。
import { readFileSync } from "node:fs";
import type { OAuthCredential } from "#auth/credential";
import { AuthError } from "#auth/errors";
import { Secret } from "#auth/secret";

/** 凭据录入流的字段形状（字段名与校验规则由 provider spec 决定）。 */
export interface ProviderCredentialEntryFlow {
  readonly kind: "credential-entry";
  readonly providerId: string;
  /** Raw form fields by name (e.g. token, accountId, gatewayId). */
  readonly fields: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

interface CredentialEntrySpec {
  /** Required field names in form order. */
  readonly required: readonly string[];
  /** Fields validated against the URL-path-safe id charset. */
  readonly idFields: readonly string[];
}

/** Per-provider entry specs (mirrors the bootstrap port's required-fields map). */
const CREDENTIAL_ENTRY_SPECS: Readonly<Record<string, CredentialEntrySpec>> = {
  "cloudflare-ai-gateway": {
    required: ["token", "accountId", "gatewayId"],
    idFields: ["accountId", "gatewayId"],
  },
  "cloudflare-workers-ai": {
    required: ["token", "accountId"],
    idFields: ["accountId"],
  },
  "bedrock-mantle": {
    required: ["token", "region"],
    idFields: ["region"],
  },
  // Google Vertex：只录 ADC 文件路径引用（校验与序列化在 credentialEntryResult 特判），token 素材不进凭据库。
  "google-vertex": {
    required: ["adcPath"],
    idFields: [],
  },
};

/** Vertex ADC 文件校验（同 oh-my-pi google-auth.ts 的来源形状）：存在、可解析 JSON、type 为 authorized_user|service_account。 */
function validateGoogleVertexAdcPath(adcPath: string): void {
  let text: string;
  try {
    text = readFileSync(adcPath, "utf8");
  } catch {
    throw new AuthError("invalid_credential", `ADC credentials file not found: ${adcPath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new AuthError("invalid_credential", `ADC credentials file is not valid JSON: ${adcPath}`);
  }
  const type =
    typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)["type"]
      : undefined;
  if (type !== "authorized_user" && type !== "service_account") {
    throw new AuthError(
      "invalid_credential",
      `ADC credentials type must be authorized_user or service_account: ${adcPath}`,
    );
  }
}

export interface CredentialEntryResult {
  readonly credential: OAuthCredential;
  readonly apiKey: Secret;
}

const CLOUDFLARE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

function requireField(fields: Readonly<Record<string, string>>, name: string): string {
  const trimmed = (fields[name] ?? "").trim();
  if (trimmed === "") {
    throw new AuthError("invalid_credential", `${name} is required`);
  }
  return trimmed;
}

/**
 * 组装凭据录入结果（序列化同 oh-my-pi serializeCloudflareCredential：{token, accountId?, gatewayId?}）；
 * endpoint 只放 id 字段（网关 {accountId, gatewayId} / Workers {accountId}）。
 */
export function credentialEntryResult(
  flow: ProviderCredentialEntryFlow,
  nowMs: number,
): CredentialEntryResult {
  const spec = CREDENTIAL_ENTRY_SPECS[flow.providerId];
  if (spec === undefined) {
    throw new AuthError(
      "protocol_error",
      `Unsupported credential-entry provider: ${flow.providerId}`,
    );
  }
  const values: Record<string, string> = {};
  for (const name of spec.required) {
    values[name] = requireField(flow.fields, name);
  }
  if (flow.providerId === "google-vertex") {
    const adcPath = values["adcPath"]!;
    validateGoogleVertexAdcPath(adcPath);
    // 只存路径引用：序列化凭据与 materialize 用的 apiKey 都是路径本身，绝不写入文件里的 token/私钥素材。
    return {
      credential: {
        kind: "oauth",
        accessToken: new Secret(JSON.stringify({ adcPath })),
        expiresAt: nowMs + 3650 * 24 * 60 * 60 * 1000,
        scopes: [],
        tokenType: "Bearer",
        endpoint: JSON.stringify({}),
      },
      apiKey: new Secret(adcPath),
    };
  }
  for (const name of spec.idFields) {
    if (!CLOUDFLARE_ID_PATTERN.test(values[name] ?? "")) {
      throw new AuthError(
        "invalid_credential",
        `${name} may only contain letters, digits, '-' and '_'`,
      );
    }
  }
  const serialized: Record<string, string> = { token: values["token"]! };
  if (values["accountId"] !== undefined) serialized["accountId"] = values["accountId"];
  if (values["gatewayId"] !== undefined) serialized["gatewayId"] = values["gatewayId"];
  // region 只进 endpoint 元数据不进序列化凭据（同 oh-my-pi mantle 只存 bearer token）。
  const endpoint: Record<string, string> = {};
  for (const name of spec.idFields) {
    if (values[name] !== undefined) endpoint[name] = values[name]!;
  }
  const apiKey = new Secret(values["token"]!);
  return {
    credential: {
      kind: "oauth",
      accessToken: new Secret(JSON.stringify(serialized)),
      expiresAt: nowMs + 3650 * 24 * 60 * 60 * 1000,
      scopes: [],
      tokenType: "Bearer",
      endpoint: JSON.stringify(endpoint),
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
