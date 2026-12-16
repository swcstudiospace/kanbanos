/**
 * DRAFT PORT — UNVERIFIED, UNREGISTERED. Host must typecheck, supply a real
 * GCP access-token provider (google-auth), wire into
 * provider-registry-runtime, confirm non-stream action + API_VERSION path
 * prefix against source, and add mocked-transport tests before enabling.
 * See tmp-STATE-ADDENDUM-W3l.md.
 *
 * Provenance: kind `google-vertex` from oh-my-pi (MIT, Copyright (c) 2025
 * Mario Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.),
 * packages/ai/src/providers/google-vertex.ts — access token via
 * getVertexAccessToken (:6,:101), Authorization Bearer (:107), URL
 * https://{host}/{API_VERSION}/projects/{project}/locations/{location}/
 * publishers/google/models/{id}:streamGenerateContent?alt=sse (:103),
 * global fallback aiplatform.googleapis.com (:86-90). This draft uses the
 * non-stream `:generateContent` action (HOST-VERIFY against source; SSE
 * parsing out of scope) and an injected token provider — no credential
 * chain is invented here. pi-* imports NOT copied. Retain this notice in
 * any distribution containing this file.
 */

export type GoogleVertexErrorCode =
  | "unreachable"
  | "timeout"
  | "auth-failed"
  | "rate-limited"
  | "provider-unavailable"
  | "malformed-response";

export class GoogleVertexError extends Error {
  readonly code: GoogleVertexErrorCode;
  readonly status?: number;

  constructor(code: GoogleVertexErrorCode, message: string, status?: number) {
    super(message);
    this.name = "GoogleVertexError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export type GoogleVertexTokenProvider = (signal?: AbortSignal) => Promise<string>;

export interface GoogleVertexClientOptions {
  readonly projectId: string;
  readonly location?: string;
  /** HOST-VERIFY: source API_VERSION constant not read verbatim this turn. */
  readonly apiVersion?: string;
  /** HOST-VERIFY: regional host derivation; source defaults toward global. */
  readonly host?: string;
  /** Host-owned GCP token source (google-auth). Required per request. */
  readonly accessTokenProvider: GoogleVertexTokenProvider;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface GoogleVertexMessage {
  readonly role: string;
  readonly content: string;
}

export interface GoogleVertexChatInput {
  readonly model: string;
  readonly messages: readonly GoogleVertexMessage[];
  readonly system?: string;
  readonly signal?: AbortSignal;
}

const DEFAULT_LOCATION = "global";
const DEFAULT_API_VERSION = "v1"; // HOST-VERIFY against google-vertex.ts API_VERSION.
const DEFAULT_TIMEOUT_MS = 30_000;

function errorCodeForStatus(status: number): GoogleVertexErrorCode {
  if (status === 401 || status === 403) return "auth-failed";
  if (status === 429) return "rate-limited";
  return "provider-unavailable";
}

export class GoogleVertexClient {
  readonly #projectId: string;
  readonly #location: string;
  readonly #apiVersion: string;
  readonly #host: string;
  readonly #accessTokenProvider: GoogleVertexTokenProvider;
  readonly #fetchFn: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: GoogleVertexClientOptions) {
    if (options.projectId.trim().length === 0) {
      throw new GoogleVertexError("auth-failed", "Google Vertex requires a non-empty projectId");
    }
    this.#projectId = options.projectId.trim();
    this.#location = options.location ?? DEFAULT_LOCATION;
    this.#apiVersion = options.apiVersion ?? DEFAULT_API_VERSION;
    this.#host = options.host ?? "aiplatform.googleapis.com";
    this.#accessTokenProvider = options.accessTokenProvider;
    this.#fetchFn = options.fetchFn ?? fetch;
    const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
  }

  async chat(input: GoogleVertexChatInput): Promise<string> {
    if (input.model.trim().length === 0) {
      throw new GoogleVertexError(
        "malformed-response",
        "Google Vertex chat requires a non-empty model",
      );
    }
    let accessToken: string;
    try {
      accessToken = await this.#accessTokenProvider(input.signal);
    } catch {
      throw new GoogleVertexError("auth-failed", "Google Vertex access token provider failed");
    }
    if (accessToken.trim().length === 0) {
      throw new GoogleVertexError(
        "auth-failed",
        "Google Vertex access token provider returned empty token",
      );
    }
    const path =
      `/${this.#apiVersion}/projects/${encodeURIComponent(this.#projectId)}` +
      `/locations/${encodeURIComponent(this.#location)}` +
      `/publishers/google/models/${encodeURIComponent(input.model)}:generateContent`;
    const payload: Record<string, unknown> = {
      contents: input.messages.map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      })),
    };
    if (input.system !== undefined) {
      payload.systemInstruction = { parts: [{ text: input.system }] };
    }
    const body = await this.#requestJson<unknown>(
      path,
      {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}` },
        body: JSON.stringify(payload),
      },
      input.signal,
    );
    const parts = (
      body as {
        candidates?: readonly { content?: { parts?: readonly { text?: unknown }[] } }[];
      } | null
    )?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) {
      throw new GoogleVertexError(
        "malformed-response",
        "Google Vertex response missing candidates[0].content.parts",
      );
    }
    const texts: string[] = [];
    for (const part of parts) {
      if (typeof part?.text === "string") texts.push(part.text);
    }
    if (texts.length === 0) {
      throw new GoogleVertexError("malformed-response", "Google Vertex response has no text parts");
    }
    return texts.join("");
  }

  async #requestJson<T>(path: string, init: RequestInit, callerSignal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#timeoutMs);
    const onCallerAbort = (): void => controller.abort();
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    try {
      const response = await this.#fetchFn(`https://${this.#host}${path}`, {
        ...init,
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new GoogleVertexError(
          errorCodeForStatus(response.status),
          `HTTP ${response.status} from Vertex ${path}`,
          response.status,
        );
      }
      return (await response.json()) as T;
    } catch (err) {
      if (err instanceof GoogleVertexError) throw err;
      if (timedOut) {
        throw new GoogleVertexError(
          "timeout",
          `Google Vertex request to ${path} timed out after ${this.#timeoutMs}ms`,
        );
      }
      if (callerSignal?.aborted) {
        throw new GoogleVertexError(
          "unreachable",
          `Google Vertex request to ${path} aborted by caller`,
        );
      }
      throw new GoogleVertexError("unreachable", `Google Vertex request to ${path} failed`);
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
}
