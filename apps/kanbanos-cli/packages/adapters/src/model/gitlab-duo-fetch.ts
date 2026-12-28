// Provenance: exchange flow and proxy URLs ported from oh-my-pi packages/ai/src/providers/gitlab-duo.ts
// (MIT, Copyright (c) 2025 Mario Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.).
//
// GitLab Duo Agent 适配：用登录凭据（GitLab OAuth access token，经 materialize 为 apiKey）
// POST direct_access 换取 duo token + 注入头（同 oh-my-pi providers/gitlab-duo.ts），
// 并把 anthropic SDK 的请求改写到 anthropic proxy（头：duo 头在前、请求头覆盖，但丢弃 SDK 的
// x-api-key / Authorization，避免把 GitLab token 发给 proxy 或被 duo 头叠加）。
// token 按 PAT 在模块级缓存 25 分钟（DIRECT_ACCESS_TTL_MS），错误信息不回显响应体。

const GITLAB_COM_URL = "https://gitlab.com";
const GITLAB_ANTHROPIC_PROXY_BASE_URL = "https://cloud.gitlab.com/ai/v1/proxy/anthropic/";
const DIRECT_ACCESS_TTL_MS = 25 * 60 * 1000;

interface DirectAccessToken {
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: number;
}

const directAccessCache = new Map<string, DirectAccessToken>();
const directAccessInflight = new Map<string, Promise<DirectAccessToken>>();
const DIRECT_ACCESS_CACHE_LIMIT = 32;

/** 缓存键用 SHA-256 摘要而非原始 PAT：PAT 不以明文键驻留模块级 Map（同 oh-my-pi 的键纪律收紧）。 */
async function cacheKeyFor(gitlabAccessToken: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(gitlabAccessToken));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function exchangeGitLabDuoToken(
  fetchFn: typeof fetch,
  gitlabAccessToken: string,
  signal?: AbortSignal,
): Promise<DirectAccessToken> {
  const cacheKey = await cacheKeyFor(gitlabAccessToken);
  const cached = directAccessCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > Date.now()) return cached;
  const inflight = directAccessInflight.get(cacheKey);
  if (inflight !== undefined) return inflight;
  const promise = exchangeGitLabDuoTokenUncached(fetchFn, gitlabAccessToken, signal, cacheKey);
  directAccessInflight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    directAccessInflight.delete(cacheKey);
  }
}

async function exchangeGitLabDuoTokenUncached(
  fetchFn: typeof fetch,
  gitlabAccessToken: string,
  signal: AbortSignal | undefined,
  cacheKey: string,
): Promise<DirectAccessToken> {
  let response: Response;
  try {
    response = await fetchFn(`${GITLAB_COM_URL}/api/v4/ai/third_party_agents/direct_access`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${gitlabAccessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ feature_flags: { DuoAgentPlatformNext: true } }),
      ...(signal === undefined ? {} : { signal }),
    });
  } catch {
    throw new Error("GitLab Duo token exchange failed");
  }
  if (!response.ok) {
    throw new Error(
      response.status === 403
        ? "GitLab Duo access denied. Ensure Duo is enabled for this account."
        : `GitLab Duo token exchange failed with status ${response.status}`,
    );
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("GitLab Duo token exchange response is unreadable");
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new Error("GitLab Duo token exchange response is malformed");
  }
  const record = payload as Record<string, unknown>;
  if (typeof record["token"] !== "string" || record["token"] === "") {
    throw new Error("GitLab Duo token exchange response is missing token");
  }
  if (
    typeof record["headers"] !== "object" ||
    record["headers"] === null ||
    Array.isArray(record["headers"])
  ) {
    throw new Error("GitLab Duo token exchange response is missing headers");
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(record["headers"] as Record<string, unknown>)) {
    if (typeof value === "string") headers[name] = value;
  }
  const token: DirectAccessToken = Object.freeze({
    headers: Object.freeze(headers),
    expiresAt: Date.now() + DIRECT_ACCESS_TTL_MS,
  });
  if (directAccessCache.size >= DIRECT_ACCESS_CACHE_LIMIT) {
    const oldest = directAccessCache.keys().next().value;
    if (oldest !== undefined) directAccessCache.delete(oldest);
  }
  directAccessCache.set(cacheKey, token);
  return token;
}

function mergeDuoHeaders(
  duoHeaders: Readonly<Record<string, string>>,
  requestHeaders: Headers,
): Headers {
  const merged = new Headers(duoHeaders);
  for (const [name, value] of requestHeaders) {
    const lower = name.toLowerCase();
    if (lower === "authorization" || lower === "x-api-key") continue;
    merged.set(name, value);
  }
  return merged;
}

/**
 * 包裹 anthropic 兼容 fetch：每次请求先换取（缓存）duo token，再把 URL 改写到 anthropic proxy
 * 并合并 duo 头（剥离 SDK 的 PAT 认证头）。exchange 走 `exchangeFetch`（底层 transport），
 * 实际请求走 `underlying`（compat fetch 之后的外层）。
 */
export function createGitLabDuoFetch(
  underlying: typeof fetch,
  exchangeFetch: typeof fetch,
  gitlabAccessToken: string,
): typeof fetch {
  return async (input, init) => {
    const rawUrl = input instanceof Request ? input.url : input.toString();
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new Error("GitLab Duo fetch received an invalid URL");
    }
    const token = await exchangeGitLabDuoToken(exchangeFetch, gitlabAccessToken, init?.signal ?? undefined);
    const requestHeaders = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers !== undefined) {
      for (const [name, value] of new Headers(init.headers)) requestHeaders.set(name, value);
    }
    const headers = mergeDuoHeaders(token.headers, requestHeaders);
    // F-32: the body forwarded below may be stripped/rewritten by the
    // compat+strip layers under `underlying`, changing its byte length;
    // a stale caller content-length must never be forwarded with it
    // (fetch recomputes it for the replayed known-length body).
    headers.delete("content-length");
    const rewritten = new URL(
      `${GITLAB_ANTHROPIC_PROXY_BASE_URL}${url.pathname.replace(/^\/+/, "")}${url.search}`,
    );
    if (input instanceof Request) {
      // F-33: pass merged headers at construction (whole-table replacement)
      // instead of mutating request.headers: under the fetch Headers guard
      // for a Request, forbidden headers (content-length/authorization)
      // cannot be deleted/overwritten via the Headers API in undici-style
      // implementations, so a stale caller content-length carried on the
      // cloned Request would survive. Merged headers already drop
      // content-length/authorization/x-api-key (see mergeDuoHeaders/delete).
      // F-33: a stream body needs duplex:"half" at every Request
      // construction in Node/undici; without it construction throws (and
      // with a disturbed stream the compat/strip layers below could then
      // never read the body they must inspect). The strip fetch under
      // compat(strippedFetch) reads this Request via clone() and replays
      // the stripped text, so the body reaches the proxy stripped.
      const streamBody = input.body !== null;
      // F-32: preserve the original Request's (init-overridable) mode/
      // credentials/cache/referrer/referrerPolicy/integrity/keepalive/signal
      // on every reconstruction branch, and force redirect:"error" like the
      // other credentialed shims — inheriting a follow redirect would resend
      // the rewritten body (and duo headers) to the redirect target.
      const preserved = {
        method: init?.method ?? input.method,
        mode: init?.mode ?? input.mode,
        credentials: init?.credentials ?? input.credentials,
        cache: init?.cache ?? input.cache,
        referrer: init?.referrer ?? input.referrer,
        referrerPolicy: init?.referrerPolicy ?? input.referrerPolicy,
        integrity: init?.integrity ?? input.integrity,
        keepalive: init?.keepalive ?? input.keepalive,
        signal: init?.signal ?? input.signal,
      };
      const initBody = init?.body;
      let request: Request;
      if (initBody != null) {
        const isStream = initBody instanceof ReadableStream;
        request = new Request(rewritten, { ...preserved, headers, body: initBody, redirect: "error", ...(isStream ? { duplex: "half" } : {}) } as RequestInit & { duplex?: string });
      } else if (streamBody) {
        const base = new Request(rewritten, { ...preserved, headers, body: input.body, redirect: "error", duplex: "half" } as RequestInit & { duplex?: string });
        request = new Request(base, { headers, redirect: "error", duplex: "half" } as RequestInit & { duplex?: string });
      } else {
        const base = new Request(rewritten, { ...preserved, headers, redirect: "error" });
        request = new Request(base, { headers, redirect: "error" });
      }
      // 不透传 init：init 会覆盖已清理的 Request 头（PAT 可能被重新带上）。
      return underlying(request);
    }
    return underlying(rewritten, { ...init, headers });
  };
}
