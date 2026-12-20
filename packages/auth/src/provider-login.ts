// provider/loginBegin|loginPoll|loginCancel 的登录会话引擎（规格：specs/provider-onboarding.md）。
// 只处理声明式规则（device-code / oauth-code）；依赖 oh-my-pi hook 的 provider 由调用方先按
// @kanbanos/shared 的 classifyProviderLoginRule 拒绝。轮询不阻塞：一次 poll 只做一次尝试，
// 调用方按 protocol 的 intervalSeconds 驱动节奏。凭据只在内存会话里，完成的 OAuthCredential
// 交给调用方持久化，不进结果文本、日志或错误信息。
import { randomBytes } from "node:crypto";
import type { OAuthCredential } from "#auth/credential";
import { AuthError } from "#auth/errors";
import { buildAuthorizationUrl } from "#auth/oauth/authorize";
import {
  pollDeviceTokenOnce,
  requestDeviceAuthorization,
  SLOW_DOWN_STEP_MS,
} from "#auth/oauth/device";
import type { DeviceAuthorization, DeviceFlowConfig } from "#auth/oauth/device";
import type { FetchLike } from "#auth/oauth/http";
import { startLoopbackServer } from "#auth/oauth/loopback";
import type { LoopbackSession } from "#auth/oauth/loopback";
import { createPkcePair } from "#auth/oauth/pkce";
import type { PkcePair, RandomBytes } from "#auth/oauth/pkce";
import { generateState } from "#auth/oauth/state";
import { exchangeAuthorizationCode } from "#auth/oauth/token";
import { Secret } from "#auth/secret";

/** A login session lives ten minutes unless the rule says otherwise. */
const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const LOOPBACK_PATH = "/callback";

/** Declarative device-code rule (from the generated provider login rules). */
export interface ProviderDeviceCodeFlow {
  readonly kind: "device-code";
  readonly providerId: string;
  readonly clientId: string;
  readonly deviceAuthorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly scopes: readonly string[];
  readonly timeoutMs?: number;
}

/**
 * Declarative authorization-code rule. With `redirectUri` the provider redirects to a custom scheme
 * (manual paste: the user copies the callback URL back; `poll({ callbackUrl })` completes).
 * Without it the engine binds a loopback receiver on 127.0.0.1 and completes on the callback itself.
 */
export interface ProviderOAuthCodeFlow {
  readonly kind: "oauth-code";
  readonly providerId: string;
  readonly clientId: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly scopes: readonly string[];
  readonly redirectUri?: string;
  readonly extraAuthorizeParams?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export type ProviderLoginFlow = ProviderDeviceCodeFlow | ProviderOAuthCodeFlow;

/** Matches kanbanosProviderLoginBeginResultSchema (protocol/toolkit). */
export interface ProviderLoginBegin {
  readonly loginId: string;
  readonly verificationUri: string;
  readonly userCode?: string;
  readonly intervalSeconds?: number;
  readonly expiresAt: string;
}

export type ProviderLoginPollStatus =
  | "pending"
  | "slow_down"
  | "complete"
  | "expired"
  | "denied"
  | "cancelled";

/** Matches kanbanosProviderLoginPollResultSchema; `credential` is engine-only and never goes on the wire. */
export interface ProviderLoginPoll {
  readonly status: ProviderLoginPollStatus;
  readonly intervalSeconds?: number;
  readonly credential?: OAuthCredential;
}

export interface ProviderLoginPollInput {
  readonly loginId: string;
  /** Manual-paste fallback: the callback URL the user copied from the browser. */
  readonly callbackUrl?: string;
}

export interface ProviderLoginEngineDeps {
  readonly fetch: FetchLike;
  readonly now: () => number;
  readonly randomBytes?: RandomBytes;
}

interface SessionBase {
  readonly loginId: string;
  readonly providerId: string;
  readonly deadlineAt: number;
  cancelled: boolean;
}

interface DeviceSession extends SessionBase {
  readonly kind: "device-code";
  readonly config: DeviceFlowConfig;
  readonly authorization: DeviceAuthorization;
  intervalMs: number;
}

interface CallbackOutcome {
  readonly code: Secret;
  readonly state: string;
}

interface OAuthSession extends SessionBase {
  readonly kind: "oauth-code";
  readonly flow: ProviderOAuthCodeFlow;
  readonly state: string;
  readonly pkce: PkcePair;
  redirectUri: string;
  loopback?: LoopbackSession;
  callback?: CallbackOutcome;
  callbackError?: AuthError;
}

type Session = DeviceSession | OAuthSession;

function parseCallbackUrl(raw: string): CallbackOutcome {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new AuthError("protocol_error", "callback URL is unreadable");
  }
  const error = url.searchParams.get("error");
  if (error !== null) {
    throw new AuthError(
      error === "access_denied" ? "access_denied" : "protocol_error",
      "the authorization server returned an error",
    );
  }
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (code === null || code === "" || state === null || state === "") {
    throw new AuthError("protocol_error", "callback URL is missing code or state");
  }
  return { code: new Secret(code), state };
}

/** Login session state machine for declarative device-code and oauth-code flows. */
export class ProviderLoginEngine {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly deps: ProviderLoginEngineDeps) {}

  async begin(flow: ProviderLoginFlow): Promise<ProviderLoginBegin> {
    const nowMs = this.deps.now();
    const timeoutMs = flow.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    const loginId = `login-${generateState(this.deps.randomBytes ?? randomBytes)}`;
    if (flow.kind === "device-code") {
      const config: DeviceFlowConfig = {
        clientId: flow.clientId,
        deviceAuthorizationEndpoint: flow.deviceAuthorizationEndpoint,
        tokenEndpoint: flow.tokenEndpoint,
        scopes: flow.scopes,
      };
      const authorization = await requestDeviceAuthorization(config, {
        fetch: this.deps.fetch,
        now: this.deps.now,
      });
      const deadlineAt = nowMs + Math.min(authorization.expiresInSec * 1000, timeoutMs);
      this.sessions.set(loginId, {
        kind: "device-code",
        loginId,
        providerId: flow.providerId,
        deadlineAt,
        cancelled: false,
        config,
        authorization,
        intervalMs: authorization.intervalSec * 1000,
      });
      return {
        loginId,
        verificationUri: authorization.verificationUriComplete ?? authorization.verificationUri,
        userCode: authorization.userCode,
        intervalSeconds: authorization.intervalSec,
        expiresAt: new Date(deadlineAt).toISOString(),
      };
    }

    const state = generateState(this.deps.randomBytes ?? randomBytes);
    const pkce = createPkcePair(this.deps.randomBytes ?? randomBytes);
    const deadlineAt = nowMs + timeoutMs;
    const session: OAuthSession = {
      kind: "oauth-code",
      loginId,
      providerId: flow.providerId,
      deadlineAt,
      cancelled: false,
      flow,
      state,
      pkce,
      redirectUri: flow.redirectUri ?? "",
    };
    if (flow.redirectUri === undefined) {
      const loopback = await startLoopbackServer({
        expectedState: state,
        timeoutMs,
        path: LOOPBACK_PATH,
      });
      session.loopback = loopback;
      session.redirectUri = loopback.redirectUri;
      // The receiver settles independently of poll(); record its outcome for the next poll.
      loopback.result.then(
        (result) => {
          session.callback = { code: result.code, state: result.state };
        },
        (error: unknown) => {
          session.callbackError =
            error instanceof AuthError ? error : new AuthError("protocol_error", "callback failed");
        },
      );
    }
    this.sessions.set(loginId, session);
    return {
      loginId,
      verificationUri: buildAuthorizationUrl({
        authorizationEndpoint: flow.authorizationEndpoint,
        clientId: flow.clientId,
        redirectUri: session.redirectUri,
        scopes: flow.scopes,
        state,
        codeChallenge: pkce.challenge,
        ...(flow.extraAuthorizeParams === undefined
          ? {}
          : { extraParams: flow.extraAuthorizeParams }),
      }),
      expiresAt: new Date(deadlineAt).toISOString(),
    };
  }

  async poll(input: ProviderLoginPollInput): Promise<ProviderLoginPoll> {
    const session = this.sessions.get(input.loginId);
    if (session === undefined) {
      throw new AuthError("protocol_error", "unknown or already finished login session");
    }
    if (session.cancelled) {
      this.sessions.delete(session.loginId);
      return { status: "cancelled" };
    }
    if (this.deps.now() >= session.deadlineAt) {
      await this.dispose(session);
      return { status: "expired" };
    }
    return session.kind === "device-code"
      ? this.pollDevice(session)
      : this.pollOAuth(session, input.callbackUrl);
  }

  async cancel(loginId: string): Promise<void> {
    const session = this.sessions.get(loginId);
    if (session === undefined) return;
    // Keep the cancelled session until the next poll so the caller observes `cancelled`.
    session.cancelled = true;
    if (session.kind === "oauth-code") await this.closeLoopback(session);
  }

  private async pollDevice(session: DeviceSession): Promise<ProviderLoginPoll> {
    const outcome = await pollDeviceTokenOnce(session.config, session.authorization, {
      fetch: this.deps.fetch,
      now: this.deps.now,
    });
    switch (outcome.status) {
      case "complete":
        this.sessions.delete(session.loginId);
        return { status: "complete", credential: outcome.credential };
      case "pending":
        return { status: "pending" };
      case "slow_down":
        session.intervalMs += SLOW_DOWN_STEP_MS;
        return { status: "slow_down", intervalSeconds: Math.ceil(session.intervalMs / 1000) };
      case "denied":
        await this.dispose(session);
        return { status: "denied" };
      case "expired":
        await this.dispose(session);
        return { status: "expired" };
    }
  }

  private async pollOAuth(
    session: OAuthSession,
    callbackUrl: string | undefined,
  ): Promise<ProviderLoginPoll> {
    if (callbackUrl !== undefined) {
      let outcome: CallbackOutcome;
      try {
        outcome = parseCallbackUrl(callbackUrl);
      } catch (error) {
        if (error instanceof AuthError && error.code === "access_denied") {
          await this.dispose(session);
          return { status: "denied" };
        }
        throw error;
      }
      return this.completeOAuth(session, outcome);
    }
    if (session.callbackError !== undefined) {
      const error = session.callbackError;
      await this.dispose(session);
      if (error.code === "access_denied") return { status: "denied" };
      throw error;
    }
    if (session.callback !== undefined) {
      return this.completeOAuth(session, session.callback);
    }
    return { status: "pending" };
  }

  private async completeOAuth(
    session: OAuthSession,
    outcome: CallbackOutcome,
  ): Promise<ProviderLoginPoll> {
    if (outcome.state !== session.state) {
      throw new AuthError("state_mismatch", "callback state does not match the login session");
    }
    const credential = await exchangeAuthorizationCode(
      { clientId: session.flow.clientId, tokenEndpoint: session.flow.tokenEndpoint },
      {
        code: outcome.code,
        redirectUri: session.redirectUri,
        codeVerifier: session.pkce.verifier,
        scopes: session.flow.scopes,
      },
      { fetch: this.deps.fetch, now: this.deps.now },
    );
    this.sessions.delete(session.loginId);
    await this.closeLoopback(session);
    return { status: "complete", credential };
  }

  private async dispose(session: Session): Promise<void> {
    this.sessions.delete(session.loginId);
    if (session.kind === "oauth-code") await this.closeLoopback(session);
  }

  private async closeLoopback(session: OAuthSession): Promise<void> {
    const loopback = session.loopback;
    session.loopback = undefined;
    if (loopback !== undefined) await loopback.close();
  }
}
