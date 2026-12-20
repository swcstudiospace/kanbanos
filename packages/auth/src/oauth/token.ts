import type { OAuthCredential } from "#auth/credential";
import { AuthError } from "#auth/errors";
import { oauthErrorCode, postForm, throwForOAuthFailure } from "#auth/oauth/http";
import type { FetchLike } from "#auth/oauth/http";
import { Secret } from "#auth/secret";
import { isRecord } from "#auth/util";

export interface TokenEndpointConfig {
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly clientSecret?: Secret;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface TokenDeps {
  readonly fetch: FetchLike;
  readonly now: () => number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

const DEFAULT_EXPIRES_IN_SEC = 3600;
/** Ten years: a generous ceiling that keeps `nowMs + expiresInSec * 1000` finite. */
const MAX_EXPIRES_IN_SEC = 315_360_000;

/** Parses a successful token response (RFC 6749 §5.1) into a credential. */
export function parseTokenResponse(
  body: unknown,
  nowMs: number,
  fallbackScopes: readonly string[],
  previousRefreshToken?: Secret,
): OAuthCredential {
  if (!isRecord(body)) {
    throw new AuthError("protocol_error", "token endpoint returned an unreadable response");
  }
  const accessToken = body["access_token"];
  if (typeof accessToken !== "string" || accessToken === "") {
    throw new AuthError("protocol_error", "token response is missing access_token");
  }
  const rawExpires = body["expires_in"];
  let expiresInSec = DEFAULT_EXPIRES_IN_SEC;
  if (rawExpires !== undefined) {
    const parsed = typeof rawExpires === "string" ? Number(rawExpires) : rawExpires;
    if (
      typeof parsed !== "number" ||
      !Number.isFinite(parsed) ||
      parsed <= 0 ||
      parsed > MAX_EXPIRES_IN_SEC
    ) {
      throw new AuthError("protocol_error", "token response has an invalid expires_in");
    }
    expiresInSec = parsed;
  }
  const rawScope = body["scope"];
  const scopes =
    typeof rawScope === "string"
      ? rawScope.split(/\s+/).filter((s) => s.length > 0)
      : [...fallbackScopes];
  const tokenType = typeof body["token_type"] === "string" ? body["token_type"] : "Bearer";
  const rawRefresh = body["refresh_token"];
  const refreshToken =
    typeof rawRefresh === "string" && rawRefresh !== ""
      ? new Secret(rawRefresh)
      : previousRefreshToken;
  const base = {
    kind: "oauth" as const,
    accessToken: new Secret(accessToken),
    expiresAt: nowMs + expiresInSec * 1000,
    scopes,
    tokenType,
  };
  return refreshToken === undefined ? base : { ...base, refreshToken };
}

function clientParams(config: TokenEndpointConfig): Record<string, string> {
  const params: Record<string, string> = { client_id: config.clientId };
  if (config.clientSecret !== undefined) {
    params["client_secret"] = config.clientSecret.reveal();
  }
  return params;
}

async function requestToken(
  config: TokenEndpointConfig,
  params: Readonly<Record<string, string>>,
  deps: TokenDeps,
  fallbackScopes: readonly string[],
  previousRefreshToken?: Secret,
): Promise<OAuthCredential> {
  const result = await postForm(
    deps.fetch,
    config.tokenEndpoint,
    { ...clientParams(config), ...params },
    {
      now: deps.now,
      signal: deps.signal,
      timeoutMs: deps.timeoutMs,
      ...(config.headers === undefined ? {} : { headers: config.headers }),
    },
  );
  // Some providers (e.g. GitHub) report OAuth errors with HTTP 200.
  if (!result.ok || oauthErrorCode(result.body) !== undefined) {
    throwForOAuthFailure(result, "token endpoint");
  }
  return parseTokenResponse(result.body, deps.now(), fallbackScopes, previousRefreshToken);
}

export interface AuthorizationCodeRequest {
  readonly code: Secret;
  readonly redirectUri: string;
  readonly codeVerifier: Secret;
  readonly scopes?: readonly string[];
}

export function exchangeAuthorizationCode(
  config: TokenEndpointConfig,
  request: AuthorizationCodeRequest,
  deps: TokenDeps,
): Promise<OAuthCredential> {
  return requestToken(
    config,
    {
      grant_type: "authorization_code",
      code: request.code.reveal(),
      redirect_uri: request.redirectUri,
      code_verifier: request.codeVerifier.reveal(),
    },
    deps,
    request.scopes ?? [],
  );
}

export interface RefreshRequest {
  readonly refreshToken: Secret;
  readonly scopes?: readonly string[];
}

/** If the server does not rotate the refresh token, the previous one is kept (RFC 6749 §6). */
export function refreshAccessToken(
  config: TokenEndpointConfig,
  request: RefreshRequest,
  deps: TokenDeps,
): Promise<OAuthCredential> {
  return requestToken(
    config,
    { grant_type: "refresh_token", refresh_token: request.refreshToken.reveal() },
    deps,
    request.scopes ?? [],
    request.refreshToken,
  );
}
