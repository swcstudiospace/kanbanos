// Devin CLI 登录的 token 交换（oh-my-pi devin rule: standard=false, body=json）:
// POST {code, code_verifier}（无 grant_type/client_id/redirect_uri）-> {token}（JWT）,
// access 与 refresh 同为该 token,到期取 JWT exp 减 5 分钟偏移,不可读时回落 +1 年。
// afterExchange devin-identity 的 GetUserStatus protobuf 身份补全未移植：oh-my-pi 在
// report 不可用（fetchUsage 返回 null）时即存未识别凭据，本实现同口径直接以交换凭据完成。
import type { OAuthCredential } from "#auth/credential";
import { AuthError } from "#auth/errors";
import type { FetchLike } from "#auth/oauth/http";
import { Secret } from "#auth/secret";
import { isRecord } from "#auth/util";

const DEVIN_TOKEN_TIMEOUT_MS = 30_000;
const DEVIN_EXPIRY_SKEW_MS = 300_000;
const DEVIN_FALLBACK_TTL_MS = 31_536_000_000;

/** Devin token 响应的到期时间：JWT exp 减偏移（钳到 now），不可读回落 +1 年（rule credential.expires）。 */
export function devinTokenExpiry(token: string, nowMs: number): number {
  const parts = token.split(".");
  if (parts.length === 3) {
    try {
      const parsed: unknown = JSON.parse(
        Buffer.from(parts[1] ?? "", "base64url").toString("utf-8"),
      );
      if (isRecord(parsed) && typeof parsed["exp"] === "number") {
        return Math.max(parsed["exp"] * 1000 - DEVIN_EXPIRY_SKEW_MS, nowMs);
      }
    } catch {
      // fall through to the rule fallback TTL
    }
  }
  return nowMs + DEVIN_FALLBACK_TTL_MS;
}

/** POST {code, code_verifier} JSON 交换（standard=false 形状）；响应只读 `token` 路径。 */
export async function exchangeDevinCode(
  fetchFn: FetchLike,
  tokenEndpoint: string,
  code: Secret,
  codeVerifier: Secret,
  nowMs: number,
): Promise<OAuthCredential> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEVIN_TOKEN_TIMEOUT_MS);
  timer.unref?.();
  let response: Response;
  try {
    response = await fetchFn(tokenEndpoint, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ code: code.reveal(), code_verifier: codeVerifier.reveal() }),
      signal: controller.signal,
    });
  } catch {
    throw new AuthError("offline", "Devin token exchange request failed");
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new AuthError(
      "server_error",
      `Devin token exchange failed with status ${response.status}`,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new AuthError("protocol_error", "Devin token response is unreadable");
  }
  const token = isRecord(body) && typeof body["token"] === "string" ? body["token"].trim() : "";
  if (token === "") {
    throw new AuthError("protocol_error", "Devin token response is missing token");
  }
  const secret = new Secret(token);
  return {
    kind: "oauth",
    accessToken: secret,
    refreshToken: secret,
    expiresAt: devinTokenExpiry(token, nowMs),
    scopes: [],
    tokenType: "Bearer",
  };
}
