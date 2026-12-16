/**
 * DRAFT PORT — UNVERIFIED, UNREGISTERED. Host must typecheck, wire into
 * provider-registry-runtime with credentials from the credential-security
 * bound store, and add mocked-transport tests before enabling. Continuity
 * rule: existing OpenRouter behavior (incl. attribution headers from
 * packages/shared/src/openrouter-attribution.ts, title now "KanbanOS")
 * must pass regression before/after this client is adopted; do not replace
 * the live path until the host regression is green. See
 * tmp-STATE-ADDENDUM-W3i.md.
 *
 * Provenance: kind `openrouter` from oh-my-pi (MIT, Copyright (c) 2025 Mario
 * Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.),
 * packages/ai/src/api-registry.ts:22; generation module passes caller headers
 * through and reads structured errors (openrouter-generation.ts:10,12,26).
 * Transport here is the OpenAI-compatible surface OpenRouter exposes
 * (GET /models, POST /chat/completions). pi-* imports NOT copied. Retain this
 * notice in any distribution containing this file.
 */

export type OpenRouterErrorCode =
  | "unreachable"
  | "timeout"
  | "auth-failed"
  | "rate-limited"
  | "provider-unavailable"
  | "malformed-response";

export class OpenRouterError extends Error {
  readonly code: OpenRouterErrorCode;
  readonly status?: number;

  constructor(code: OpenRouterErrorCode, message: string, status?: number) {
    super(message);
    this.name = "OpenRouterError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface OpenRouterClientOptions {
  /** User-supplied OpenRouter key. Required; never logged, never defaulted. */
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
  /**
   * Extra headers merged into every request (host injects
   * OPENROUTER_ATTRIBUTION_HEADERS via withOpenRouterAttributionHeaders).
   */
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

export interface OpenRouterChatMessage {
  readonly role: string;
  readonly content: string;
}

export interface OpenRouterChatInput {
  readonly model: string;
  readonly messages: readonly OpenRouterChatMessage[];
  readonly signal?: AbortSignal;
}

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_TIMEOUT_MS = 30_000;

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Invalid OpenRouter baseUrl: not a URL");
  }
  if (url.protocol !== "https:") {
    throw new Error("Invalid OpenRouter baseUrl: protocol must be https");
  }
  return trimmed;
}

function errorCodeForStatus(status: number): OpenRouterErrorCode {
  if (status === 401 || status === 403) return "auth-failed";
  if (status === 429) return "rate-limited";
  return "provider-unavailable";
}

export class OpenRouterClient {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #fetchFn: typeof fetch;
  readonly #timeoutMs: number;
  readonly #extraHeaders: Readonly<Record<string, string>>;

  constructor(options: OpenRouterClientOptions) {
    if (options.apiKey.trim().length === 0) {
      throw new OpenRouterError("auth-failed", "OpenRouter requires a non-empty apiKey");
    }
    this.#baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
    this.#apiKey = options.apiKey;
    this.#fetchFn = options.fetchFn ?? fetch;
    const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
    this.#extraHeaders = options.extraHeaders ?? {};
  }

  async listModels(signal?: AbortSignal): Promise<readonly string[]> {
    const body = await this.#requestJson<unknown>("/models", { method: "GET" }, signal);
    const data = (body as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) {
      throw new OpenRouterError(
        "malformed-response",
        "OpenRouter /models response missing data array",
      );
    }
    const ids: string[] = [];
    for (const entry of data as readonly { id?: unknown }[]) {
      if (typeof entry?.id === "string" && entry.id.length > 0) ids.push(entry.id);
    }
    return Object.freeze(ids);
  }

  async chat(input: OpenRouterChatInput): Promise<string> {
    if (input.model.trim().length === 0) {
      throw new OpenRouterError("malformed-response", "OpenRouter chat requires a non-empty model");
    }
    const body = await this.#requestJson<unknown>(
      "/chat/completions",
      {
        method: "POST",
        body: JSON.stringify({ model: input.model, messages: input.messages, stream: false }),
      },
      input.signal,
    );
    const content = (body as { choices?: readonly { message?: { content?: unknown } }[] } | null)
      ?.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      throw new OpenRouterError(
        "malformed-response",
        "OpenRouter /chat/completions response missing choices[0].message.content",
      );
    }
    return content;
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
      for (const [name, value] of Object.entries(this.#extraHeaders)) {
        headers.set(name, value);
      }
      headers.set("authorization", `Bearer ${this.#apiKey}`);
      if (init.body !== undefined) headers.set("content-type", "application/json");
      const response = await this.#fetchFn(`${this.#baseUrl}${path}`, {
        ...init,
        headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new OpenRouterError(
          errorCodeForStatus(response.status),
          `HTTP ${response.status} from ${this.#baseUrl}${path}`,
          response.status,
        );
      }
      return (await response.json()) as T;
    } catch (err) {
      if (err instanceof OpenRouterError) throw err;
      if (timedOut) {
        throw new OpenRouterError(
          "timeout",
          `OpenRouter request to ${path} timed out after ${this.#timeoutMs}ms`,
        );
      }
      if (callerSignal?.aborted) {
        throw new OpenRouterError("unreachable", `OpenRouter request to ${path} aborted by caller`);
      }
      throw new OpenRouterError("unreachable", `OpenRouter request to ${path} failed`);
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
}
