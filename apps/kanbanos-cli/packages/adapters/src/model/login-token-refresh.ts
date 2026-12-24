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
  /** 缺省时用登录落盘的 client_id / token_endpoint（来自登录规则）。 */
  readonly clientId?: string;
  readonly tokenEndpoint?: (endpoint: string | undefined) => string;
  /** 模板也供用户手填 API key：只有静态 key 就是登录签发的 token 时才接管。 */
  readonly sharedTemplate?: boolean;
}

function sharedSpec(loginProviderId: string): LoginRefreshSpec {
  return { loginProviderId, sharedTemplate: true };
}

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
  "kimi-code-cn": sharedSpec("kimi-code"),
  "kimi-code-intl": sharedSpec("kimi-code-global"),
  "omp-gitlab-duo-chat": sharedSpec("gitlab-duo"),
  "omp-gitlab-duo-messages": sharedSpec("gitlab-duo"),
  "omp-gitlab-duo-responses": sharedSpec("gitlab-duo"),
  "omp-gitlab-duo-agent": sharedSpec("gitlab-duo-agent"),
};

export function loginRefreshSpecFor(
  providerConfig: Pick<RegistryProviderConfig, "access" | "templateId">,
): LoginRefreshSpec | undefined {
  if (providerConfig.access.type !== "api-key") return undefined;
  return LOGIN_REFRESH_SPECS_BY_TEMPLATE[providerConfig.templateId];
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

/** Refresh sends the stored refresh_token: only ever POST it to a credential-free https endpoint. */
function isValidRefreshEndpoint(loginProviderId: string, endpoint: string | undefined): boolean {
  if (!endpoint) return false;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return false;
    if (loginProviderId === "xai-oauth") {
      const host = url.hostname.toLowerCase();
      return host === "x.ai" || host.endsWith(".x.ai");
    }
    return true;
  } catch {
    return false;
  }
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

function isFresh(
  stored: Readonly<Record<string, string | null>>,
  keyPrefix: string,
  nowMs: number,
): boolean {
  const expiresAt = Number(stored[`${keyPrefix}:expires_at`]);
  return Number.isFinite(expiresAt) && expiresAt > nowMs + REFRESH_SKEW_MS;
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
  const keys = credentialKeys(spec.loginProviderId);
  let stored = await deps.store.loadMany(keys);
  const accessKey = `${prefix}:access_token`;
  const refreshKey = `${prefix}:refresh_token`;
  const loginAccessToken = stored[`${prefix}:login_access_token`];
  // Pre-PR logins have no login_access_token marker (nor client_id/token_endpoint):
  // their materialized key equals the stored access_token, so treat that as
  // login-issued and fall through to freshness/refresh (undefined if unrefreshable).
  const isLegacyLoginIssued =
    loginAccessToken == null &&
    deps.staticFallback !== undefined &&
    deps.staticFallback === stored[accessKey];
  // Only a present user key that differs from the login-issued marker short-circuits.
  // With no configured key, a fresh/refreshable stored login token is still usable.
  if (
    spec.sharedTemplate &&
    !isLegacyLoginIssued &&
    deps.staticFallback !== undefined &&
    deps.staticFallback !== loginAccessToken
  ) {
    return deps.staticFallback;
  }
  if (stored[accessKey] && isFresh(stored, prefix, deps.now())) {
    return stored[accessKey]!;
  }
  const refreshToken = stored[refreshKey];
  if (!refreshToken) {
    // 库内从未登录过（无 access 也无 refresh）时回退配置静态 key，不硬断；
    // 有条目但 refresh 缺失（真登录态损坏）走 undefined 重新登录。共享模板能走到
    // 这里已证明配置 key 是登录签发的，同样回 undefined，而不是过期静态 key。
    const hadEntry = stored[accessKey] !== null && stored[accessKey] !== undefined;
    return hadEntry ? undefined : deps.staticFallback;
  }
  if (spec.loginProviderId === "snowflake" && !isSnowflakeEndpoint(stored[`${prefix}:endpoint`])) {
    return undefined;
  }

  const clientId = spec.clientId || stored[`${prefix}:client_id`] || undefined;
  const tokenEndpoint =
    spec.tokenEndpoint?.(stored[`${prefix}:endpoint`] ?? undefined) ||
    stored[`${prefix}:token_endpoint`] ||
    undefined;
  if (!clientId || !isValidRefreshEndpoint(spec.loginProviderId, tokenEndpoint)) return undefined;

  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
  });
  const scopes = stored[`${prefix}:scopes`];
  if (scopes) form.set("scope", scopes);

  let response: Response;
  try {
    const timeoutSignal = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
    response = await deps.fetchFn(tokenEndpoint, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
    });
  } catch {
    if (signal?.aborted) throw signal.reason;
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
  providerConfig: Pick<RegistryProviderConfig, "access" | "templateId">,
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
