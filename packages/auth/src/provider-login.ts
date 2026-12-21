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
import { isRecord } from "#auth/util";

/** A login session lives ten minutes unless the rule says otherwise. */
const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
/** 终态结果至少保留这么久，让瞬时超时后的重复 poll 仍能拿到同一终态。 */
const TERMINAL_RETENTION_MS = 5 * 60 * 1000;
const LOOPBACK_PATH = "/callback";
const MUSE_CODE_KEY_URL = "https://api.meta.ai/muse-code/key";
const MUSE_API_VERSION = "1.0.0";
const MUSE_KEY_TIMEOUT_MS = 20_000;

/**
 * Muse Code 订阅登录的后置步骤（oh-my-pi `muse-code-key`）：用 Meta OAuth access token 换
 * Model API key，POST /muse-code/key，body {onboard:true}。订阅未激活/需要付款 -> access_denied；
 * 响应缺 api_key -> protocol_error；密钥与 token 都不进错误信息。
 */
async function mintMuseCodeKey(token: Secret, fetchFn: FetchLike): Promise<Secret> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MUSE_KEY_TIMEOUT_MS);
  timer.unref?.();
  let response: Response;
  try {
    response = await fetchFn(MUSE_CODE_KEY_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        // 请求头需要原始 token 值;这只是构造 Authorization 头,不进入日志或错误信息。
        Authorization: "Bearer " + token.reveal(),
        "Content-Type": "application/json",
        "x-api-version": MUSE_API_VERSION,
      },
      body: JSON.stringify({ onboard: true }),
      signal: controller.signal,
    });
  } catch {
    throw new AuthError("offline", "Muse Code key exchange failed");
  } finally {
    clearTimeout(timer);
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    throw new AuthError("offline", "Muse Code key response could not be read");
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    throw new AuthError(
      "server_error",
      `Muse Code key exchange failed with status ${response.status}`,
    );
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new AuthError("protocol_error", "Muse Code key response is unreadable");
  }
  const record = body as Record<string, unknown>;
  if (record["is_subs_active"] === false) {
    throw new AuthError("access_denied", "Muse Code subscription is inactive");
  }
  const apiKey = typeof record["api_key"] === "string" ? record["api_key"].trim() : "";
  if (apiKey === "") {
    const actionUrl =
      typeof record["action_url"] === "string" && record["action_url"].trim() !== ""
        ? record["action_url"].trim()
        : typeof record["require_payment_action_url"] === "string"
          ? record["require_payment_action_url"].trim()
          : "";
    if (record["require_payment"] === true || actionUrl !== "") {
      throw new AuthError("access_denied", "Muse Code subscription is required");
    }
    throw new AuthError("protocol_error", "Muse Code key response is missing api_key");
  }
  return new Secret(apiKey);
}

const XAI_OAUTH_DISCOVERY_URL = "https://auth.x.ai/.well-known/openid-configuration";
const XAI_DISCOVERY_TIMEOUT_MS = 15_000;

/**
 * 解析并校验 xAI OIDC token 端点（oh-my-pi validateXAIEndpoint 口径）：只接受 HTTPS 且主机为
 * x.ai / *.x.ai 的 URL —— 该端点将接收此后的 refresh token，不能由 discovery 指向任意主机。
 */
function validateXaiEndpoint(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new AuthError("protocol_error", "xAI token endpoint is not a valid URL");
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:" || !(host === "x.ai" || host.endsWith(".x.ai"))) {
    throw new AuthError("protocol_error", "xAI token endpoint must be HTTPS on x.ai");
  }
  return url;
}

/** GET the xAI OIDC discovery document and return its validated `token_endpoint`. */
async function resolveXaiTokenEndpoint(fetchFn: FetchLike): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), XAI_DISCOVERY_TIMEOUT_MS);
  timer.unref?.();
  let response: Response;
  try {
    response = await fetchFn(XAI_OAUTH_DISCOVERY_URL, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
  } catch {
    throw new AuthError("offline", "xAI OIDC discovery failed");
  } finally {
    clearTimeout(timer);
  }
  if (response.status !== 200) {
    throw new AuthError("server_error", `xAI OIDC discovery returned status ${response.status}`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new AuthError("protocol_error", "xAI OIDC discovery returned invalid JSON");
  }
  const tokenEndpoint =
    isRecord(payload) && typeof payload["token_endpoint"] === "string"
      ? payload["token_endpoint"].trim()
      : "";
  if (tokenEndpoint === "") {
    throw new AuthError("protocol_error", "xAI OIDC discovery is missing token_endpoint");
  }
  return validateXaiEndpoint(tokenEndpoint);
}

const KILO_DEVICE_AUTH_BASE_URL = "https://api.kilo.ai/api/device-auth";
const KILO_POLL_INTERVAL_MS = 5000;
const KILO_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const KILO_REQUEST_TIMEOUT_MS = 15_000;

/** Retry-After 秒数或 HTTP-date 转毫秒（无法解析回 undefined）。 */
function parseRetryAfterMs(value: string, nowMs: number): number | undefined {
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const dateMs = Date.parse(value);
  return Number.isNaN(dateMs) ? undefined : Math.max(dateMs - nowMs, 0);
}

const MISTRAL_CONSOLE_ORIGIN = "https://console.mistral.ai";
const MISTRAL_POLL_INTERVAL_MS = 3000;
const MISTRAL_MAX_CONSECUTIVE_FAILURES = 3;
const MISTRAL_REQUEST_TIMEOUT_MS = 30_000;
const MISTRAL_API_KEY_TTL_MS = 3650 * 24 * 60 * 60 * 1000;
const MISTRAL_WORKSPACE_DENIED_ERROR_CODE = 9004;

/** Mistral Vibe 浏览器登录流（oh-my-pi mistral-vibe-sign-in）：PKCE 建签 -> 轮询 -> 交换普通 API key。 */
export interface ProviderMistralSignInFlow {
  readonly kind: "mistral-sign-in";
  readonly providerId: string;
  readonly timeoutMs?: number;
}

interface MistralSignIn {
  readonly processId: string;
  readonly signInUrl: string;
  readonly pollUrl: string;
  readonly expiresAtMs: number;
}

/** 只接受 console.mistral.ai 的 URL；轮询 URL 还必须在 /api 路径下（段落感知的同 oh-my-pi consoleUrl）。 */
function mistralConsoleUrl(value: string, requireApiPath: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new AuthError("protocol_error", "Mistral sign-in returned an invalid URL");
  }
  const pathOk = parsed.pathname === "/api" || parsed.pathname.startsWith("/api/");
  if (parsed.origin !== MISTRAL_CONSOLE_ORIGIN || (requireApiPath && !pathOk)) {
    throw new AuthError("protocol_error", "Mistral sign-in returned an unexpected URL");
  }
  return value;
}

async function mistralRequest(
  fetchFn: FetchLike,
  url: string,
  init: { readonly method: "GET" | "POST"; readonly body?: Readonly<Record<string, string>> },
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MISTRAL_REQUEST_TIMEOUT_MS);
  timer.unref?.();
  try {
    return await fetchFn(url, {
      method: init.method,
      headers: {
        Accept: "application/json",
        ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: controller.signal,
    });
  } catch {
    throw new AuthError("offline", "Mistral sign-in request failed");
  } finally {
    clearTimeout(timer);
  }
}

/** POST /api/vibe/sign-in {code_challenge} -> {process_id, sign_in_url, poll_url, expires_at}。 */
async function startMistralSignIn(
  fetchFn: FetchLike,
  codeChallenge: string,
): Promise<MistralSignIn> {
  const response = await mistralRequest(fetchFn, `${MISTRAL_CONSOLE_ORIGIN}/api/vibe/sign-in`, {
    method: "POST",
    body: { code_challenge: codeChallenge, code_challenge_method: "S256" },
  });
  if (!response.ok) {
    throw new AuthError(
      "server_error",
      `Mistral sign-in failed to start with status ${response.status}`,
    );
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new AuthError("protocol_error", "Mistral sign-in response is unreadable");
  }
  const record = isRecord(payload) ? payload : {};
  const processId = typeof record["process_id"] === "string" ? record["process_id"].trim() : "";
  const signInUrlRaw =
    typeof record["sign_in_url"] === "string" ? record["sign_in_url"].trim() : "";
  const pollUrlRaw = typeof record["poll_url"] === "string" ? record["poll_url"].trim() : "";
  const expiresAtMs =
    typeof record["expires_at"] === "string" ? Date.parse(record["expires_at"]) : Number.NaN;
  if (processId === "" || signInUrlRaw === "" || pollUrlRaw === "" || Number.isNaN(expiresAtMs)) {
    throw new AuthError("protocol_error", "Mistral sign-in response is incomplete");
  }
  return {
    processId,
    signInUrl: mistralConsoleUrl(signInUrlRaw, false),
    pollUrl: mistralConsoleUrl(pollUrlRaw, true),
    expiresAtMs,
  };
}

/** POST /api/vibe/sign-in/<process>/exchange -> {api_key}；工作区无权限（403/9004）返回 undefined 表示 denied。 */
async function exchangeMistralApiKey(
  fetchFn: FetchLike,
  processId: string,
  exchangeToken: string,
  codeVerifier: string,
): Promise<string | undefined> {
  const response = await mistralRequest(
    fetchFn,
    `${MISTRAL_CONSOLE_ORIGIN}/api/vibe/sign-in/${encodeURIComponent(processId)}/exchange`,
    { method: "POST", body: { exchange_token: exchangeToken, code_verifier: codeVerifier } },
  );
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = undefined;
  }
  if (
    response.status === 403 &&
    isRecord(payload) &&
    payload["error_code"] === MISTRAL_WORKSPACE_DENIED_ERROR_CODE
  ) {
    return undefined;
  }
  if (!response.ok) {
    throw new AuthError(
      "server_error",
      `Mistral sign-in exchange failed with status ${response.status}`,
    );
  }
  const apiKey =
    isRecord(payload) && typeof payload["api_key"] === "string" ? payload["api_key"].trim() : "";
  if (apiKey === "") {
    throw new AuthError("protocol_error", "Mistral sign-in exchange response is missing api_key");
  }
  return apiKey;
}

/** Kilo 自定义设备授权流（oh-my-pi loginKilo）：POST /codes 拿 user code，GET /codes/<code> 轮询。 */
export interface ProviderKiloDeviceAuthFlow {
  readonly kind: "kilo-device-auth";
  readonly providerId: string;
  readonly timeoutMs?: number;
}

interface KiloDeviceCode {
  readonly code: string;
  readonly verificationUrl: string;
  readonly expiresInSec: number;
}

async function kiloRequest(
  fetchFn: FetchLike,
  url: string,
  init: { readonly method: "GET" | "POST"; readonly headers: Readonly<Record<string, string>> },
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), KILO_REQUEST_TIMEOUT_MS);
  timer.unref?.();
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } catch {
    throw new AuthError("offline", "Kilo device authorization request failed");
  } finally {
    clearTimeout(timer);
  }
}

/** POST /api/device-auth/codes -> { code, verificationUrl, expiresIn }. */
async function requestKiloDeviceCode(fetchFn: FetchLike): Promise<KiloDeviceCode> {
  const response = await kiloRequest(fetchFn, `${KILO_DEVICE_AUTH_BASE_URL}/codes`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
  });
  if (response.status === 429) {
    throw new AuthError("rate_limited", "Kilo device authorization is rate limited");
  }
  if (!response.ok) {
    throw new AuthError(
      "server_error",
      `Kilo device authorization failed with status ${response.status}`,
    );
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new AuthError("protocol_error", "Kilo device authorization response is unreadable");
  }
  const record = isRecord(payload) ? payload : {};
  const code = typeof record["code"] === "string" ? record["code"].trim() : "";
  const verificationUrl =
    typeof record["verificationUrl"] === "string" ? record["verificationUrl"].trim() : "";
  const expiresInSec =
    typeof record["expiresIn"] === "number" && Number.isFinite(record["expiresIn"])
      ? record["expiresIn"]
      : undefined;
  if (code === "" || verificationUrl === "" || expiresInSec === undefined || expiresInSec <= 0) {
    throw new AuthError("protocol_error", "Kilo device authorization response is incomplete");
  }
  return { code, verificationUrl, expiresInSec };
}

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
  readonly afterExchange?: "muse-code-key";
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

export type ProviderLoginFlow =
  | ProviderDeviceCodeFlow
  | ProviderOAuthCodeFlow
  | ProviderKiloDeviceAuthFlow
  | ProviderMistralSignInFlow;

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
  readonly processId: string;
  readonly pollUrl: string;
  readonly codeVerifier: Secret;
  failures: number;
  intervalMs: number;
}

type Session = DeviceSession | OAuthSession | KiloSession | MistralSession;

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
        processId: started.processId,
        pollUrl: started.pollUrl,
        codeVerifier: pkce.verifier,
        failures: 0,
        intervalMs: MISTRAL_POLL_INTERVAL_MS,
      });
      return {
        loginId,
        verificationUri: started.signInUrl,
        intervalSeconds: MISTRAL_POLL_INTERVAL_MS / 1000,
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

    const state = generateState(this.deps.randomBytes ?? randomBytes);
    const pkce = createPkcePair(this.deps.randomBytes ?? randomBytes);
    let deadlineAt = this.deps.now() + timeoutMs;
    const session: OAuthSession = {
      kind: "oauth-code",
      loginId,
      providerId: flow.providerId,
      deadlineAt,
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
        authorizationEndpoint: flow.authorizationEndpoint,
        clientId: flow.clientId,
        redirectUri: session.redirectUri,
        scopes: flow.scopes,
        state,
        codeChallenge: pkce.challenge,
        ...(flow.extraAuthorizeParams === undefined
          ? {}
          : { extraParams: flow.extraAuthorizeParams }),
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

  private async pollMistral(session: MistralSession): Promise<ProviderLoginPoll> {
    let response: Response;
    try {
      response = await mistralRequest(this.deps.fetch, session.pollUrl, { method: "GET" });
    } catch (error) {
      if (++session.failures < MISTRAL_MAX_CONSECUTIVE_FAILURES) return { status: "pending" };
      throw error;
    }
    if (response.status === 410) {
      const expired = this.finish(session, { status: "expired" });
      await this.dispose(session);
      return expired;
    }
    if (response.status === 429) {
      session.failures = 0;
      const retryAfter = response.headers.get("retry-after");
      const retryMs =
        retryAfter === null ? undefined : parseRetryAfterMs(retryAfter, this.deps.now());
      session.intervalMs =
        retryMs === undefined ? session.intervalMs : Math.min(Math.max(retryMs, 1000), 30_000);
      return { status: "pending", intervalSeconds: session.intervalMs / 1000 };
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      payload = undefined;
    }
    const record = response.ok && isRecord(payload) ? payload : undefined;
    if (record === undefined) {
      if (++session.failures < MISTRAL_MAX_CONSECUTIVE_FAILURES) return { status: "pending" };
      throw new AuthError(
        "server_error",
        `Mistral sign-in status unavailable with status ${response.status}`,
      );
    }
    session.failures = 0;
    const status = typeof record["status"] === "string" ? record["status"] : undefined;
    switch (status) {
      case "pending":
        return { status: "pending" };
      case "completed": {
        const exchangeToken =
          typeof record["exchange_token"] === "string" ? record["exchange_token"].trim() : "";
        if (exchangeToken === "") {
          throw new AuthError(
            "protocol_error",
            "Mistral sign-in completed without an exchange token",
          );
        }
        const apiKey = await exchangeMistralApiKey(
          this.deps.fetch,
          session.processId,
          exchangeToken,
          session.codeVerifier.reveal(),
        );
        if (apiKey === undefined) {
          const denied = this.finish(session, { status: "denied" });
          await this.dispose(session);
          return denied;
        }
        const secret = new Secret(apiKey);
        const credential: OAuthCredential = {
          kind: "oauth",
          accessToken: secret,
          expiresAt: this.deps.now() + MISTRAL_API_KEY_TTL_MS,
          scopes: [],
          tokenType: "Bearer",
        };
        this.sessions.delete(session.loginId);
        return this.finish(session, { status: "complete", credential, apiKey: secret });
      }
      case "expired": {
        const expired = this.finish(session, { status: "expired" });
        await this.dispose(session);
        return expired;
      }
      case "denied": {
        const denied = this.finish(session, { status: "denied" });
        await this.dispose(session);
        return denied;
      }
      case "error":
        throw new AuthError("server_error", "Mistral sign-in failed");
      default:
        throw new AuthError("protocol_error", "Mistral sign-in returned an unknown state");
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
        this.sessions.delete(session.loginId);
        return this.finish(session, {
          status: "complete",
          credential: outcome.credential,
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
      credential = await exchangeAuthorizationCode(
        { clientId: session.flow.clientId, tokenEndpoint: session.flow.tokenEndpoint },
        {
          code: outcome.code,
          redirectUri: session.redirectUri,
          codeVerifier: session.pkce.verifier,
          scopes: session.flow.scopes,
        },
        { fetch: this.deps.fetch, now: this.deps.now },
      );
    } catch (error) {
      // The authorization code is single-use: a failed exchange (e.g. invalid_grant after someone
      // else consumed it) ends the session instead of replaying the same code on every poll.
      await this.dispose(session);
      throw error;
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
