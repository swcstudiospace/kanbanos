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
import { generateState, statesMatch } from "#auth/oauth/state";
import { exchangeAuthorizationCode } from "#auth/oauth/token";
import { Secret } from "#auth/secret";
import { mintMuseCodeKey } from "#auth/provider-login-muse";
import { attachCodexProfile } from "#auth/provider-login-codex";
import { exchangeDevinCode } from "#auth/provider-login-devin";
import {
  credentialEntryResult,
  type ProviderCredentialEntryFlow,
} from "#auth/provider-login-credential-entry";
import { cursorLoginUrl, cursorUuidFromBytes, pollCursorOnce } from "#auth/provider-login-cursor";
import type { CursorPollState } from "#auth/provider-login-cursor";
import type { ProviderCursorLoginFlow } from "#auth/provider-login-cursor";
import { resolveXaiTokenEndpoint } from "#auth/provider-login-xai";
import { isRecord } from "#auth/util";
import {
  KILO_DEVICE_AUTH_BASE_URL,
  KILO_POLL_INTERVAL_MS,
  KILO_TOKEN_TTL_MS,
  kiloRequest,
  requestKiloDeviceCode,
} from "#auth/provider-login-kilo";
import type { ProviderKiloDeviceAuthFlow } from "#auth/provider-login-kilo";
import {
  MISTRAL_POLL_INTERVAL_MS,
  pollMistralOnce,
  startMistralSignIn,
} from "#auth/provider-login-mistral";
import type { MistralPollState } from "#auth/provider-login-mistral";
import type { ProviderMistralSignInFlow } from "#auth/provider-login-mistral";
import type { ProviderSnowflakeOAuthFlow } from "#auth/provider-login-snowflake";
import { snowflakeOAuthConfig } from "#auth/provider-login-snowflake";

export type { ProviderKiloDeviceAuthFlow } from "#auth/provider-login-kilo";
export type { ProviderMistralSignInFlow } from "#auth/provider-login-mistral";
export type { ProviderSnowflakeOAuthFlow } from "#auth/provider-login-snowflake";
export { SNOWFLAKE_PLACEHOLDER_ORIGIN } from "#auth/provider-login-snowflake";
export type { ProviderCursorLoginFlow } from "#auth/provider-login-cursor";
export type { ProviderCredentialEntryFlow } from "#auth/provider-login-credential-entry";

/** A login session lives ten minutes unless the rule says otherwise. */
const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
/** 终态结果至少保留这么久，让瞬时超时后的重复 poll 仍能拿到同一终态。 */
const TERMINAL_RETENTION_MS = 5 * 60 * 1000;
const LOOPBACK_PATH = "/callback";
/** Declarative device-code rule (from the generated provider login rules). */
export interface ProviderDeviceCodeFlow {
  readonly kind: "device-code";
  readonly providerId: string;
  readonly clientId: string;
  readonly deviceAuthorizationEndpoint: string;
  /** Rule-provided token endpoint; omitted when `tokenEndpointHook` resolves it (e.g. xai-token-endpoint). */
  readonly tokenEndpoint?: string;
  /** Native token-endpoint resolution hook the engine runs at begin (`xai-token-endpoint`). */
  readonly tokenEndpointHook?: "xai-token-endpoint";
  readonly scopes: readonly string[];
  /** Extra request headers the rule requires on the device and token endpoints (e.g. `x-api-version`). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Native post-exchange step the engine runs before reporting complete (e.g. `muse-code-key`). */
  readonly afterExchange?: "muse-code-key" | "github-copilot-token";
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
  /** Optional for standard=false JSON-code-verifier providers (Devin authorizes without client_id). */
  readonly clientId?: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly scopes: readonly string[];
  readonly redirectUri?: string;
  readonly extraAuthorizeParams?: Readonly<Record<string, string>>;
  /** Fixed loopback port for the callback receiver (default ephemeral). */
  readonly callbackPort?: number;
  /** Callback path for the loopback receiver (default "/callback"). */
  readonly callbackPath?: string;
  /** When set, copied onto the completed credential as `endpoint` (e.g. Snowflake account URL). */
  readonly credentialEndpoint?: string;
  /** Native post-exchange step: JWT identity validation, or identity enrichment (Devin: skipped by design, see provider-login-devin). */
  readonly afterExchange?: "openai-codex-profile" | "devin-identity";
  /** `json-code-verifier`: POST JSON {code, code_verifier} only (Devin standard=false shape). */
  readonly tokenRequestBody?: "json-code-verifier";
  /** Non-standard token response parser (`devin-cli-token`: {token} JWT used as access+refresh). */
  readonly tokenResponse?: "devin-cli-token";
  readonly timeoutMs?: number;
}

export type ProviderLoginFlow =
  | ProviderDeviceCodeFlow
  | ProviderOAuthCodeFlow
  | ProviderKiloDeviceAuthFlow
  | ProviderMistralSignInFlow
  | ProviderSnowflakeOAuthFlow
  | ProviderCursorLoginFlow
  | ProviderCredentialEntryFlow;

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
  /** Engine-only: a provider API key minted by a native after-exchange step (`muse-code-key`). */
  readonly apiKey?: Secret;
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
  deadlineAt: number;
}

interface KiloSession extends SessionBase {
  readonly kind: "kilo-device-auth";
  readonly userCode: string;
  intervalMs: number;
}

interface DeviceSession extends SessionBase {
  readonly kind: "device-code";
  readonly flow: ProviderDeviceCodeFlow;
  readonly config: DeviceFlowConfig;
  readonly authorization: DeviceAuthorization;
  intervalMs: number;
}

type CallbackOutcome =
  | { readonly kind: "code"; readonly code: Secret; readonly state: string }
  | { readonly kind: "error"; readonly error: string | null; readonly state: string };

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

interface MistralSession extends SessionBase {
  readonly kind: "mistral-sign-in";
  readonly poll: MistralPollState;
}

interface CursorSession extends SessionBase {
  readonly kind: "cursor-login";
  readonly poll: CursorPollState;
}

interface CredentialEntrySession extends SessionBase {
  readonly kind: "credential-entry";
  readonly flow: ProviderCredentialEntryFlow;
}

type Session =
  | DeviceSession
  | OAuthSession
  | KiloSession
  | MistralSession
  | CursorSession
  | CredentialEntrySession;

function parseCallbackUrl(raw: string): CallbackOutcome {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new AuthError("protocol_error", "callback URL is unreadable");
  }
  const state = url.searchParams.get("state");
  if (state === null || state === "") {
    // State is validated on error callbacks too: a stray URL must not terminate a live login.
    throw new AuthError("protocol_error", "callback URL is missing state");
  }
  const error = url.searchParams.get("error");
  if (error !== null) {
    return { kind: "error", error, state };
  }
  const code = url.searchParams.get("code");
  if (code === null || code === "") {
    throw new AuthError("protocol_error", "callback URL is missing code or state");
  }
  return { kind: "code", code: new Secret(code), state };
}

/** Login session state machine for declarative device-code and oauth-code flows. */
export class ProviderLoginEngine {
  private readonly sessions = new Map<string, Session>();
  /** 终态结果（complete/denied/expired/cancelled）保留到截止时间：重复 poll 幂等返回同一状态。 */
  private readonly terminal = new Map<
    string,
    { readonly result: ProviderLoginPoll; readonly deadlineAt: number }
  >();
  /** 同一 loginId 一次只处理一个在途 poll：并发 poll 直接得到 pending，授权码只兑换一次。 */
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly deps: ProviderLoginEngineDeps) {}

  async begin(flow: ProviderLoginFlow): Promise<ProviderLoginBegin> {
    await this.sweepExpired();
    const timeoutMs = flow.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    const loginId = `login-${generateState(this.deps.randomBytes ?? randomBytes)}`;
    if (flow.kind === "mistral-sign-in") {
      const pkce = createPkcePair(this.deps.randomBytes ?? randomBytes);
      const started = await startMistralSignIn(this.deps.fetch, pkce.challenge);
      const deadlineAt =
        this.deps.now() + Math.min(Math.max(started.expiresAtMs - this.deps.now(), 0), timeoutMs);
      this.sessions.set(loginId, {
        kind: "mistral-sign-in",
        loginId,
        providerId: flow.providerId,
        deadlineAt,
        poll: {
          processId: started.processId,
          pollUrl: started.pollUrl,
          codeVerifier: pkce.verifier,
          failures: 0,
          intervalMs: MISTRAL_POLL_INTERVAL_MS,
        },
      });
      return {
        loginId,
        verificationUri: started.signInUrl,
        intervalSeconds: MISTRAL_POLL_INTERVAL_MS / 1000,
        expiresAt: new Date(deadlineAt).toISOString(),
      };
    }
    if (flow.kind === "credential-entry") {
      const now = this.deps.now();
      credentialEntryResult(flow, now); // begin 期同步校验字段(坏字段不建会话)
      this.sessions.set(loginId, {
        kind: "credential-entry",
        loginId,
        providerId: flow.providerId,
        deadlineAt: now + timeoutMs,
        flow,
      });
      return {
        loginId,
        verificationUri: "https://dash.cloudflare.com",
        intervalSeconds: 1,
        expiresAt: new Date(now + timeoutMs).toISOString(),
      };
    }
    if (flow.kind === "cursor-login") {
      const random = this.deps.randomBytes ?? randomBytes;
      const pkce = createPkcePair(random);
      const uuid = cursorUuidFromBytes(random(16));
      const deadlineAt = this.deps.now() + timeoutMs;
      this.sessions.set(loginId, {
        kind: "cursor-login",
        loginId,
        providerId: flow.providerId,
        deadlineAt,
        poll: { uuid, verifier: pkce.verifier, failures: 0, intervalMs: 2000 },
      });
      return {
        loginId,
        verificationUri: cursorLoginUrl(pkce.challenge, uuid),
        intervalSeconds: 2,
        expiresAt: new Date(deadlineAt).toISOString(),
      };
    }
    if (flow.kind === "kilo-device-auth") {
      const started = await requestKiloDeviceCode(this.deps.fetch);
      const deadlineAt = this.deps.now() + Math.min(started.expiresInSec * 1000, timeoutMs);
      this.sessions.set(loginId, {
        kind: "kilo-device-auth",
        loginId,
        providerId: flow.providerId,
        deadlineAt,
        userCode: started.code,
        intervalMs: KILO_POLL_INTERVAL_MS,
      });
      return {
        loginId,
        verificationUri: started.verificationUrl,
        userCode: started.code,
        intervalSeconds: KILO_POLL_INTERVAL_MS / 1000,
        expiresAt: new Date(deadlineAt).toISOString(),
      };
    }
    if (flow.kind === "device-code") {
      const tokenEndpoint =
        flow.tokenEndpoint ??
        (flow.tokenEndpointHook === "xai-token-endpoint"
          ? await resolveXaiTokenEndpoint(this.deps.fetch)
          : undefined);
      if (tokenEndpoint === undefined) {
        throw new AuthError("protocol_error", "device login rule has no token endpoint");
      }
      const config: DeviceFlowConfig = {
        clientId: flow.clientId,
        deviceAuthorizationEndpoint: flow.deviceAuthorizationEndpoint,
        tokenEndpoint,
        scopes: flow.scopes,
        ...(flow.headers === undefined ? {} : { headers: flow.headers }),
      };
      const authorization = await requestDeviceAuthorization(config, {
        fetch: this.deps.fetch,
        now: this.deps.now,
      });
      // Deadline counts from when the device code was actually issued (after the network call).
      const deadlineAt = this.deps.now() + Math.min(authorization.expiresInSec * 1000, timeoutMs);
      this.sessions.set(loginId, {
        kind: "device-code",
        loginId,
        providerId: flow.providerId,
        deadlineAt,
        flow,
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

    const effectiveFlow: ProviderOAuthCodeFlow =
      flow.kind === "snowflake-oauth" ? snowflakeOAuthConfig(flow) : flow;
    const state = generateState(this.deps.randomBytes ?? randomBytes);
    const pkce = createPkcePair(this.deps.randomBytes ?? randomBytes);
    let deadlineAt = this.deps.now() + timeoutMs;
    const session: OAuthSession = {
      kind: "oauth-code",
      loginId,
      providerId: flow.providerId,
      deadlineAt,
      flow: effectiveFlow,
      state,
      pkce,
      redirectUri: effectiveFlow.redirectUri ?? "",
    };
    if (effectiveFlow.redirectUri === undefined) {
      const loopback = await startLoopbackServer({
        expectedState: state,
        timeoutMs,
        path: effectiveFlow.callbackPath ?? LOOPBACK_PATH,
        ...(effectiveFlow.callbackPort === undefined ? {} : { port: effectiveFlow.callbackPort }),
      });
      // The receiver starts its own timeout clock at server start; measure the session deadline
      // from the same point so the two clocks agree.
      deadlineAt = this.deps.now() + timeoutMs;
      session.deadlineAt = deadlineAt;
      session.loopback = loopback;
      session.redirectUri = loopback.redirectUri;
      // The receiver settles independently of poll(); record its outcome for the next poll.
      loopback.result.then(
        (result) => {
          session.callback = { kind: "code", code: result.code, state: result.state };
        },
        (error: unknown) => {
          session.callbackError =
            error instanceof AuthError ? error : new AuthError("protocol_error", "callback failed");
        },
      );
    }
    let verificationUri: string;
    try {
      verificationUri = buildAuthorizationUrl({
        authorizationEndpoint: effectiveFlow.authorizationEndpoint,
        clientId: effectiveFlow.clientId,
        redirectUri: session.redirectUri,
        scopes: effectiveFlow.scopes,
        state,
        codeChallenge: pkce.challenge,
        ...(effectiveFlow.extraAuthorizeParams === undefined
          ? {}
          : { extraParams: effectiveFlow.extraAuthorizeParams }),
      });
    } catch (error) {
      // A malformed rule must not strand a bound loopback receiver or a registered session.
      await this.closeLoopback(session).catch(() => undefined);
      throw error;
    }
    this.sessions.set(loginId, session);
    return { loginId, verificationUri, expiresAt: new Date(deadlineAt).toISOString() };
  }

  async poll(input: ProviderLoginPollInput): Promise<ProviderLoginPoll> {
    const terminal = this.terminal.get(input.loginId);
    if (terminal !== undefined) {
      if (this.deps.now() < terminal.deadlineAt) return terminal.result;
      this.terminal.delete(input.loginId);
    }
    const session = this.sessions.get(input.loginId);
    if (session === undefined) {
      await this.sweepExpired();
      throw new AuthError("protocol_error", "unknown or already finished login session");
    }
    // Checked before expiry/terminal state: a concurrent poll must neither repeat the exchange nor
    // dispose a session another poll is still settling (cancel/sweep wait for this promise).
    if (this.inFlight.has(input.loginId)) return { status: "pending" };
    let release = (): void => undefined;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.inFlight.set(input.loginId, done);
    try {
      if (this.deps.now() >= session.deadlineAt) {
        const expired = this.finish(session, { status: "expired" });
        await this.dispose(session);
        return expired;
      }
      if (session.kind === "credential-entry") {
        const result = credentialEntryResult(session.flow, this.deps.now());
        this.sessions.delete(session.loginId);
        return this.finish(session, {
          status: "complete",
          credential: result.credential,
          apiKey: result.apiKey,
        });
      }
      if (session.kind === "cursor-login") {
        return await this.pollCursor(session);
      }
      if (session.kind === "mistral-sign-in") {
        return await this.pollMistral(session);
      }
      if (session.kind === "kilo-device-auth") {
        return await this.pollKilo(session);
      }
      if (session.kind === "device-code") {
        if (input.callbackUrl !== undefined) {
          throw new AuthError("protocol_error", "callbackUrl is only valid for oauth-code logins");
        }
        return await this.pollDevice(session);
      }
      return await this.pollOAuth(session, input.callbackUrl);
    } finally {
      this.inFlight.delete(input.loginId);
      release();
    }
  }

  async cancel(loginId: string): Promise<void> {
    // A poll already settling this login wins: wait for it, then cancel only if the session survived.
    const inFlight = this.inFlight.get(loginId);
    if (inFlight !== undefined) await inFlight;
    const session = this.sessions.get(loginId);
    if (session === undefined) return;
    // Record the terminal result first so a poll interleaved with the disposal below (which awaits
    // the loopback shutdown) observes `cancelled` instead of an unknown-session error.
    this.finish(session, { status: "cancelled" });
    await this.dispose(session);
  }

  private async pollCursor(session: CursorSession): Promise<ProviderLoginPoll> {
    const outcome = await pollCursorOnce(
      { fetch: this.deps.fetch, now: this.deps.now },
      session.poll,
    );
    if (outcome.status === "pending") {
      return {
        status: "pending",
        ...(outcome.intervalSeconds === undefined
          ? {}
          : { intervalSeconds: outcome.intervalSeconds }),
      };
    }
    this.sessions.delete(session.loginId);
    return this.finish(session, { status: "complete", credential: outcome.credential });
  }

  private async pollMistral(session: MistralSession): Promise<ProviderLoginPoll> {
    const outcome = await pollMistralOnce(
      { fetch: this.deps.fetch, now: this.deps.now },
      session.poll,
    );
    switch (outcome.status) {
      case "pending":
        return {
          status: "pending",
          ...(outcome.intervalSeconds === undefined
            ? {}
            : { intervalSeconds: outcome.intervalSeconds }),
        };
      case "denied": {
        const denied = this.finish(session, { status: "denied" });
        await this.dispose(session);
        return denied;
      }
      case "expired": {
        const expired = this.finish(session, { status: "expired" });
        await this.dispose(session);
        return expired;
      }
      case "complete":
        this.sessions.delete(session.loginId);
        return this.finish(session, {
          status: "complete",
          credential: outcome.credential,
          apiKey: outcome.apiKey,
        });
    }
  }

  private async pollKilo(session: KiloSession): Promise<ProviderLoginPoll> {
    const response = await kiloRequest(
      this.deps.fetch,
      `${KILO_DEVICE_AUTH_BASE_URL}/codes/${encodeURIComponent(session.userCode)}`,
      { method: "GET", headers: { Accept: "application/json" } },
    );
    if (response.status === 202) return { status: "pending" };
    if (response.status === 403) {
      const denied = this.finish(session, { status: "denied" });
      await this.dispose(session);
      return denied;
    }
    if (response.status === 410) {
      const expired = this.finish(session, { status: "expired" });
      await this.dispose(session);
      return expired;
    }
    if (!response.ok) {
      throw new AuthError(
        "server_error",
        `Kilo device authorization poll failed with status ${response.status}`,
      );
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new AuthError(
        "protocol_error",
        "Kilo device authorization poll response is unreadable",
      );
    }
    const record = isRecord(payload) ? payload : {};
    const status = typeof record["status"] === "string" ? record["status"] : undefined;
    const token = typeof record["token"] === "string" ? record["token"].trim() : "";
    if (status === "approved" && token !== "") {
      const credential: OAuthCredential = {
        kind: "oauth",
        accessToken: new Secret(token),
        expiresAt: this.deps.now() + KILO_TOKEN_TTL_MS,
        scopes: [],
        tokenType: "Bearer",
      };
      this.sessions.delete(session.loginId);
      return this.finish(session, { status: "complete", credential });
    }
    if (status === "denied") {
      const denied = this.finish(session, { status: "denied" });
      await this.dispose(session);
      return denied;
    }
    if (status === "expired") {
      const expired = this.finish(session, { status: "expired" });
      await this.dispose(session);
      return expired;
    }
    return { status: "pending" };
  }

  private async pollDevice(session: DeviceSession): Promise<ProviderLoginPoll> {
    const outcome = await pollDeviceTokenOnce(session.config, session.authorization, {
      fetch: this.deps.fetch,
      now: this.deps.now,
    });
    switch (outcome.status) {
      case "complete": {
        let apiKey: Secret | undefined;
        if (session.flow.afterExchange === "muse-code-key") {
          try {
            apiKey = await mintMuseCodeKey(outcome.credential.accessToken, this.deps.fetch);
          } catch (error) {
            await this.dispose(session);
            if (error instanceof AuthError && error.code === "access_denied") {
              return this.finish(session, { status: "denied" });
            }
            throw error;
          }
        }
        const credential =
          session.flow.afterExchange === "github-copilot-token"
            ? // GitHub OAuth token 不过期(oh-my-pi 存 +10y);通用解析的默认 expires_in 会误报 1h。
              { ...outcome.credential, expiresAt: this.deps.now() + 3650 * 24 * 60 * 60 * 1000 }
            : outcome.credential;
        this.sessions.delete(session.loginId);
        return this.finish(session, {
          status: "complete",
          credential,
          ...(apiKey === undefined ? {} : { apiKey }),
        });
      }
      case "pending":
        return { status: "pending" };
      case "slow_down":
        session.intervalMs += SLOW_DOWN_STEP_MS;
        return { status: "slow_down", intervalSeconds: Math.ceil(session.intervalMs / 1000) };
      case "denied": {
        const denied = this.finish(session, { status: "denied" });
        await this.dispose(session);
        return denied;
      }
      case "expired": {
        const expired = this.finish(session, { status: "expired" });
        await this.dispose(session);
        return expired;
      }
    }
  }

  private async pollOAuth(
    session: OAuthSession,
    callbackUrl: string | undefined,
  ): Promise<ProviderLoginPoll> {
    if (callbackUrl !== undefined) {
      return this.completeOAuth(session, parseCallbackUrl(callbackUrl));
    }
    if (session.callbackError !== undefined) {
      const error = session.callbackError;
      if (error.code === "access_denied") {
        const denied = this.finish(session, { status: "denied" });
        await this.dispose(session);
        return denied;
      }
      // The loopback receiver settles only on a state-valid callback: its timeout is the session expiring.
      if (error.code === "timeout") {
        const expired = this.finish(session, { status: "expired" });
        await this.dispose(session);
        return expired;
      }
      await this.dispose(session);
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
    // State is checked before anything in the callback (code or error) is trusted.
    if (!statesMatch(session.state, outcome.state)) {
      throw new AuthError("state_mismatch", "callback state does not match the login session");
    }
    if (outcome.kind === "error") {
      if (outcome.error === "access_denied") {
        const denied = this.finish(session, { status: "denied" });
        await this.dispose(session);
        return denied;
      }
      await this.dispose(session);
      throw new AuthError("protocol_error", "the authorization server returned an error");
    }
    let credential: OAuthCredential;
    try {
      if (session.flow.tokenRequestBody === "json-code-verifier") {
        credential = await exchangeDevinCode(
          this.deps.fetch,
          session.flow.tokenEndpoint,
          outcome.code,
          session.pkce.verifier,
          this.deps.now(),
        );
      } else {
        const clientId = session.flow.clientId;
        if (clientId === undefined) {
          throw new AuthError("protocol_error", "OAuth flow is missing clientId");
        }
        credential = await exchangeAuthorizationCode(
          { clientId, tokenEndpoint: session.flow.tokenEndpoint },
          {
            code: outcome.code,
            redirectUri: session.redirectUri,
            codeVerifier: session.pkce.verifier,
            scopes: session.flow.scopes,
          },
          { fetch: this.deps.fetch, now: this.deps.now },
        );
      }
    } catch (error) {
      // The authorization code is single-use: a failed exchange (e.g. invalid_grant after someone
      // else consumed it) ends the session instead of replaying the same code on every poll.
      await this.dispose(session);
      throw error;
    }
    if (session.flow.afterExchange === "openai-codex-profile") {
      try {
        credential = attachCodexProfile(credential);
      } catch (error) {
        await this.dispose(session);
        throw error;
      }
    }
    if (session.flow.credentialEndpoint !== undefined) {
      credential = { ...credential, endpoint: session.flow.credentialEndpoint };
    }
    // Publish the terminal result before waiting on the loopback shutdown: a concurrent poll in
    // that window sees `complete` instead of an unknown session.
    this.sessions.delete(session.loginId);
    const result = this.finish(session, { status: "complete", credential });
    // The credential is already won; a loopback shutdown failure must not drop it.
    await this.closeLoopback(session).catch(() => undefined);
    return result;
  }

  private async dispose(session: Session): Promise<void> {
    this.sessions.delete(session.loginId);
    if (session.kind === "oauth-code") await this.closeLoopback(session).catch(() => undefined);
  }

  private async closeLoopback(session: OAuthSession): Promise<void> {
    const loopback = session.loopback;
    session.loopback = undefined;
    if (loopback !== undefined) await loopback.close();
  }

  /** Records a terminal poll result so repeated polls are idempotent (at least TERMINAL_RETENTION_MS). */
  private finish(session: SessionBase, result: ProviderLoginPoll): ProviderLoginPoll {
    this.terminal.set(session.loginId, {
      result,
      deadlineAt: Math.max(session.deadlineAt, this.deps.now() + TERMINAL_RETENTION_MS),
    });
    return result;
  }

  /** Lazy sweep: drops sessions and terminal results whose deadline has passed (no timer / unref'd handle). */
  private async sweepExpired(): Promise<void> {
    const nowMs = this.deps.now();
    for (const [loginId, entry] of this.terminal) {
      if (nowMs >= entry.deadlineAt) this.terminal.delete(loginId);
    }
    for (const session of this.sessions.values()) {
      if (nowMs >= session.deadlineAt && !this.inFlight.has(session.loginId)) {
        // Record the terminal result before disposal (which awaits the loopback shutdown), so a
        // concurrent poll in that window sees `expired` — the same as the poll expiry path.
        this.finish(session, { status: "expired" });
        await this.dispose(session);
      }
    }
  }
}
