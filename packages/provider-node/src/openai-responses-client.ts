/**
 * DRAFT PORT — UNVERIFIED, UNREGISTERED. Host must typecheck, wire into
 * provider-registry-runtime with credentials from the credential-security
 * bound store (separate namespace), confirm auth header + payload/output
 * shapes against source, and add mocked-transport tests before enabling.
 * See tmp-STATE-ADDENDUM-W3l.md.
 *
 * Provenance: kind `openai-responses` from oh-my-pi (MIT, Copyright (c) 2025
 * Mario Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.),
 * packages/ai/src/providers/openai-responses.ts — default base
 * https://api.openai.com/v1 (:817), POST {baseUrl}/responses (:818).
 * WebSocket response.create preference (:154), resume GET /responses/{id}
 * (:273,:1390), and store semantics (:577) are OUT OF SCOPE for this draft:
 * single non-stream HTTP request only. HOST-VERIFY Authorization header
 * construction in source transport (not read verbatim this turn). pi-*
 * imports NOT copied. Retain this notice in any distribution containing
 * this file.
 */

export type OpenAIResponsesErrorCode =
  | "unreachable"
  | "timeout"
  | "auth-failed"
  | "rate-limited"
  | "provider-unavailable"
  | "malformed-response";

export class OpenAIResponsesError extends Error {
  readonly code: OpenAIResponsesErrorCode;
  readonly status?: number;

  constructor(code: OpenAIResponsesErrorCode, message: string, status?: number) {
    super(message);
    this.name = "OpenAIResponsesError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface OpenAIResponsesClientOptions {
  /** User-supplied OpenAI key. Required; never logged. */
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface OpenAIResponsesMessage {
  readonly role: string;
  readonly content: string;
}

export interface OpenAIResponsesChatInput {
  readonly model: string;
  readonly messages: readonly OpenAIResponsesMessage[];
  readonly signal?: AbortSignal;
}

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_TIMEOUT_MS = 30_000;

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Invalid OpenAI Responses baseUrl: not a URL");
  }
  if (url.protocol !== "https:") {
    throw new Error("Invalid OpenAI Responses baseUrl: protocol must be https");
  }
  return trimmed;
}

function errorCodeForStatus(status: number): OpenAIResponsesErrorCode {
  if (status === 401 || status === 403) return "auth-failed";
  if (status === 429) return "rate-limited";
  return "provider-unavailable";
}

export class OpenAIResponsesClient {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #fetchFn: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: OpenAIResponsesClientOptions) {
    if (options.apiKey.trim().length === 0) {
      throw new OpenAIResponsesError("auth-failed", "OpenAI Responses requires a non-empty apiKey");
    }
    this.#baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
    this.#apiKey = options.apiKey;
    this.#fetchFn = options.fetchFn ?? fetch;
    const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
  }

  async chat(input: OpenAIResponsesChatInput): Promise<string> {
    if (input.model.trim().length === 0) {
      throw new OpenAIResponsesError(
        "malformed-response",
        "OpenAI Responses chat requires a non-empty model",
      );
    }
    const body = await this.#requestJson<unknown>(
      "/responses",
      {
        method: "POST",
        body: JSON.stringify({
          model: input.model,
          input: input.messages.map((m) => ({ role: m.role, content: m.content })),
          stream: false,
        }),
      },
      input.signal,
    );
    const direct = (body as { output_text?: unknown } | null)?.output_text;
    if (typeof direct === "string" && direct.length > 0) return direct;
    const output = (body as { output?: unknown } | null)?.output;
    if (Array.isArray(output)) {
      const parts: string[] = [];
      for (const item of output as readonly { content?: unknown }[]) {
        const content = item?.content;
        if (!Array.isArray(content)) continue;
        for (const block of content as readonly { text?: unknown }[]) {
          if (typeof block?.text === "string") parts.push(block.text);
        }
      }
      if (parts.length > 0) return parts.join("");
    }
    throw new OpenAIResponsesError(
      "malformed-response",
      "OpenAI Responses response missing output text",
    );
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
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${this.#apiKey}`);
      if (init.body !== undefined) headers.set("content-type", "application/json");
      const response = await this.#fetchFn(`${this.#baseUrl}${path}`, {
        ...init,
        headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new OpenAIResponsesError(
          errorCodeForStatus(response.status),
          `HTTP ${response.status} from ${this.#baseUrl}${path}`,
          response.status,
        );
      }
      return (await response.json()) as T;
    } catch (err) {
      if (err instanceof OpenAIResponsesError) throw err;
      if (timedOut) {
        throw new OpenAIResponsesError(
          "timeout",
          `OpenAI Responses request to ${path} timed out after ${this.#timeoutMs}ms`,
        );
      }
      if (callerSignal?.aborted) {
        throw new OpenAIResponsesError(
          "unreachable",
          `OpenAI Responses request to ${path} aborted by caller`,
        );
      }
      throw new OpenAIResponsesError("unreachable", `OpenAI Responses request to ${path} failed`);
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
}
