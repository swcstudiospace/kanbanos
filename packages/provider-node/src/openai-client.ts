/**
 * DRAFT PORT — UNVERIFIED, UNREGISTERED. Host must typecheck, wire into
 * provider-registry-runtime with credentials from the credential-security
 * bound store (separate namespace), and add mocked-transport tests before
 * enabling. See tmp-STATE-ADDENDUM-W3j.md.
 *
 * Provenance: kind `openai-completions` from oh-my-pi (MIT, Copyright (c)
 * 2025 Mario Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.),
 * packages/ai/src/providers/openai-completions.ts — POST
 * {baseUrl}/chat/completions (:1097-1098), defaultBaseUrl
 * https://api.openai.com/v1 (:2235). pi-* imports NOT copied; global fetch
 * only behind the KanbanOS provider contract. Retain this notice in any
 * distribution containing this file.
 */

export type OpenAIErrorCode =
  | "unreachable"
  | "timeout"
  | "auth-failed"
  | "rate-limited"
  | "provider-unavailable"
  | "malformed-response";

export class OpenAIError extends Error {
  readonly code: OpenAIErrorCode;
  readonly status?: number;

  constructor(code: OpenAIErrorCode, message: string, status?: number) {
    super(message);
    this.name = "OpenAIError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface OpenAIClientOptions {
  /** User-supplied OpenAI key. Required; never logged, never defaulted. */
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

export interface OpenAIChatMessage {
  readonly role: string;
  readonly content: string;
}

export interface OpenAIChatInput {
  readonly model: string;
  readonly messages: readonly OpenAIChatMessage[];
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
    throw new Error("Invalid OpenAI baseUrl: not a URL");
  }
  if (url.protocol !== "https:") {
    throw new Error("Invalid OpenAI baseUrl: protocol must be https");
  }
  return trimmed;
}

function errorCodeForStatus(status: number): OpenAIErrorCode {
  if (status === 401 || status === 403) return "auth-failed";
  if (status === 429) return "rate-limited";
  return "provider-unavailable";
}

export class OpenAIClient {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #fetchFn: typeof fetch;
  readonly #timeoutMs: number;
  readonly #extraHeaders: Readonly<Record<string, string>>;

  constructor(options: OpenAIClientOptions) {
    if (options.apiKey.trim().length === 0) {
      throw new OpenAIError("auth-failed", "OpenAI requires a non-empty apiKey");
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
      throw new OpenAIError("malformed-response", "OpenAI /models response missing data array");
    }
    const ids: string[] = [];
    for (const entry of data as readonly { id?: unknown }[]) {
      if (typeof entry?.id === "string" && entry.id.length > 0) ids.push(entry.id);
    }
    return Object.freeze(ids);
  }

  async chat(input: OpenAIChatInput): Promise<string> {
    if (input.model.trim().length === 0) {
      throw new OpenAIError("malformed-response", "OpenAI chat requires a non-empty model");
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
      throw new OpenAIError(
        "malformed-response",
        "OpenAI /chat/completions response missing choices[0].message.content",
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
        throw new OpenAIError(
          errorCodeForStatus(response.status),
          `HTTP ${response.status} from ${this.#baseUrl}${path}`,
          response.status,
        );
      }
      return (await response.json()) as T;
    } catch (err) {
      if (err instanceof OpenAIError) throw err;
      if (timedOut) {
        throw new OpenAIError(
          "timeout",
          `OpenAI request to ${path} timed out after ${this.#timeoutMs}ms`,
        );
      }
      if (callerSignal?.aborted) {
        throw new OpenAIError("unreachable", `OpenAI request to ${path} aborted by caller`);
      }
      throw new OpenAIError("unreachable", `OpenAI request to ${path} failed`);
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
}
