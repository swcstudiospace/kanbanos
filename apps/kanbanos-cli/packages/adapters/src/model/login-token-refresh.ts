// 登录 provider 的运行时 token 刷新：materialize 时写入 Personal Provider 的 apiKey 是静态的，
// 登录凭据在共享凭据库（provider:<loginId>:*）才是可轮换的事实来源。请求前钩子经此解析新鲜 access
// token：未过期直接用库内值；过期则用 refresh_token 换取并 CAS 写回（expected=旧 refresh），
// 防止双进程同时轮换把新 refresh token 冲掉。无凭据/无 refresh 时返回 undefined（调用方走重新登录错误）。
import type { RegistryProviderConfig } from "@kanbanos/provider";
import {
  createSharedKanbanOSCredentialStore,
  type SharedKanbanOSCredentialStore,
} from "../auth/shared-credentials.js";

const REFRESH_SKEW_MS = 60_000;
const REFRESH_TIMEOUT_MS = 15_000;

interface LoginRefreshSpec {
  readonly loginProviderId: string;
  /** 缺省时用登录落盘的 client_id。 */
  readonly clientId?: string;
  /** 缺省仅限 xAI（OIDC discovery）：用登录落盘的 token_endpoint，且主机必须是 auth.x.ai。 */
  readonly tokenEndpoint?: (endpoint: string | undefined) => string;
  /** 模板也供用户手填 API key：只有静态 key 就是登录签发的 token 时才接管。 */
  readonly sharedTemplate?: boolean;
}

/** refresh_token 只发往代码固定的端点；凭据库里的值不能改变目标主机。 */
function sharedSpec(loginProviderId: string, tokenEndpoint?: string): LoginRefreshSpec {
  return {
    loginProviderId,
    sharedTemplate: true,
    ...(tokenEndpoint === undefined ? {} : { tokenEndpoint: () => tokenEndpoint }),
  };
}

const KIMI_CN_TOKEN_ENDPOINT = "https://auth.kimi.com/api/oauth/token";
const KIMI_GLOBAL_TOKEN_ENDPOINT = "https://auth.kimi.ai/api/oauth/token";
const GITLAB_TOKEN_ENDPOINT = "https://gitlab.com/oauth/token";

/** Built-in 模板 id -> 登录 provider 刷新规格（登录签发会过期的 token 且带 refresh_token 的模板）。 */
const LOGIN_REFRESH_SPECS_BY_TEMPLATE: Readonly<Record<string, LoginRefreshSpec>> = {
  "omp-snowflake-messages": {
    loginProviderId: "snowflake",
    clientId: "LOCAL_APPLICATION",
    tokenEndpoint: (endpoint) => `${endpoint ?? ""}/oauth/token-request`,
  },
  "omp-snowflake-chat": {
    loginProviderId: "snowflake",
    clientId: "LOCAL_APPLICATION",
    tokenEndpoint: (endpoint) => `${endpoint ?? ""}/oauth/token-request`,
  },
  "omp-openai-codex": {
    loginProviderId: "openai-codex",
    clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    tokenEndpoint: () => "https://auth.openai.com/oauth/token",
  },
  xai: sharedSpec("xai-oauth"),
  "kimi-code-cn": sharedSpec("kimi-code", KIMI_CN_TOKEN_ENDPOINT),
  "kimi-code-intl": sharedSpec("kimi-code-global", KIMI_GLOBAL_TOKEN_ENDPOINT),
  "omp-gitlab-duo-chat": sharedSpec("gitlab-duo", GITLAB_TOKEN_ENDPOINT),
  "omp-gitlab-duo-messages": sharedSpec("gitlab-duo", GITLAB_TOKEN_ENDPOINT),
  "omp-gitlab-duo-responses": sharedSpec("gitlab-duo", GITLAB_TOKEN_ENDPOINT),
  "omp-gitlab-duo-agent": sharedSpec("gitlab-duo-agent", GITLAB_TOKEN_ENDPOINT),
};

/** templateId 属于 Registry Provider，不在 RegistryProviderConfig 上，需由调用方补齐。 */
type LoginProviderRef = Pick<RegistryProviderConfig, "access"> & { readonly templateId?: string };

export function loginRefreshSpecFor(provider: LoginProviderRef): LoginRefreshSpec | undefined {
  if (provider.access.type !== "api-key" || !provider.templateId) return undefined;
  return LOGIN_REFRESH_SPECS_BY_TEMPLATE[provider.templateId];
}

export interface LoginRefreshDeps {
  readonly store: Pick<SharedKanbanOSCredentialStore, "loadMany" | "updateMany">;
  readonly fetchFn: typeof fetch;
  readonly now: () => number;
  /** 库内查无任何凭据条目时的回退（模板建的静态 key provider，从未走登录物化）。 */
  readonly staticFallback?: string;
}

function credentialKeys(loginProviderId: string): readonly string[] {
  const prefix = `provider:${loginProviderId}`;
  return [
    `${prefix}:access_token`,
    `${prefix}:refresh_token`,
    `${prefix}:expires_at`,
    `${prefix}:scopes`,
    `${prefix}:endpoint`,
    `${prefix}:client_id`,
    `${prefix}:token_endpoint`,
    `${prefix}:login_access_token`,
  ];
}

function isSnowflakeEndpoint(endpoint: string | null | undefined): boolean {
  if (typeof endpoint !== "string" || endpoint === "") return false;
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" && url.hostname.endsWith(".snowflakecomputing.com");
  } catch {
    return false;
  }
}

function xaiTokenEndpoint(endpoint: string | null | undefined): string | undefined {
  if (!endpoint) return undefined;
  try {
    const url = new URL(endpoint);
    const host = url.hostname.toLowerCase();
    // 根因（PR #125 F-23）：任意 *.x.ai 子域都被接受；只认登录时 OIDC discovery 的主机。
    return url.protocol === "https:" && host === "auth.x.ai" ? endpoint : undefined;
  } catch {
    return undefined;
  }
}

function isFresh(
  stored: Readonly<Record<string, string | null>>,
  keyPrefix: string,
  nowMs: number,
): boolean {
  const expiresAt = Number(stored[`${keyPrefix}:expires_at`]);
  return Number.isFinite(expiresAt) && expiresAt > nowMs + REFRESH_SKEW_MS;
}

/** 同一登录 provider 在途的刷新：并发请求共享一次轮换，避免败者拿到 invalid_grant。 */
const refreshInflight = new Map<string, Promise<string | undefined>>();

/** 调用方取消只结束自己的等待，不取消共享的刷新请求。 */
function waitUnlessAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const onAbort = () => reject(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  return promise;
}

/**
 * 返回当前有效的 access token；需要刷新时换取并 CAS 写回。
 * 返回 undefined 表示无可用凭据（未登录/无 refresh/refresh 被拒），调用方应提示重新登录。
 */
export async function resolveFreshLoginAccessToken(
  deps: LoginRefreshDeps,
  spec: LoginRefreshSpec,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const prefix = `provider:${spec.loginProviderId}`;
  const stored = await deps.store.loadMany(credentialKeys(spec.loginProviderId));
  const accessKey = `${prefix}:access_token`;
  // 根因（PR #125 F-19）：旧登录没有 login_access_token，闸门恒不相等，过期 token 被永远返回且
  // 不提示重新登录。旧数据里 access_token 就是登录签发的 token（旧版对这些模板不做刷新）。
  const loginIssued = stored[`${prefix}:login_access_token`] ?? stored[accessKey];
  if (spec.sharedTemplate && deps.staticFallback !== loginIssued) {
    return deps.staticFallback;
  }
  if (stored[accessKey] && isFresh(stored, prefix, deps.now())) {
    return stored[accessKey]!;
  }
  if (!stored[`${prefix}:refresh_token`]) {
    // 库内从未登录过（无 access 也无 refresh）时回退配置静态 key，不硬断；
    // 有条目但 refresh 缺失（真登录态损坏）仍走 undefined 重新登录。
    // 根因（PR #125 F-21）：共享模板走到这里时静态 key 就是那枚过期的登录 token，不能回退给它。
    const hadEntry = stored[accessKey] !== null && stored[accessKey] !== undefined;
    return hadEntry ? undefined : deps.staticFallback;
  }
  // 根因：并发请求各自用同一枚轮换型 refresh token 换取，败者误报需要重新登录。
  let pending = refreshInflight.get(spec.loginProviderId);
  if (!pending) {
    pending = refreshLoginAccessToken(deps, spec).finally(() =>
      refreshInflight.delete(spec.loginProviderId),
    );
    refreshInflight.set(spec.loginProviderId, pending);
  }
  return waitUnlessAborted(pending, signal);
}

/** 共享的换取与 CAS 写回；只受自身超时约束。进入后重读库，避免用到已被消费的 refresh token。 */
async function refreshLoginAccessToken(
  deps: LoginRefreshDeps,
  spec: LoginRefreshSpec,
): Promise<string | undefined> {
  const prefix = `provider:${spec.loginProviderId}`;
  const keys = credentialKeys(spec.loginProviderId);
  let stored = await deps.store.loadMany(keys);
  const accessKey = `${prefix}:access_token`;
  const refreshKey = `${prefix}:refresh_token`;
  if (stored[accessKey] && isFresh(stored, prefix, deps.now())) return stored[accessKey]!;
  const refreshToken = stored[refreshKey];
  if (!refreshToken) return undefined;
  if (spec.loginProviderId === "snowflake" && !isSnowflakeEndpoint(stored[`${prefix}:endpoint`])) {
    return undefined;
  }

  const clientId = spec.clientId ?? stored[`${prefix}:client_id`];
  const tokenEndpoint = spec.tokenEndpoint
    ? spec.tokenEndpoint(stored[`${prefix}:endpoint`] ?? undefined)
    : xaiTokenEndpoint(stored[`${prefix}:token_endpoint`]);
  if (!clientId || !tokenEndpoint) return undefined;

  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
  });
  const scopes = stored[`${prefix}:scopes`];
  if (scopes) form.set("scope", scopes);

  let response: Response;
  try {
    response = await deps.fetchFn(tokenEndpoint, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
  } catch {
    throw new Error("Login token refresh request failed");
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const record =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : undefined;
  if (!response.ok) {
    if (record?.["error"] === "invalid_grant") {
      // 双进程轮换竞态中败者会收到 invalid_grant（旧 refresh 已被赢家消费）：
      // 先重读库，已有新鲜 token 则直接使用，不误判重新登录。
      const reloaded = await deps.store.loadMany(keys);
      return reloaded[accessKey] && isFresh(reloaded, prefix, deps.now())
        ? reloaded[accessKey]!
        : undefined;
    }
    throw new Error(`Login token refresh failed with status ${response.status}`);
  }
  const newAccess = typeof record?.["access_token"] === "string" ? record["access_token"] : "";
  const newRefresh =
    typeof record?.["refresh_token"] === "string" && record["refresh_token"].length > 0
      ? record["refresh_token"]
      : refreshToken;
  const expiresIn = typeof record?.["expires_in"] === "number" ? record["expires_in"] : 3600;
  if (newAccess === "") {
    throw new Error("Login token refresh response is missing access_token");
  }
  const written = await deps.store.updateMany(
    {
      [accessKey]: newAccess,
      [refreshKey]: newRefresh,
      [`${prefix}:expires_at`]: String(deps.now() + expiresIn * 1000),
    },
    { expected: { [refreshKey]: refreshToken } },
  );
  if (written) return newAccess;
  // CAS 失败：另一进程刚轮换过，重新读取若已新鲜则直接使用。
  stored = await deps.store.loadMany(keys);
  return stored[accessKey] && isFresh(stored, prefix, deps.now()) ? stored[accessKey]! : undefined;
}

let sharedStore: SharedKanbanOSCredentialStore | undefined;

/** 请求前刷新入口：规格不匹配或库内无凭据回 undefined；网络/协议错误抛出（由 runner 归一为刷新错误）。 */
export async function resolveRefreshedLoginAccessToken(
  providerConfig: LoginProviderRef,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const spec = loginRefreshSpecFor(providerConfig);
  if (!spec) return undefined;
  sharedStore ??= createSharedKanbanOSCredentialStore();
  const staticKey =
    providerConfig.access.type === "api-key" ? providerConfig.access.apiKey : undefined;
  return resolveFreshLoginAccessToken(
    {
      store: sharedStore,
      fetchFn: fetch,
      now: Date.now,
      ...(staticKey ? { staticFallback: staticKey } : {}),
    },
    spec,
    signal,
  );
}
