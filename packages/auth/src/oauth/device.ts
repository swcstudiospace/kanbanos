import type { OAuthCredential } from "#auth/credential";
import { AuthError } from "#auth/errors";
import { oauthErrorCode, postForm, throwForOAuthFailure } from "#auth/oauth/http";
import type { FetchLike } from "#auth/oauth/http";
import { parseTokenResponse } from "#auth/oauth/token";
import type { TokenEndpointConfig } from "#auth/oauth/token";
import { Secret } from "#auth/secret";
import { isRecord } from "#auth/util";
import type { SleepFn } from "#auth/util";

export interface DeviceFlowConfig extends TokenEndpointConfig {
  readonly deviceAuthorizationEndpoint: string;
  readonly scopes?: readonly string[];
}

export interface DeviceAuthorization {
  readonly deviceCode: Secret;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete?: string;
  readonly expiresInSec: number;
  readonly intervalSec: number;
}

export interface DeviceRequestDeps {
  readonly fetch: FetchLike;
  readonly now: () => number;
  readonly signal?: AbortSignal;
}

export interface DevicePollDeps extends DeviceRequestDeps {
  readonly sleep: SleepFn;
}

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const DEFAULT_INTERVAL_SEC = 5;
export const SLOW_DOWN_STEP_MS = 5000;

/** Device codes are short-lived (RFC 8628); a day is a generous ceiling. */
const MAX_DEVICE_EXPIRES_IN_SEC = 86_400;
/** Polling intervals beyond five minutes are treated as server error, not honoured. */
const MAX_INTERVAL_SEC = 300;

function positiveNumber(value: unknown, max: number): number | undefined {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0 && parsed <= max
    ? parsed
    : undefined;
}

/** RFC 8628 §3.1/3.2. */
export async function requestDeviceAuthorization(
  config: DeviceFlowConfig,
  deps: DeviceRequestDeps,
): Promise<DeviceAuthorization> {
  const params: Record<string, string> = { client_id: config.clientId };
  if (config.clientSecret !== undefined) {
    params["client_secret"] = config.clientSecret.reveal();
  }
  if (config.scopes !== undefined && config.scopes.length > 0) {
    params["scope"] = config.scopes.join(" ");
  }
  const result = await postForm(deps.fetch, config.deviceAuthorizationEndpoint, params, {
    now: deps.now,
    signal: deps.signal,
  });
  if (!result.ok || oauthErrorCode(result.body) !== undefined) {
    throwForOAuthFailure(result, "device authorization endpoint");
  }
  const body = result.body;
  if (!isRecord(body)) {
    throw new AuthError("protocol_error", "device authorization response is unreadable");
  }
  const deviceCode = body["device_code"];
  const userCode = body["user_code"];
  const verificationUri = body["verification_uri"] ?? body["verification_url"];
  const expiresInSec = positiveNumber(body["expires_in"], MAX_DEVICE_EXPIRES_IN_SEC);
  if (
    typeof deviceCode !== "string" ||
    deviceCode === "" ||
    typeof userCode !== "string" ||
    userCode === "" ||
    typeof verificationUri !== "string" ||
    verificationUri === "" ||
    expiresInSec === undefined
  ) {
    throw new AuthError("protocol_error", "device authorization response is incomplete");
  }
  const complete = body["verification_uri_complete"];
  const base = {
    deviceCode: new Secret(deviceCode),
    userCode,
    verificationUri,
    expiresInSec,
    intervalSec: positiveNumber(body["interval"], MAX_INTERVAL_SEC) ?? DEFAULT_INTERVAL_SEC,
  };
  return typeof complete === "string" ? { ...base, verificationUriComplete: complete } : base;
}

/** Outcome of one device-token poll attempt (RFC 8628 §3.5). */
export type DevicePollOutcome =
  | { readonly status: "complete"; readonly credential: OAuthCredential }
  | { readonly status: "pending" }
  | { readonly status: "slow_down" }
  | { readonly status: "expired" }
  | { readonly status: "denied" };

/**
 * One poll attempt with no sleep loop: the caller owns the cadence (the protocol-level poll
 * answers one call at a time). `slow_down` is reported as its own outcome; the caller widens
 * its interval by SLOW_DOWN_STEP_MS. Unexpected HTTP / OAuth failures throw through.
 */
export async function pollDeviceTokenOnce(
  config: DeviceFlowConfig,
  authorization: DeviceAuthorization,
  deps: DeviceRequestDeps,
): Promise<DevicePollOutcome> {
  const params: Record<string, string> = {
    client_id: config.clientId,
    grant_type: DEVICE_GRANT,
    device_code: authorization.deviceCode.reveal(),
  };
  if (config.clientSecret !== undefined) {
    params["client_secret"] = config.clientSecret.reveal();
  }
  const result = await postForm(deps.fetch, config.tokenEndpoint, params, {
    now: deps.now,
    signal: deps.signal,
  });
  const code = oauthErrorCode(result.body);
  if (result.ok && code === undefined) {
    return {
      status: "complete",
      credential: parseTokenResponse(result.body, deps.now(), config.scopes ?? []),
    };
  }
  if (code === "authorization_pending") return { status: "pending" };
  if (code === "slow_down") return { status: "slow_down" };
  if (code === "access_denied") return { status: "denied" };
  if (code === "expired_token") return { status: "expired" };
  throwForOAuthFailure(result, "token endpoint");
}

/**
 * RFC 8628 §3.4/3.5 polling. Waits one interval before each poll; `slow_down` adds 5 s;
 * `authorization_pending` continues; `access_denied` / `expired_token` terminate.
 */
export async function pollDeviceToken(
  config: DeviceFlowConfig,
  authorization: DeviceAuthorization,
  deps: DevicePollDeps,
): Promise<OAuthCredential> {
  let intervalMs = authorization.intervalSec * 1000;
  const deadline = deps.now() + authorization.expiresInSec * 1000;
  const params: Record<string, string> = {
    client_id: config.clientId,
    grant_type: DEVICE_GRANT,
    device_code: authorization.deviceCode.reveal(),
  };
  if (config.clientSecret !== undefined) {
    params["client_secret"] = config.clientSecret.reveal();
  }
  for (;;) {
    if (deps.signal?.aborted === true) {
      throw new AuthError("aborted", "device sign-in aborted");
    }
    await deps.sleep(intervalMs, deps.signal);
    if (deps.now() >= deadline) {
      throw new AuthError("device_expired", "the device code expired before sign-in completed");
    }
    const result = await postForm(deps.fetch, config.tokenEndpoint, params, {
      now: deps.now,
      signal: deps.signal,
    });
    const code = oauthErrorCode(result.body);
    if (result.ok && code === undefined) {
      return parseTokenResponse(result.body, deps.now(), config.scopes ?? []);
    }
    if (code === "authorization_pending") continue;
    if (code === "slow_down") {
      intervalMs += SLOW_DOWN_STEP_MS;
      continue;
    }
    if (code === "access_denied") {
      throw new AuthError("access_denied", "the user denied the device sign-in request");
    }
    if (code === "expired_token") {
      throw new AuthError("device_expired", "the device code expired before sign-in completed");
    }
    throwForOAuthFailure(result, "token endpoint");
  }
}
