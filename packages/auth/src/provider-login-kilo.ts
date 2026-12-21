// Kilo 自定义设备授权流（oh-my-pi loginKilo）：POST /codes 拿 user code，GET /codes/<code> 轮询。
// 从 provider-login.ts 拆出以保持文件行数上限；轮询状态机在登录引擎的 pollKilo。
import { AuthError } from "#auth/errors";
import type { FetchLike } from "#auth/oauth/http";
import { isRecord } from "#auth/util";

export const KILO_DEVICE_AUTH_BASE_URL = "https://api.kilo.ai/api/device-auth";
export const KILO_POLL_INTERVAL_MS = 5000;
export const KILO_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const KILO_REQUEST_TIMEOUT_MS = 15_000;

/** Kilo 自定义设备授权流（oh-my-pi loginKilo）：POST /codes 拿 user code，GET /codes/<code> 轮询。 */
export interface ProviderKiloDeviceAuthFlow {
  readonly kind: "kilo-device-auth";
  readonly providerId: string;
  readonly timeoutMs?: number;
}

export interface KiloDeviceCode {
  readonly code: string;
  readonly verificationUrl: string;
  readonly expiresInSec: number;
}

export async function kiloRequest(
  fetchFn: FetchLike,
  url: string,
  init: { readonly method: "GET" | "POST"; readonly headers: Readonly<Record<string, string>> },
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), KILO_REQUEST_TIMEOUT_MS);
  timer.unref?.();
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } catch {
    throw new AuthError("offline", "Kilo device authorization request failed");
  } finally {
    clearTimeout(timer);
  }
}

/** POST /api/device-auth/codes -> { code, verificationUrl, expiresIn }. */
export async function requestKiloDeviceCode(fetchFn: FetchLike): Promise<KiloDeviceCode> {
  const response = await kiloRequest(fetchFn, `${KILO_DEVICE_AUTH_BASE_URL}/codes`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
  });
  if (response.status === 429) {
    throw new AuthError("rate_limited", "Kilo device authorization is rate limited");
  }
  if (!response.ok) {
    throw new AuthError(
      "server_error",
      `Kilo device authorization failed with status ${response.status}`,
    );
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new AuthError("protocol_error", "Kilo device authorization response is unreadable");
  }
  const record = isRecord(payload) ? payload : {};
  const code = typeof record["code"] === "string" ? record["code"].trim() : "";
  const verificationUrl =
    typeof record["verificationUrl"] === "string" ? record["verificationUrl"].trim() : "";
  const expiresInSec =
    typeof record["expiresIn"] === "number" && Number.isFinite(record["expiresIn"])
      ? record["expiresIn"]
      : undefined;
  if (code === "" || verificationUrl === "" || expiresInSec === undefined || expiresInSec <= 0) {
    throw new AuthError("protocol_error", "Kilo device authorization response is incomplete");
  }
  return { code, verificationUrl, expiresInSec };
}
