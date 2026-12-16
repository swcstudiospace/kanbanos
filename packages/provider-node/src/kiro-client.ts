/**
 * DRAFT PORT — UNVERIFIED, UNREGISTERED. Transport-only draft: payload
 * construction (transformKiroRequest) and service headers
 * (kiroCliServiceHeaders) are HOST-VERIFY against oh-my-pi source before
 * enabling; this file injects both so no shape is invented here. Host must
 * typecheck, wire credentials via the credential-security bound store
 * (separate namespace), and add mocked-transport tests. See
 * tmp-STATE-ADDENDUM-W3o.md.
 *
 * Provenance: kind `kiro-api` from oh-my-pi (MIT, Copyright (c) 2025 Mario
 * Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.),
 * packages/ai/src/providers/kiro/stream.ts — apiKey required (:390),
 * credential decode + region runtime URL (:391-393), POST fetch (:425),
 * in-stream exception frames over HTTP 200 (:53-54). Runtime base
 * https://runtime.{region}.kiro.dev/ from pi-catalog wire/kiro.ts:37-38.
 * Retain this notice in any distribution containing this file.
 */

export type KiroErrorCode =
  | "unreachable"
  | "timeout"
  | "auth-failed"
  | "rate-limited"
  | "provider-unavailable"
  | "malformed-response";

export class KiroError extends Error {
  readonly code: KiroErrorCode;
  readonly status?: number;

  constructor(code: KiroErrorCode, message: string, status?: number) {
    super(message);
    this.name = "KiroError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface KiroHeaderInput {
  readonly operation: string;
  readonly token: string;
  readonly attempt: number;
}

export type KiroHeadersProvider = (input: KiroHeaderInput) => Readonly<Record<string, string>>;

export interface KiroClientOptions {
  /** Decoded credential token (host resolves credential kind/region). Never logged. */
  readonly token: string;
  readonly region?: string;
  readonly baseUrl?: string;
  /** HOST-VERIFY against kiroCliServiceHeaders (stream.ts:418). Default: Bearer token. */
  readonly headersProvider?: KiroHeadersProvider;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface KiroChatInput {
  /** Caller-built Kiro request payload (host port of transformKiroRequest). */
  readonly payload: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 30_000;

function errorCodeForStatus(status: number): KiroErrorCode {
  if (status === 401 || status === 403) return "auth-failed";
  if (status === 429) return "rate-limited";
  return "provider-unavailable";
}

export class KiroClient {
  readonly #token: string;
  readonly #baseUrl: string;
  readonly #headersProvider: KiroHeadersProvider;
  readonly #fetchFn: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: KiroClientOptions) {
    if (options.token.trim().length === 0) {
      throw new KiroError("auth-failed", "Kiro credential is missing");
    }
    this.#token = options.token;
    const url =
      options.baseUrl ??
      (options.region !== undefined && options.region.trim().length > 0
        ? `https://runtime.${options.region.trim()}.kiro.dev/`
        : undefined);
    if (url === undefined) {
      throw new Error("Kiro requires region or baseUrl");
    }
    this.#baseUrl = url.replace(/\/+$/, "");
    this.#headersProvider =
      options.headersProvider ?? (({ token }) => ({ authorization: `Bearer ${token}` }));
    this.#fetchFn = options.fetchFn ?? fetch;
    const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
  }

  async chat(input: KiroChatInput): Promise<string> {
    const headers = new Headers({
      "content-type": "application/json",
      ...this.#headersProvider({
        operation: "GenerateAssistantResponse",
        token: this.#token,
        attempt: 1,
      }),
    });
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#timeoutMs);
    const onCallerAbort = (): void => controller.abort();
    if (input.signal) {
      if (input.signal.aborted) controller.abort();
      else input.signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    try {
      const response = await this.#fetchFn(this.#baseUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(input.payload),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new KiroError(
          errorCodeForStatus(response.status),
          `HTTP ${response.status} from Kiro runtime`,
          response.status,
        );
      }
      const body: unknown = await response.json();
      // HOST-VERIFY response/event shapes against kiro/stream.ts decoding
      // (in-stream exception frames can arrive inside HTTP 200, :53-54).
      const direct = (body as { output_text?: unknown } | null)?.output_text;
      if (typeof direct === "string" && direct.length > 0) return direct;
      const content = (body as { message?: { content?: unknown } } | null)?.message?.content;
      if (typeof content === "string") return content;
      throw new KiroError("malformed-response", "Kiro response missing output text");
    } catch (err) {
      if (err instanceof KiroError) throw err;
      if (timedOut) {
        throw new KiroError("timeout", `Kiro request timed out after ${this.#timeoutMs}ms`);
      }
      if (input.signal?.aborted) {
        throw new KiroError("unreachable", "Kiro request aborted by caller");
      }
      throw new KiroError("unreachable", "Kiro request failed");
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onCallerAbort);
    }
  }
}
