// Mistral Vibe 浏览器登录（oh-my-pi mistral-vibe-sign-in）：PKCE 建签 -> 轮询 -> 交换普通 API key。
// 从 provider-login.ts 拆出以保持文件行数上限；流程常量与 helpers 由登录引擎调用。
import { AuthError } from "#auth/errors";
import type { FetchLike } from "#auth/oauth/http";
import type { OAuthCredential } from "#auth/credential";
import { Secret } from "#auth/secret";
import { isRecord } from "#auth/util";

/** Retry-After 秒数或 HTTP-date 转毫秒（无法解析回 undefined）。 */
export function parseRetryAfterMs(value: string, nowMs: number): number | undefined {
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const dateMs = Date.parse(value);
  return Number.isNaN(dateMs) ? undefined : Math.max(dateMs - nowMs, 0);
}

const MISTRAL_CONSOLE_ORIGIN = "https://console.mistral.ai";
export const MISTRAL_POLL_INTERVAL_MS = 3000;
export const MISTRAL_MAX_CONSECUTIVE_FAILURES = 3;
const MISTRAL_REQUEST_TIMEOUT_MS = 30_000;
export const MISTRAL_API_KEY_TTL_MS = 3650 * 24 * 60 * 60 * 1000;
const MISTRAL_WORKSPACE_DENIED_ERROR_CODE = 9004;

/** Mistral Vibe 浏览器登录流（oh-my-pi mistral-vibe-sign-in）：PKCE 建签 -> 轮询 -> 交换普通 API key。 */
export interface ProviderMistralSignInFlow {
  readonly kind: "mistral-sign-in";
  readonly providerId: string;
  readonly timeoutMs?: number;
}

export interface MistralSignIn {
  readonly processId: string;
  readonly signInUrl: string;
  readonly pollUrl: string;
  readonly expiresAtMs: number;
}

/** 只接受 console.mistral.ai 的 URL；轮询 URL 还必须在 /api 路径下（段落感知的同 oh-my-pi consoleUrl）。 */
function mistralConsoleUrl(value: string, requireApiPath: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new AuthError("protocol_error", "Mistral sign-in returned an invalid URL");
  }
  const pathOk = parsed.pathname === "/api" || parsed.pathname.startsWith("/api/");
  if (parsed.origin !== MISTRAL_CONSOLE_ORIGIN || (requireApiPath && !pathOk)) {
    throw new AuthError("protocol_error", "Mistral sign-in returned an unexpected URL");
  }
  return value;
}

export async function mistralRequest(
  fetchFn: FetchLike,
  url: string,
  init: { readonly method: "GET" | "POST"; readonly body?: Readonly<Record<string, string>> },
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MISTRAL_REQUEST_TIMEOUT_MS);
  timer.unref?.();
  try {
    return await fetchFn(url, {
      method: init.method,
      headers: {
        Accept: "application/json",
        ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: controller.signal,
    });
  } catch {
    throw new AuthError("offline", "Mistral sign-in request failed");
  } finally {
    clearTimeout(timer);
  }
}

/** POST /api/vibe/sign-in {code_challenge} -> {process_id, sign_in_url, poll_url, expires_at}。 */
export async function startMistralSignIn(
  fetchFn: FetchLike,
  codeChallenge: string,
): Promise<MistralSignIn> {
  const response = await mistralRequest(fetchFn, `${MISTRAL_CONSOLE_ORIGIN}/api/vibe/sign-in`, {
    method: "POST",
    body: { code_challenge: codeChallenge, code_challenge_method: "S256" },
  });
  if (!response.ok) {
    throw new AuthError(
      "server_error",
      `Mistral sign-in failed to start with status ${response.status}`,
    );
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new AuthError("protocol_error", "Mistral sign-in response is unreadable");
  }
  const record = isRecord(payload) ? payload : {};
  const processId = typeof record["process_id"] === "string" ? record["process_id"].trim() : "";
  const signInUrlRaw =
    typeof record["sign_in_url"] === "string" ? record["sign_in_url"].trim() : "";
  const pollUrlRaw = typeof record["poll_url"] === "string" ? record["poll_url"].trim() : "";
  const expiresAtMs =
    typeof record["expires_at"] === "string" ? Date.parse(record["expires_at"]) : Number.NaN;
  if (processId === "" || signInUrlRaw === "" || pollUrlRaw === "" || Number.isNaN(expiresAtMs)) {
    throw new AuthError("protocol_error", "Mistral sign-in response is incomplete");
  }
  return {
    processId,
    signInUrl: mistralConsoleUrl(signInUrlRaw, false),
    pollUrl: mistralConsoleUrl(pollUrlRaw, true),
    expiresAtMs,
  };
}

/** POST /api/vibe/sign-in/<process>/exchange -> {api_key}；工作区无权限（403/9004）返回 undefined 表示 denied。 */
export async function exchangeMistralApiKey(
  fetchFn: FetchLike,
  processId: string,
  exchangeToken: string,
  codeVerifier: string,
): Promise<string | undefined> {
  const response = await mistralRequest(
    fetchFn,
    `${MISTRAL_CONSOLE_ORIGIN}/api/vibe/sign-in/${encodeURIComponent(processId)}/exchange`,
    { method: "POST", body: { exchange_token: exchangeToken, code_verifier: codeVerifier } },
  );
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = undefined;
  }
  if (
    response.status === 403 &&
    isRecord(payload) &&
    payload["error_code"] === MISTRAL_WORKSPACE_DENIED_ERROR_CODE
  ) {
    return undefined;
  }
  if (!response.ok) {
    throw new AuthError(
      "server_error",
      `Mistral sign-in exchange failed with status ${response.status}`,
    );
  }
  const apiKey =
    isRecord(payload) && typeof payload["api_key"] === "string" ? payload["api_key"].trim() : "";
  if (apiKey === "") {
    throw new AuthError("protocol_error", "Mistral sign-in exchange response is missing api_key");
  }
  return apiKey;
}

/** Mutable poll state held by the engine session (process id, verifier, failure count, interval). */
export interface MistralPollState {
  readonly processId: string;
  readonly pollUrl: string;
  readonly codeVerifier: Secret;
  failures: number;
  intervalMs: number;
}

export type MistralPollOutcome =
  | { readonly status: "pending"; readonly intervalSeconds?: number }
  | {
      readonly status: "complete";
      readonly credential: OAuthCredential;
      readonly apiKey: Secret;
    }
  | { readonly status: "denied" }
  | { readonly status: "expired" };

/** 一次轮询（同 oh-my-pi pollMistralVibeSignIn）：410 过期、429 退避、状态机 pending/completed/expired/denied/error。 */
export async function pollMistralOnce(
  deps: { readonly fetch: FetchLike; readonly now: () => number },
  state: MistralPollState,
): Promise<MistralPollOutcome> {
  let response: Response;
  try {
    response = await mistralRequest(deps.fetch, state.pollUrl, { method: "GET" });
  } catch (error) {
    if (++state.failures < MISTRAL_MAX_CONSECUTIVE_FAILURES) return { status: "pending" };
    throw error;
  }
  if (response.status === 410) return { status: "expired" };
  if (response.status === 429) {
    state.failures = 0;
    const retryAfter = response.headers.get("retry-after");
    const retryMs = retryAfter === null ? undefined : parseRetryAfterMs(retryAfter, deps.now());
    state.intervalMs =
      retryMs === undefined ? state.intervalMs : Math.min(Math.max(retryMs, 1000), 30_000);
    return { status: "pending", intervalSeconds: state.intervalMs / 1000 };
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = undefined;
  }
  const record = response.ok && isRecord(payload) ? payload : undefined;
  if (record === undefined) {
    if (++state.failures < MISTRAL_MAX_CONSECUTIVE_FAILURES) return { status: "pending" };
    throw new AuthError(
      "server_error",
      `Mistral sign-in status unavailable with status ${response.status}`,
    );
  }
  state.failures = 0;
  const status = typeof record["status"] === "string" ? record["status"] : undefined;
  switch (status) {
    case "pending":
      return { status: "pending" };
    case "completed": {
      const exchangeToken =
        typeof record["exchange_token"] === "string" ? record["exchange_token"].trim() : "";
      if (exchangeToken === "") {
        throw new AuthError(
          "protocol_error",
          "Mistral sign-in completed without an exchange token",
        );
      }
      const apiKey = await exchangeMistralApiKey(
        deps.fetch,
        state.processId,
        exchangeToken,
        state.codeVerifier.reveal(),
      );
      if (apiKey === undefined) return { status: "denied" };
      const secret = new Secret(apiKey);
      return {
        status: "complete",
        credential: {
          kind: "oauth",
          accessToken: secret,
          expiresAt: deps.now() + MISTRAL_API_KEY_TTL_MS,
          scopes: [],
          tokenType: "Bearer",
        },
        apiKey: secret,
      };
    }
    case "expired":
      return { status: "expired" };
    case "denied":
      return { status: "denied" };
    case "error":
      throw new AuthError("server_error", "Mistral sign-in failed");
    default:
      throw new AuthError("protocol_error", "Mistral sign-in returned an unknown state");
  }
}
