// Cursor 登录（oh-my-pi loginCursor）：无网络 begin（PKCE + uuid 深控链接），轮询 auth/poll 拿
// access/refresh token 对；到期时间取 access token JWT 的 exp（减 5 分钟时钟偏移），解析失败回落 1h。
// GetMe 资料补全（email）在 oh-my-pi 是尽力而为、失败忽略；KanbanOS 凭据不存 email,故跳过。
import { AuthError } from "#auth/errors";
import type { FetchLike } from "#auth/oauth/http";
import { Secret } from "#auth/secret";
import type { OAuthCredential } from "#auth/credential";
import { isRecord } from "#auth/util";

const CURSOR_LOGIN_URL = "https://cursor.com/loginDeepControl";
const CURSOR_POLL_URL = "https://api2.cursor.sh/auth/poll";
const CURSOR_REQUEST_TIMEOUT_MS = 15_000;
const CURSOR_EXPIRY_SKEW_MS = 5 * 60 * 1000;
const CURSOR_FALLBACK_TTL_MS = 3600 * 1000;

/** 原生 custom 登录流（Cursor：深控链接 + auth/poll 轮询）。 */
export interface ProviderCursorLoginFlow {
  readonly kind: "cursor-login";
  readonly providerId: string;
  readonly timeoutMs?: number;
}

/** 由注入的随机字节生成 RFC 4122 v4 uuid（避免直接依赖全局 crypto 以便测试确定性）。 */
export function cursorUuidFromBytes(bytes: Uint8Array): string {
  const b = new Uint8Array(16);
  b.set(bytes.slice(0, 16));
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...b].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function cursorLoginUrl(challenge: string, uuid: string): string {
  const params = new URLSearchParams({
    challenge,
    uuid,
    mode: "login",
    redirectTarget: "cli",
  });
  return `${CURSOR_LOGIN_URL}?${params.toString()}`;
}

/**
 * 上游协议要求 verifier 以查询参数发送（GET api2.cursor.sh/auth/poll?uuid&verifier,同 oh-my-pi）。
 * 显式接受的风险：查询串可能被代理/日志记录；缓解措施:引擎从不记录该 URL（错误均为通用文案）、
 * verifier 为单会话短时凭据且登录完成后即失效。本仓库其余登录流均未采用此形状,仅 Cursor 例外。
 */
export function cursorPollUrl(uuid: string, verifier: Secret): string {
  const params = new URLSearchParams({ uuid, verifier: verifier.reveal() });
  return `${CURSOR_POLL_URL}?${params.toString()}`;
}

/** GET auth/poll；网络失败统一 offline（轮询层按连续失败计数处理）。 */
export async function fetchCursorPoll(fetchFn: FetchLike, url: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CURSOR_REQUEST_TIMEOUT_MS);
  timer.unref?.();
  try {
    return await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
  } catch {
    throw new AuthError("offline", "Cursor sign-in request failed");
  } finally {
    clearTimeout(timer);
  }
}

export interface CursorPollTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
}

/** poll 成功响应 {accessToken, refreshToken}（驼峰,同 oh-my-pi pollCursorAuth）。 */
export function parseCursorPollTokens(body: unknown): CursorPollTokens {
  if (!isRecord(body)) {
    throw new AuthError("protocol_error", "Cursor sign-in response is unreadable");
  }
  const accessToken = body["accessToken"];
  const refreshToken = body["refreshToken"];
  if (
    typeof accessToken !== "string" ||
    accessToken === "" ||
    typeof refreshToken !== "string" ||
    refreshToken === ""
  ) {
    throw new AuthError("protocol_error", "Cursor sign-in response is incomplete");
  }
  return { accessToken, refreshToken };
}

/** access token JWT 的 exp（减 5 分钟偏移）；不可读时回落 now+1h（同 oh-my-pi getTokenExpiry）。 */
export function cursorTokenExpiry(accessToken: string, nowMs: number): number {
  const parts = accessToken.split(".");
  if (parts.length === 3) {
    try {
      const parsed: unknown = JSON.parse(
        Buffer.from(parts[1] ?? "", "base64url").toString("utf-8"),
      );
      if (isRecord(parsed) && typeof parsed["exp"] === "number") {
        // 过期时间已在过去时钳到 now（保持已过期语义,供刷新逻辑立即判定）,不回落伪造 TTL。
        return Math.max(parsed["exp"] * 1000 - CURSOR_EXPIRY_SKEW_MS, nowMs);
      }
    } catch {
      // fall through to the default TTL
    }
  }
  return nowMs + CURSOR_FALLBACK_TTL_MS;
}

/** Mutable poll state held by the engine session (uuid, verifier, failure count, backoff interval). */
export interface CursorPollState {
  readonly uuid: string;
  readonly verifier: Secret;
  failures: number;
  intervalMs: number;
}

export type CursorPollOutcome =
  | { readonly status: "pending"; readonly intervalSeconds?: number }
  | { readonly status: "complete"; readonly credential: OAuthCredential };

/** 一次轮询（同 oh-my-pi pollCursorAuth）：404 待确认并退避（×1.2 封顶 10s），其余错误连续 3 次失败才抛。 */
export async function pollCursorOnce(
  deps: { readonly fetch: FetchLike; readonly now: () => number },
  state: CursorPollState,
): Promise<CursorPollOutcome> {
  let response: Response;
  try {
    response = await fetchCursorPoll(deps.fetch, cursorPollUrl(state.uuid, state.verifier));
  } catch (error) {
    if (++state.failures < 3) return { status: "pending" };
    throw error;
  }
  if (response.status === 404) {
    state.failures = 0;
    state.intervalMs = Math.min(state.intervalMs * 1.2, 10_000);
    return { status: "pending", intervalSeconds: Math.ceil(state.intervalMs / 1000) };
  }
  if (!response.ok) {
    if (++state.failures < 3) return { status: "pending" };
    throw new AuthError(
      "server_error",
      `Cursor sign-in polling failed with status ${response.status}`,
    );
  }
  state.failures = 0;
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    if (++state.failures < 3) return { status: "pending" };
    throw new AuthError("protocol_error", "Cursor sign-in response is unreadable");
  }
  const tokens = parseCursorPollTokens(body);
  return {
    status: "complete",
    credential: {
      kind: "oauth",
      accessToken: new Secret(tokens.accessToken),
      refreshToken: new Secret(tokens.refreshToken),
      expiresAt: cursorTokenExpiry(tokens.accessToken, deps.now()),
      scopes: [],
      tokenType: "Bearer",
    },
  };
}
