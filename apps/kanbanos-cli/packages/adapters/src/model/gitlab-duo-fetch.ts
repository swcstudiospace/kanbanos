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

async function exchangeGitLabDuoToken(
  fetchFn: typeof fetch,
  gitlabAccessToken: string,
  signal?: AbortSignal,
): Promise<DirectAccessToken> {
  const cached = directAccessCache.get(gitlabAccessToken);
  if (cached !== undefined && cached.expiresAt > Date.now()) return cached;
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
  directAccessCache.set(gitlabAccessToken, token);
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
      return underlying(input, init);
    }
    const token = await exchangeGitLabDuoToken(exchangeFetch, gitlabAccessToken, init?.signal);
    const headers = mergeDuoHeaders(
      token.headers,
      new Headers(input instanceof Request ? input.headers : init?.headers),
    );
    const rewritten = new URL(
      `${GITLAB_ANTHROPIC_PROXY_BASE_URL}${url.pathname.replace(/^\/+/, "")}${url.search}`,
    );
    if (input instanceof Request) {
      const request = new Request(rewritten, input);
      request.headers.delete("x-api-key");
      request.headers.delete("authorization");
      for (const [name, value] of headers) request.headers.set(name, value);
      return underlying(request, init);
    }
    return underlying(rewritten, { ...init, headers });
  };
}
