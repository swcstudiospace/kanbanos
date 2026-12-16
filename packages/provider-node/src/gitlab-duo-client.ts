/**
 * DRAFT PORT — UNVERIFIED, UNREGISTERED. Host must typecheck, confirm chat
 * payload/header shapes per proxy route against gitlab-duo.ts, wire the
 * GitLab PAT through the credential-security bound store (separate
 * namespace), and add mocked-transport tests before enabling. Chat itself
 * delegates to the anthropic/openai draft clients against proxy base URLs —
 * this file only performs the direct-access token exchange and builds proxy
 * request descriptors. See tmp-STATE-ADDENDUM-W3o.md.
 *
 * Provenance: kind `gitlab-duo-agent` from oh-my-pi (MIT, Copyright (c) 2025
 * Mario Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.),
 * packages/ai/src/providers/gitlab-duo.ts — GITLAB_COM_URL
 * https://gitlab.com (:13), AI_GATEWAY_URL https://cloud.gitlab.com (:14),
 * anthropic proxy /ai/v1/proxy/anthropic/ (:15), openai proxy
 * /ai/v1/proxy/openai/v1 (:16), exchange POST
 * /api/v4/ai/third_party_agents/direct_access Bearer PAT (:38-41) body
 * {feature_flags:{DuoAgentPlatformNext:true}} (:44-46), response {token,
 * headers} (:63-70), token cache (:27-36), 403 ⇒ access-denied (:51-55).
 * Retain this notice in any distribution containing this file.
 */

export type GitLabDuoErrorCode =
  | "unreachable"
  | "timeout"
  | "auth-failed"
  | "rate-limited"
  | "provider-unavailable"
  | "malformed-response";

export class GitLabDuoError extends Error {
  readonly code: GitLabDuoErrorCode;
  readonly status?: number;

  constructor(code: GitLabDuoErrorCode, message: string, status?: number) {
    super(message);
    this.name = "GitLabDuoError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface GitLabDuoClientOptions {
  /** User-supplied GitLab PAT. Required for exchange; never logged. */
  readonly gitlabAccessToken: string;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

export interface GitLabDuoToken {
  readonly token: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: number;
}

export interface GitLabDuoProxyRequest {
  readonly baseUrl: string;
  readonly headers: Readonly<Record<string, string>>;
}

const GITLAB_COM_URL = "https://gitlab.com";
const AI_GATEWAY_URL = "https://cloud.gitlab.com";
export const GITLAB_ANTHROPIC_PROXY_BASE_URL = `${AI_GATEWAY_URL}/ai/v1/proxy/anthropic/`;
export const GITLAB_OPENAI_PROXY_BASE_URL = `${AI_GATEWAY_URL}/ai/v1/proxy/openai/v1`;
const DEFAULT_TIMEOUT_MS = 30_000;
// HOST-VERIFY: source caches by payload expiry (:34); field name/shape for
// expiresAt in the exchange response was not read verbatim this turn.
const FALLBACK_TOKEN_TTL_MS = 3_600_000;

function errorCodeForStatus(status: number): GitLabDuoErrorCode {
  if (status === 401 || status === 403) return "auth-failed";
  if (status === 429) return "rate-limited";
  return "provider-unavailable";
}

export class GitLabDuoClient {
  readonly #gitlabAccessToken: string;
  readonly #fetchFn: typeof fetch;
  readonly #timeoutMs: number;
  readonly #now: () => number;
  #cached: GitLabDuoToken | undefined;

  constructor(options: GitLabDuoClientOptions) {
    if (options.gitlabAccessToken.trim().length === 0) {
      throw new GitLabDuoError(
        "auth-failed",
        "GitLab Duo requires a non-empty GitLab access token",
      );
    }
    this.#gitlabAccessToken = options.gitlabAccessToken;
    this.#fetchFn = options.fetchFn ?? fetch;
    const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
    this.#now = options.now ?? Date.now;
  }

  async exchangeToken(signal?: AbortSignal): Promise<GitLabDuoToken> {
    if (this.#cached !== undefined && this.#cached.expiresAt > this.#now()) {
      return this.#cached;
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#timeoutMs);
    const onCallerAbort = (): void => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    try {
      const response = await this.#fetchFn(
        `${GITLAB_COM_URL}/api/v4/ai/third_party_agents/direct_access`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.#gitlabAccessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ feature_flags: { DuoAgentPlatformNext: true } }),
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        if (response.status === 403) {
          throw new GitLabDuoError(
            "auth-failed",
            "GitLab Duo access denied. Ensure Duo is enabled for this account.",
            response.status,
          );
        }
        throw new GitLabDuoError(
          errorCodeForStatus(response.status),
          `Failed to get GitLab Duo direct access token: HTTP ${response.status}`,
          response.status,
        );
      }
      const payload = (await response.json()) as {
        token?: unknown;
        headers?: unknown;
        expiresAt?: unknown;
      };
      if (typeof payload?.token !== "string" || payload.token.length === 0) {
        throw new GitLabDuoError(
          "malformed-response",
          "GitLab Duo direct access response missing token",
        );
      }
      if (
        payload.headers === null ||
        typeof payload.headers !== "object" ||
        Array.isArray(payload.headers)
      ) {
        throw new GitLabDuoError(
          "malformed-response",
          "GitLab Duo direct access response missing headers object",
        );
      }
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(payload.headers as Record<string, unknown>)) {
        if (typeof value === "string") headers[name] = value;
      }
      const expiresAt =
        typeof payload.expiresAt === "number"
          ? payload.expiresAt
          : this.#now() + FALLBACK_TOKEN_TTL_MS;
      this.#cached = Object.freeze({
        token: payload.token,
        headers: Object.freeze(headers),
        expiresAt,
      });
      return this.#cached;
    } catch (err) {
      if (err instanceof GitLabDuoError) throw err;
      if (timedOut) {
        throw new GitLabDuoError(
          "timeout",
          `GitLab Duo token exchange timed out after ${this.#timeoutMs}ms`,
        );
      }
      if (signal?.aborted) {
        throw new GitLabDuoError("unreachable", "GitLab Duo token exchange aborted by caller");
      }
      throw new GitLabDuoError("unreachable", "GitLab Duo token exchange failed");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  /** Anthropic-proxy descriptor (host sends via anthropic draft client). */
  async anthropicProxyRequest(signal?: AbortSignal): Promise<GitLabDuoProxyRequest> {
    const token = await this.exchangeToken(signal);
    return Object.freeze({
      baseUrl: GITLAB_ANTHROPIC_PROXY_BASE_URL,
      headers: Object.freeze({ ...token.headers }),
    });
  }

  /** OpenAI-proxy descriptor (host sends via openai draft client). */
  async openAIProxyRequest(signal?: AbortSignal): Promise<GitLabDuoProxyRequest> {
    const token = await this.exchangeToken(signal);
    return Object.freeze({
      baseUrl: GITLAB_OPENAI_PROXY_BASE_URL,
      headers: Object.freeze({ ...token.headers }),
    });
  }
}
