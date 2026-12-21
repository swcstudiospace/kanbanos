// Snowflake Cortex 登录（oh-my-pi loginSnowflake）：账号标识 -> 账号 URL -> OAuth callback 流。
// 账号 URL 决定 authorize/token 端点,也写入 credential.endpoint 供 runtime 拼真实 API 地址
// (catalog 行里是 SNOWFLAKE_PLACEHOLDER_ORIGIN 占位主机,永不解析)。
import { AuthError } from "#auth/errors";
import type { ProviderOAuthCodeFlow } from "#auth/provider-login";

/** Catalog rows carry this origin until the account URL replaces it at materialization. */
export const SNOWFLAKE_PLACEHOLDER_ORIGIN = "https://snowflake-account.invalid";
export const SNOWFLAKE_CALLBACK_PORT = 54551;
const SNOWFLAKE_CLIENT_ID = "LOCAL_APPLICATION";
const INVALID_ACCOUNT_MESSAGE =
  "Paste your Snowflake account identifier (orgname-accountname) or account URL";
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
// AWS region IDs such as us-east-1 or us-gov-west-1; Azure/GCP region segments contain dots and already fail DNS_LABEL.
const LEGACY_SNOWSIGHT_REGION = /^[a-z]{2}(?:-gov)?-[a-z]+-\d+$/;

function isDnsLabel(label: string): boolean {
  return label.length <= 63 && DNS_LABEL.test(label);
}

function invalidAccount(): AuthError {
  return new AuthError("invalid_credential", INVALID_ACCOUNT_MESSAGE);
}

/**
 * Normalize account identifiers and Snowsight links without accepting arbitrary credential-receiving hosts
 * (同 oh-my-pi normalizeSnowflakeAccountUrl):只接受 snowflakecomputing.com 主机,拒绝 .cn(无 Cortex REST)。
 */
export function normalizeSnowflakeAccountUrl(input: string): string {
  const value = input.trim();
  if (value === "") throw invalidAccount();
  // Only `<scheme>://` is a scheme; `host:443` is a schemeless authority.
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value);
  if (scheme && scheme[1]!.toLowerCase() !== "https") throw invalidAccount();
  if (value.includes("\\")) throw invalidAccount();

  let host: string;
  if (scheme) {
    const url = /^https:\/\/([^/?#]+)(.*)$/i.exec(value);
    if (url === null) throw invalidAccount();
    // Validate the raw authority: URL parsing otherwise repairs some malformed inputs.
    host = url[1]!.toLowerCase().replaceAll("_", "-");
    if (host.endsWith(":443")) host = host.slice(0, -4);
    if (host === "app.snowflake.com") {
      const segments = url[2]!.split(/[?#]/, 1)[0]!.split("/");
      const org = segments[1]?.toLowerCase().replaceAll("_", "-") ?? "";
      const account = segments[2]?.toLowerCase().replaceAll("_", "-") ?? "";
      if (!isDnsLabel(org) || !isDnsLabel(account)) throw invalidAccount();
      // Legacy links are /<cloud-region>/<locator>; their host mapping is region-specific.
      if (LEGACY_SNOWSIGHT_REGION.test(org)) {
        throw new AuthError(
          "invalid_credential",
          "Legacy Snowsight links don't identify the account host; paste your account identifier (orgname-accountname) or account URL",
        );
      }
      host = `${org}-${account}.snowflakecomputing.com`;
    }
  } else {
    if (/[/?#]/.test(value)) throw invalidAccount();
    host = value.toLowerCase().replaceAll("_", "-");
    if (host.endsWith(":443")) host = host.slice(0, -4);
    if (!host.endsWith(".snowflakecomputing.com") && !host.endsWith(".snowflakecomputing.cn")) {
      host += ".snowflakecomputing.com";
    }
  }

  if (host.endsWith(".snowflakecomputing.cn")) {
    throw new AuthError(
      "invalid_credential",
      "Snowflake Cortex REST API is not available in China-region accounts (.snowflakecomputing.cn)",
    );
  }
  const suffix = ".snowflakecomputing.com";
  if (
    !host.endsWith(suffix) ||
    host.length === suffix.length ||
    !host.split(".").every(isDnsLabel)
  ) {
    throw invalidAccount();
  }
  return `https://${host}`;
}

/** Declarative snowflake rule with the raw user-typed account input (normalized by the engine at begin). */
export interface ProviderSnowflakeOAuthFlow {
  readonly kind: "snowflake-oauth";
  readonly providerId: string;
  /** Raw account identifier or URL as typed by the user; normalized at begin. */
  readonly account: string;
  readonly timeoutMs?: number;
}

/** 把 snowflake 登录建成通用 oauth-code 配置:固定回调端口 54551、路径 "/"、client_id LOCAL_APPLICATION。 */
export function snowflakeOAuthConfig(flow: ProviderSnowflakeOAuthFlow): ProviderOAuthCodeFlow {
  const accountUrl = normalizeSnowflakeAccountUrl(flow.account);
  return {
    kind: "oauth-code",
    providerId: flow.providerId,
    clientId: SNOWFLAKE_CLIENT_ID,
    authorizationEndpoint: `${accountUrl}/oauth/authorize`,
    tokenEndpoint: `${accountUrl}/oauth/token-request`,
    scopes: ["refresh_token"],
    callbackPort: SNOWFLAKE_CALLBACK_PORT,
    callbackPath: "/",
    credentialEndpoint: accountUrl,
    ...(flow.timeoutMs === undefined ? {} : { timeoutMs: flow.timeoutMs }),
  };
}
