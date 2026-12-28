// OpenRouter PKCE 登录的 code 交换（https://openrouter.ai/docs/guides/overview/auth/oauth）:
// POST JSON {code, code_verifier, code_challenge_method: "S256"} -> {key}。
// key 是不过期的普通 API key：没有 refresh，也不需要 client_id。
import type { OAuthCredential } from "#auth/credential";
import { AuthError } from "#auth/errors";
import { boundedFetch, type FetchLike } from "#auth/oauth/http";
import { Secret } from "#auth/secret";
import { isRecord } from "#auth/util";

const OPENROUTER_TOKEN_TIMEOUT_MS = 30_000;
/** 凭据结构要求到期时间；key 不过期，记 +10 年（与 github-copilot 同口径）。 */
const OPENROUTER_KEY_TTL_MS = 3650 * 24 * 60 * 60 * 1000;

export async function exchangeOpenRouterCode(
  fetchFn: FetchLike,
  tokenEndpoint: string,
  code: Secret,
  codeVerifier: Secret,
  nowMs: number,
): Promise<OAuthCredential> {
  let response: Response;
  try {
    response = await boundedFetch(
      fetchFn,
      tokenEndpoint,
      {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          code: code.reveal(),
          code_verifier: codeVerifier.reveal(),
          code_challenge_method: "S256",
        }),
      },
      { timeoutMs: OPENROUTER_TOKEN_TIMEOUT_MS },
    );
  } catch {
    throw new AuthError("offline", "OpenRouter key exchange request failed");
  }
  if (!response.ok) {
    throw new AuthError(
      "server_error",
      `OpenRouter key exchange failed with status ${response.status}`,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new AuthError("protocol_error", "OpenRouter key response is unreadable");
  }
  const key = isRecord(body) && typeof body["key"] === "string" ? body["key"].trim() : "";
  if (key === "") {
    throw new AuthError("protocol_error", "OpenRouter key response is missing key");
  }
  return {
    kind: "oauth",
    accessToken: new Secret(key),
    expiresAt: nowMs + OPENROUTER_KEY_TTL_MS,
    scopes: [],
    tokenType: "Bearer",
  };
}
