// xAI OIDC discovery：GET auth.x.ai/.well-known/openid-configuration 读 token_endpoint 并校验主机。
// 从 provider-login.ts 拆出以保持文件行数上限。
import { AuthError } from "#auth/errors";
import type { FetchLike } from "#auth/oauth/http";
import { isRecord } from "#auth/util";

const XAI_OAUTH_DISCOVERY_URL = "https://auth.x.ai/.well-known/openid-configuration";
const XAI_DISCOVERY_TIMEOUT_MS = 15_000;

/**
 * 解析并校验 xAI OIDC token 端点（oh-my-pi validateXAIEndpoint 口径）：只接受 HTTPS 且主机为
 * x.ai / *.x.ai 的 URL —— 该端点将接收此后的 refresh token，不能由 discovery 指向任意主机。
 */
function validateXaiEndpoint(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new AuthError("protocol_error", "xAI token endpoint is not a valid URL");
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:" || !(host === "x.ai" || host.endsWith(".x.ai"))) {
    throw new AuthError("protocol_error", "xAI token endpoint must be HTTPS on x.ai");
  }
  return url;
}

/** GET the xAI OIDC discovery document and return its validated `token_endpoint`. */
export async function resolveXaiTokenEndpoint(fetchFn: FetchLike): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), XAI_DISCOVERY_TIMEOUT_MS);
  timer.unref?.();
  let response: Response;
  try {
    response = await fetchFn(XAI_OAUTH_DISCOVERY_URL, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
  } catch {
    throw new AuthError("offline", "xAI OIDC discovery failed");
  } finally {
    clearTimeout(timer);
  }
  if (response.status !== 200) {
    throw new AuthError("server_error", `xAI OIDC discovery returned status ${response.status}`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new AuthError("protocol_error", "xAI OIDC discovery returned invalid JSON");
  }
  const tokenEndpoint =
    isRecord(payload) && typeof payload["token_endpoint"] === "string"
      ? payload["token_endpoint"].trim()
      : "";
  if (tokenEndpoint === "") {
    throw new AuthError("protocol_error", "xAI OIDC discovery is missing token_endpoint");
  }
  return validateXaiEndpoint(tokenEndpoint);
}
