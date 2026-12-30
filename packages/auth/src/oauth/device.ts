import {
  IllegalTransitionError,
  LOGIN_CHAIN_DEFAULT_INTERVAL_MS,
  loginChainMachine,
} from "@kanbanos/continuum";
import type { LoginChainData, LoginChainState, MachineSnapshot } from "@kanbanos/continuum";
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
    ...(config.headers === undefined ? {} : { headers: config.headers }),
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
    ...(config.headers === undefined ? {} : { headers: config.headers }),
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
 * RFC 8628 §3.4/3.5 polling, driven by the login-chain FSM
 * (@kanbanos/continuum). The poll starts in `device_code_pending`; waits
 * one interval before each poll, the interval being the machine's data
 * (`slow_down` widens it by SLOW_DOWN_STEP_MS); `authorization_pending`
 * continues; `access_denied` / `expired_token` / the poll deadline end in
 * the machine's named terminal states, which this driver translates back
 * into the AuthErrors callers have always seen. The credential itself
 * never rides in machine data — the kernel deep-clones data per
 * transition and a credential's Secrets would not survive the clone — so
 * `complete` returns the outcome's credential directly.
 */
export async function pollDeviceToken(
  config: DeviceFlowConfig,
  authorization: DeviceAuthorization,
  deps: DevicePollDeps,
): Promise<OAuthCredential> {
  // Server-advertised interval is authoritative; 0/undefined/non-finite
  // (only possible from direct callers — requestDeviceAuthorization
  // already defaults) falls back to the RFC default, never silently 0.
  const serverIntervalMs =
    typeof authorization.intervalSec === "number" &&
    Number.isFinite(authorization.intervalSec) &&
    authorization.intervalSec > 0
      ? authorization.intervalSec * 1000
      : LOGIN_CHAIN_DEFAULT_INTERVAL_MS;
  // FSM bookkeeping must never replace the AuthError callers switch on:
  // an illegal transition (e.g. terminal state) leaves snapshot unchanged.
  const fire = (
    snapshot: MachineSnapshot<LoginChainState, LoginChainData>,
    event: Parameters<typeof loginChainMachine.transition>[1],
    ctx: Parameters<typeof loginChainMachine.transition>[2],
  ): MachineSnapshot<LoginChainState, LoginChainData> => {
    try {
      return loginChainMachine.transition(snapshot, event, ctx).snapshot;
    } catch (error) {
      if (error instanceof IllegalTransitionError) return snapshot;
      throw error;
    }
  };
  let snapshot: MachineSnapshot<LoginChainState, LoginChainData> = fire(
    { state: "idle", data: {} },
    "begin_device_flow",
    { initialIntervalMs: serverIntervalMs },
  );
  const deadline = deps.now() + authorization.expiresInSec * 1000;
  for (;;) {
    if (deps.signal?.aborted === true) {
      snapshot = fire(snapshot, "abort", {});
      throw new AuthError("aborted", "device sign-in aborted");
    }
    await deps.sleep(snapshot.data.intervalMs ?? serverIntervalMs, deps.signal);
    if (deps.now() >= deadline) {
      snapshot = fire(snapshot, "deadline_reached", {});
      throw new AuthError("device_expired", "the device code expired before sign-in completed");
    }
    const outcome = await pollDeviceTokenOnce(config, authorization, deps);
    switch (outcome.status) {
      case "complete":
        snapshot = fire(snapshot, "poll_complete", {});
        return outcome.credential;
      case "pending":
        snapshot = fire(snapshot, "poll_pending", {});
        continue;
      case "slow_down":
        snapshot = fire(snapshot, "poll_slow_down", { slowDownStepMs: SLOW_DOWN_STEP_MS });
        continue;
      case "denied":
        snapshot = fire(snapshot, "poll_denied", {});
        throw new AuthError("access_denied", "the user denied the device sign-in request");
      case "expired":
        snapshot = fire(snapshot, "poll_expired", {});
        throw new AuthError("device_expired", "the device code expired before sign-in completed");
    }
  }
}
