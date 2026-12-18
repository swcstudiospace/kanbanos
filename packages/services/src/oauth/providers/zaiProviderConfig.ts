import {
  ZAI_PROVIDER_ID,
  ZAI_CN_PROVIDER_ID,
  buildRuntimeZaiOAuthUrl,
  resolveZaiOAuthClientId,
  resolveZaiOAuthOrigin,
} from "@kanbanos/shared";
import type { OAuthProviderRuntimeConfig } from "../runtimeConfig.js";
import {
  buildDesktopOAuthRedirectUriFromEnv,
  buildKanbanOSApiUrlFromEnv,
  readBoolean,
  readEnv,
} from "./configUtils.js";

export const ZAI_OAUTH_PROVIDER_CONFIG: Omit<OAuthProviderRuntimeConfig, "appSecret"> = {
  id: ZAI_PROVIDER_ID,
  displayName: "Z.ai",
  // Z.AI is an optional api-key model provider in KanbanOS; the vendor-hosted
  // OAuth login was removed, so this OAuth provider is disabled and
  // unconfigured by default. URLs and the client id can still be supplied
  // explicitly via env (see createZaiProviderRuntimeConfig).
  enabled: false,
  order: 1,
  authorizeUrl: "",
  tokenUrl: "",
  userinfoUrl: "",
  appId: "",
  redirectUri: "kanbanos://oauth/callback",
};

export function createZaiProviderRuntimeConfig(env: NodeJS.ProcessEnv): OAuthProviderRuntimeConfig {
  return {
    ...ZAI_OAUTH_PROVIDER_CONFIG,
    enabled: readBoolean(env, "ZAI_OAUTH_ENABLED", ZAI_OAUTH_PROVIDER_CONFIG.enabled),
    authorizeUrl:
      readEnv(env, "ZAI_OAUTH_AUTHORIZE_URL") ??
      (resolveZaiOAuthOrigin(env) ? buildRuntimeZaiOAuthUrl(env, "/api/oauth/authorize") : ""),
    tokenUrl:
      readEnv(env, "ZAI_OAUTH_TOKEN_URL") ?? buildKanbanOSApiUrlFromEnv(env, "/api/v1/oauth/token"),
    userinfoUrl: resolveZaiUserinfoUrl(env),
    // No business-token exchange: the /api/auth/z/login exchange was part of
    // the removed vendor login flow. Only an explicit env override remains.
    businessLoginUrl: readEnv(env, "ZAI_BUSINESS_LOGIN_URL"),
    appId:
      // client_id 是公开 OAuth app 标识，按环境覆盖，避免测试/生产 OAuth 应用混用。
      resolveZaiOAuthClientId(env),
    redirectUri: buildDesktopOAuthRedirectUriFromEnv(env),
  };
}

export function resolveZaiUserinfoUrl(env: NodeJS.ProcessEnv): string {
  return (
    readEnv(env, "ZAI_OAUTH_USERINFO_URL") ??
    (resolveZaiOAuthOrigin(env) ? buildRuntimeZaiOAuthUrl(env, "/api/oauth/userinfo") : "")
  );
}

/** 中国区授权信息由 KanbanOS init 提供，不猜测中国区业务端点或使用全球区换证。 */
export function createZaiCnProviderRuntimeConfig(
  env: NodeJS.ProcessEnv,
): OAuthProviderRuntimeConfig {
  return {
    ...createZaiProviderRuntimeConfig(env),
    id: ZAI_CN_PROVIDER_ID,
    displayName: "Z.ai (CN)",
    order: 2,
    userinfoUrl: buildKanbanOSApiUrlFromEnv(env, "/api/v1/oauth/profile"),
  };
}
