import type { ApiClient } from "@kanbanos/shared";
import { readApiJson } from "./api/apiJson.js";

const ZAI_BUSINESS_TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;

interface ZaiBusinessLoginEnvelope {
  code?: number;
  msg?: string;
  success?: boolean;
  data?: {
    access_token?: string;
    accessToken?: string;
    expires_in?: number;
  } | null;
}

interface CachedZaiBusinessToken {
  oauthAccessToken: string;
  accessToken: string;
  expiresAt: number;
}

interface ZaiBusinessTokenResolverOptions {
  apiClient: ApiClient;
  /**
   * Explicitly configured business-login URL (env `ZAI_BUSINESS_LOGIN_URL`).
   * There is deliberately no default: the vendor-hosted login endpoint was
   * removed with the vendor login flow (review fix F4), so an unset value
   * means the business-token exchange is not configured.
   */
  loginUrl?: string;
  timeoutMs: number;
  now?: () => number;
}

export class ZaiBusinessTokenResolver {
  private readonly apiClient: ApiClient;
  private readonly loginUrl: string | undefined;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private cachedToken: CachedZaiBusinessToken | null = null;

  constructor(options: ZaiBusinessTokenResolverOptions) {
    this.apiClient = options.apiClient;
    this.loginUrl = options.loginUrl?.trim() ? options.loginUrl : undefined;
    this.timeoutMs = options.timeoutMs;
    this.now = options.now ?? Date.now;
  }

  async resolve(oauthAccessToken: string): Promise<string> {
    const normalizedToken = oauthAccessToken.trim();
    if (!normalizedToken) {
      throw new Error("zai_oauth_required");
    }
    if (!this.loginUrl) {
      throw new Error("zai_business_login_not_configured");
    }

    const cachedToken = this.cachedToken;
    if (this.isCachedTokenValid(cachedToken, normalizedToken)) {
      return cachedToken.accessToken;
    }

    this.cachedToken = null;
    return this.exchangeBusinessToken(normalizedToken);
  }

  private isCachedTokenValid(
    cachedToken: CachedZaiBusinessToken | null,
    oauthAccessToken: string,
  ): cachedToken is CachedZaiBusinessToken {
    return Boolean(
      cachedToken &&
      cachedToken.oauthAccessToken === oauthAccessToken &&
      cachedToken.expiresAt - ZAI_BUSINESS_TOKEN_REFRESH_SKEW_MS > this.now(),
    );
  }

  private async exchangeBusinessToken(oauthAccessToken: string): Promise<string> {
    const loginUrl = this.loginUrl;
    if (!loginUrl) {
      throw new Error("zai_business_login_not_configured");
    }
    let payload: ZaiBusinessLoginEnvelope;
    try {
      payload = await readApiJson<ZaiBusinessLoginEnvelope>(this.apiClient, loginUrl, {
        method: "POST",
        timeoutMs: this.timeoutMs,
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ token: oauthAccessToken }),
      });
    } catch {
      throw new Error("zai_oauth_required");
    }

    if (!isSuccessfulZaiBusinessCode(payload.code) || payload.success === false) {
      throw new Error("zai_oauth_required");
    }

    const accessToken =
      payload.data?.access_token?.trim() ?? payload.data?.accessToken?.trim() ?? "";
    if (!accessToken) {
      throw new Error("zai_oauth_required");
    }

    const expiresIn = payload.data?.expires_in;
    if (expiresIn && Number.isFinite(expiresIn)) {
      this.cachedToken = {
        oauthAccessToken,
        accessToken,
        expiresAt: this.now() + expiresIn * 1000,
      };
    }

    return accessToken;
  }
}

function isSuccessfulZaiBusinessCode(code: unknown): boolean {
  if (code === null || code === undefined) {
    return true;
  }
  if (typeof code === "number") {
    return code === 0 || code === 200;
  }
  if (typeof code === "string") {
    return code === "0" || code === "200";
  }
  return false;
}
