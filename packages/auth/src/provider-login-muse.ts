// Muse Code 订阅登录的后置步骤（oh-my-pi muse-code-key）：用 Meta OAuth access token 换 Model API key。
// 从 provider-login.ts 拆出以保持文件行数上限。
import { AuthError } from "#auth/errors";
import type { FetchLike } from "#auth/oauth/http";
import { Secret } from "#auth/secret";

const MUSE_CODE_KEY_URL = "https://api.meta.ai/muse-code/key";
const MUSE_API_VERSION = "1.0.0";
const MUSE_KEY_TIMEOUT_MS = 20_000;

/**
 * Muse Code 订阅登录的后置步骤（oh-my-pi `muse-code-key`）：用 Meta OAuth access token 换
 * Model API key，POST /muse-code/key，body {onboard:true}。订阅未激活/需要付款 -> access_denied；
 * 响应缺 api_key -> protocol_error；密钥与 token 都不进错误信息。
 */
export async function mintMuseCodeKey(token: Secret, fetchFn: FetchLike): Promise<Secret> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MUSE_KEY_TIMEOUT_MS);
  timer.unref?.();
  let response: Response;
  try {
    response = await fetchFn(MUSE_CODE_KEY_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        // 请求头需要原始 token 值;这只是构造 Authorization 头,不进入日志或错误信息。
        Authorization: "Bearer " + token.reveal(),
        "Content-Type": "application/json",
        "x-api-version": MUSE_API_VERSION,
      },
      body: JSON.stringify({ onboard: true }),
      signal: controller.signal,
    });
  } catch {
    throw new AuthError("offline", "Muse Code key exchange failed");
  } finally {
    clearTimeout(timer);
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    throw new AuthError("offline", "Muse Code key response could not be read");
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    throw new AuthError(
      "server_error",
      `Muse Code key exchange failed with status ${response.status}`,
    );
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new AuthError("protocol_error", "Muse Code key response is unreadable");
  }
  const record = body as Record<string, unknown>;
  if (record["is_subs_active"] === false) {
    throw new AuthError("access_denied", "Muse Code subscription is inactive");
  }
  const apiKey = typeof record["api_key"] === "string" ? record["api_key"].trim() : "";
  if (apiKey === "") {
    const actionUrl =
      typeof record["action_url"] === "string" && record["action_url"].trim() !== ""
        ? record["action_url"].trim()
        : typeof record["require_payment_action_url"] === "string"
          ? record["require_payment_action_url"].trim()
          : "";
    if (record["require_payment"] === true || actionUrl !== "") {
      throw new AuthError("access_denied", "Muse Code subscription is required");
    }
    throw new AuthError("protocol_error", "Muse Code key response is missing api_key");
  }
  return new Secret(apiKey);
}
