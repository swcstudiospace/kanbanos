import type { WebZaiOAuthProviderConfig } from "./zaiWebOAuthProvider.js";
import {
  buildKanbanOSEndpointUrls,
  DEFAULT_KANBANOS_ENDPOINT_ORIGIN,
  resolveBigModelApiOrigin,
} from "@kanbanos/shared";

interface WebImportMetaEnv {
  VITE_DEV_ORIGIN?: string;
  VITE_ZAI_OAUTH_CLIENT_ID?: string;
  VITE_ZAI_OAUTH_ORIGIN?: string;
  VITE_BIGMODEL_OAUTH_ORIGIN?: string;
  VITE_BIGMODEL_OAUTH_APP_ID?: string;
  VITE_KANBANOS_BASE_URL?: string;
  VITE_KANBANOS_ENDPOINT_ORIGIN?: string;
  VITE_WEB_REMOTE_ALLOW_DEV_RETURN_TO?: string;
}

export interface WebZaiOAuthConfig extends WebZaiOAuthProviderConfig {
  devOrigin?: string;
  shareRedirectUri: string;
  allowDevReturnToRedirect: boolean;
}

function normalizeZaiOAuthOrigin(value: string): string {
  return new URL(value.trim()).origin;
}

function buildZaiOAuthAuthorizeUrl(origin: string | undefined): string {
  const trimmed = origin?.trim();
  // No vendor fallback (review fix R2-2): the hosted Z.AI login origin was
  // removed with the decoupling, so an unconfigured origin yields an empty
  // authorize URL and ZaiWebOAuthProvider refuses to start a login from it —
  // the provider is simply not configured, never silently the vendor's.
  return trimmed ? `${normalizeZaiOAuthOrigin(trimmed)}/api/oauth/authorize` : "";
}

/**
 * BigModel 的授权入口。
 *
 * 必须跟随环境：测试环境写死 bigmodel.cn 会把测试账号带到生产授权页。构建期由
 * vite.config 用 resolveBigModelApiOrigin 注入 VITE_BIGMODEL_OAUTH_ORIGIN；这里的
 * resolveBigModelApiOrigin({}) 只是最后兜底（等价于生产 origin）。
 */
function buildBigModelAuthorizeUrl(origin: string | undefined): string {
  const trimmed = origin?.trim();
  return `${trimmed ? new URL(trimmed).origin : resolveBigModelApiOrigin({})}/login`;
}

export function createWebZaiOAuthConfig(env: WebImportMetaEnv = {}): WebZaiOAuthConfig {
  const devOrigin = env.VITE_DEV_ORIGIN?.trim().replace(/\/$/, "");
  const kanbanosEndpointUrls = buildKanbanOSEndpointUrls(
    env.VITE_KANBANOS_BASE_URL?.trim() ||
      env.VITE_KANBANOS_ENDPOINT_ORIGIN?.trim() ||
      DEFAULT_KANBANOS_ENDPOINT_ORIGIN,
  );

  return {
    // ZAI 当前 OAuth 授权入口使用 /api/oauth 前缀，继续走 /auth/oauth 会打开旧入口。
    authorizeUrl: buildZaiOAuthAuthorizeUrl(env.VITE_ZAI_OAUTH_ORIGIN),
    tokenUrl: "/api/v1/oauth/token",
    // client_id 会出现在授权 URL 中，属于公开配置；这里允许 VITE_ 注入，但不能放 secret/token。
    // 无内置默认 client id（review fix R2-2）：未注入即未配置，与 origin 一起为空。
    clientId: env.VITE_ZAI_OAUTH_CLIENT_ID?.trim() || "",
    bigmodelAuthorizeUrl: buildBigModelAuthorizeUrl(env.VITE_BIGMODEL_OAUTH_ORIGIN),
    // BigModel 用 appId 而不是 client_id，且默认值就是桌面端在用的 "kanbanos"。
    bigmodelAppId: env.VITE_BIGMODEL_OAUTH_APP_ID?.trim() || "kanbanos",
    redirectUri: kanbanosEndpointUrls.webRemoteCallbackUrl,
    shareRedirectUri: kanbanosEndpointUrls.webShareCallbackUrl,
    ...(devOrigin ? { devOrigin } : {}),
    allowDevReturnToRedirect: env.VITE_WEB_REMOTE_ALLOW_DEV_RETURN_TO === "true",
  };
}

const env = ((import.meta as ImportMeta & { env?: WebImportMetaEnv }).env ??
  {}) as WebImportMetaEnv;

export const WEB_ZAI_OAUTH_CONFIG: WebZaiOAuthConfig = createWebZaiOAuthConfig(env);

export function resolveWebAuthDevReturnTo(
  config: WebZaiOAuthConfig,
  surface: "remote" | "share" = "remote",
): string | undefined {
  return config.devOrigin
    ? `${config.devOrigin}/${surface === "share" ? "share/callback" : "remote/v4"}`
    : undefined;
}
