// 登录引擎的公开数据形状：声明式规则（输入）与 begin/poll 结果（输出）。经 provider-login 对外导出。
import type { OAuthCredential } from "#auth/credential";
import type { FetchLike } from "#auth/oauth/http";
import type { RandomBytes } from "#auth/oauth/pkce";
import type { ProviderCredentialEntryFlow } from "#auth/provider-login-credential-entry";
import type { ProviderCursorLoginFlow } from "#auth/provider-login-cursor";
import type { ProviderKiloDeviceAuthFlow } from "#auth/provider-login-kilo";
import type { ProviderMistralSignInFlow } from "#auth/provider-login-mistral";
import type { ProviderSnowflakeOAuthFlow } from "#auth/provider-login-snowflake";
import type { Secret } from "#auth/secret";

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
 * Declarative authorization-code rule. With a custom-scheme `redirectUri` the user copies the callback
 * URL back (`poll({ callbackUrl })` completes). Without `redirectUri`, or with an http loopback one,
 * the engine binds a receiver on 127.0.0.1 and completes on the callback itself.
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
  /** Host written into the loopback redirect URI (the registered one; default "127.0.0.1"). */
  readonly callbackHost?: "localhost" | "127.0.0.1";
  /** Registered alternative port, tried when the fixed port is busy. */
  readonly fallbackPort?: number;
  /** When true an ephemeral port is used as the last resort. */
  readonly portFallback?: boolean;
  /** When set, copied onto the completed credential as `endpoint` (e.g. Snowflake account URL). */
  readonly credentialEndpoint?: string;
  /** Native post-exchange step: JWT identity validation, or identity enrichment (Devin: skipped by design, see provider-login-devin). */
  readonly afterExchange?: "openai-codex-profile" | "devin-identity";
  /** `callback-url`: authorize with `callback_url` + PKCE + state only (OpenRouter). */
  readonly authorizationStyle?: "callback-url";
  /** `json-code-verifier`: POST a JSON code + verifier body without client_id (standard=false). */
  readonly tokenRequestBody?: "json-code-verifier";
  /**
   * Non-standard token response parser. `devin-cli-token`: {token} JWT used as access+refresh.
   * `api-key`: {key}, a non-expiring API key (OpenRouter).
   */
  readonly tokenResponse?: "devin-cli-token" | "api-key";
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
  /** Engine-only: where the caller can redeem `credential.refreshToken` later. */
  readonly refreshClient?: ProviderRefreshClient;
}

export interface ProviderRefreshClient {
  readonly clientId: string;
  readonly tokenEndpoint: string;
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
