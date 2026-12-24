import { AuthError } from "#auth/errors";
import { isRecord } from "#auth/util";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface HttpResult {
  readonly status: number;
  readonly ok: boolean;
  readonly body: unknown;
  readonly retryAfterMs: number | undefined;
}

/** One hour: a server-supplied wait longer than this is not honoured literally. */
export const MAX_RETRY_AFTER_MS = 3_600_000;

export function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    // Clamp before multiplying out: an unbounded digit string would otherwise
    // yield Infinity (or an absurd wait), which timer scheduling clamps to ~1ms
    // and would hammer the rate-limited endpoint instead of backing off.
    return Math.min(Number(trimmed) * 1000, MAX_RETRY_AFTER_MS);
  }
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.min(Math.max(0, date - nowMs), MAX_RETRY_AFTER_MS);
}

/** Hard cap on a token-endpoint response body; anything larger is a protocol error. */
export const MAX_RESPONSE_BODY_BYTES = 1_048_576;

/**
 * Reads a response body with a byte cap, cancelling the stream once the cap is exceeded.
 * The reader is also cancelled on `signal` abort, so a FetchLike that ignores its
 * AbortSignal cannot leave a pending read behind once the deadline race settles.
 */
async function readBodyBounded(response: Response, signal?: AbortSignal): Promise<string> {
  if (response.body === null) {
    // A null body carries no bytes by definition; never fall back to text()
    // here, which would buffer an unbounded payload before any cap could apply
    // on a non-conforming FetchLike. A declared length above the cap is a
    // protocol error even though no stream is exposed.
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BODY_BYTES) {
      throw new AuthError("protocol_error", "token endpoint response is too large");
    }
    return "";
  }
  const reader = response.body.getReader();
  const cancelOnAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  if (signal?.aborted === true) {
    cancelOnAbort();
  } else {
    signal?.addEventListener("abort", cancelOnAbort, { once: true });
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new AuthError("protocol_error", "token endpoint response is too large");
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", cancelOnAbort);
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export interface BoundedFetchOptions {
  /** Bound for the whole request, body read included. */
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

/**
 * One request with a deadline that covers the response body and a body-size cap. Returns a
 * buffered Response, so callers read it without any further network wait. Network failures and
 * timeouts become AuthError("offline"); no cause is retained.
 */
export async function boundedFetch(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  options: BoundedFetchOptions,
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  let rejectDeadline: ((error: AuthError) => void) | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    rejectDeadline = reject;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    rejectDeadline?.(new AuthError("offline", "network request timed out"));
  }, options.timeoutMs);
  timer.unref?.();
  const forwardAbort = (): void => controller.abort();
  if (options.signal?.aborted === true) {
    controller.abort();
  } else {
    options.signal?.addEventListener("abort", forwardAbort, { once: true });
  }
  const cleanup = (): void => {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", forwardAbort);
  };
  // The deadline is RACED against the fetch, not only signalled into it: a FetchLike
  // that ignores its AbortSignal still cannot hang the caller (and, through it, the
  // refresh lock) past timeoutMs.
  let response: Response;
  try {
    response = await Promise.race([fetchFn(url, { ...init, signal: controller.signal }), deadline]);
  } catch {
    cleanup();
    if (timedOut) {
      throw new AuthError("offline", "network request timed out");
    }
    if (options.signal?.aborted === true) {
      throw new AuthError("aborted", "request aborted");
    }
    throw new AuthError("offline", "network request failed");
  }
  let text: string;
  try {
    text = await Promise.race([readBodyBounded(response, controller.signal), deadline]);
  } catch (error) {
    if (timedOut) {
      throw new AuthError("offline", "network response timed out");
    }
    // Deliberate AuthErrors from the bounded read (e.g. the body-size cap's
    // protocol_error) keep their code; only transport failures become "offline".
    if (error instanceof AuthError) throw error;
    throw new AuthError("offline", "network response could not be read");
  } finally {
    cleanup();
  }
  const buffered = new Response(text === "" ? null : text, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  // The Response constructor drops url/redirected/type (and trailers); restore the
  // read-only fields callers may inspect so buffering is not observable there.
  for (const [key, value] of [
    ["url", response.url],
    ["redirected", response.redirected],
    ["type", response.type],
  ] as const) {
    try {
      Object.defineProperty(buffered, key, { value, configurable: true });
    } catch {
      // A non-extensible Response keeps constructor defaults; status/headers/body are intact.
    }
  }
  return buffered;
}

export interface PostFormOptions {
  readonly now: () => number;
  readonly signal?: AbortSignal;
  /** Per-request timeout. Default DEFAULT_REQUEST_TIMEOUT_MS. */
  readonly timeoutMs?: number;
  /** Extra request headers from a provider login rule (e.g. `x-api-version`); never carries secrets. */
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Default bound for one form POST, body read included. It stays well under the refresh
 * lock's 30s stale window, so a hung token endpoint can never outlive the lock that
 * serialises refresh across processes.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

/** POSTs an urlencoded form. Network failures become AuthError("offline"); no cause is retained. */
export async function postForm(
  fetchFn: FetchLike,
  url: string,
  params: Readonly<Record<string, string>>,
  options: PostFormOptions,
): Promise<HttpResult> {
  const response = await boundedFetch(
    fetchFn,
    url,
    {
      method: "POST",
      headers: {
        ...options.headers,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams(params).toString(),
    },
    {
      timeoutMs: options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  );
  const text = await response.text();
  let body: unknown;
  try {
    body = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  return {
    status: response.status,
    ok: response.ok,
    body,
    retryAfterMs: parseRetryAfter(response.headers.get("retry-after"), options.now()),
  };
}

const KNOWN_OAUTH_ERRORS: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "authorization_pending",
  "slow_down",
  "access_denied",
  "expired_token",
  "temporarily_unavailable",
  "server_error",
  "bad_verification_code",
  "incorrect_client_credentials",
  "incorrect_device_code",
]);

/**
 * Returns the RFC 6749 `error` code of a response body, restricted to a known allow-list so
 * server-controlled text is never echoed. Returns undefined when the body has no `error`.
 */
export function oauthErrorCode(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const code = body["error"];
  if (typeof code !== "string") return undefined;
  return KNOWN_OAUTH_ERRORS.has(code) ? code : "unknown_error";
}

/** Maps a failed OAuth endpoint response to an AuthError. Never includes server-provided text. */
export function throwForOAuthFailure(result: HttpResult, endpointLabel: string): never {
  if (result.status === 429) {
    throw new AuthError("rate_limited", `${endpointLabel} rate limited the request`, {
      retryAfterMs: result.retryAfterMs,
    });
  }
  const code = oauthErrorCode(result.body);
  if (code === "invalid_grant") {
    throw new AuthError(
      "reauth_required",
      "the authorization grant was rejected or has been revoked; sign in again",
    );
  }
  if (code === "invalid_client" || code === "unauthorized_client" || result.status === 401) {
    throw new AuthError(
      "invalid_credential",
      `${endpointLabel} rejected the client credentials (${code ?? "HTTP 401"})`,
    );
  }
  if (result.status >= 500 || code === "temporarily_unavailable" || code === "server_error") {
    throw new AuthError("server_error", `${endpointLabel} is unavailable (HTTP ${result.status})`, {
      retryAfterMs: result.retryAfterMs,
    });
  }
  throw new AuthError(
    "protocol_error",
    `${endpointLabel} rejected the request (HTTP ${result.status}${code === undefined ? "" : `, ${code}`})`,
  );
}
