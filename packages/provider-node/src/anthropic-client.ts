/**
 * DRAFT PORT — UNVERIFIED, UNREGISTERED. Host must typecheck, wire into
 * provider-registry-runtime with credentials from the credential-security
 * bound store (separate namespace), and add mocked-transport tests before
 * enabling. See tmp-STATE-ADDENDUM-W3j.md.
 *
 * Provenance: kind `anthropic-messages` from oh-my-pi (MIT, Copyright (c)
 * 2025 Mario Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.),
 * packages/ai/src/providers/anthropic.ts — POST {baseUrl}/v1/messages
 * (:1822, `?beta=true` only for OAuth), `anthropic-version` header via
 * resolveAnthropicApiVersion (:3157,:3178). Auth variants in source (OAuth
 * bearer, Copilot, OpenCode Go/Zen X-Api-Key :3347-3352) are OUT OF SCOPE for
 * this draft: API-key (x-api-key) path only. pi-* imports NOT copied. Retain
 * this notice in any distribution containing this file.
 */

export type AnthropicErrorCode =
  | "unreachable"
  | "timeout"
  | "auth-failed"
  | "rate-limited"
  | "provider-unavailable"
  | "malformed-response";

export class AnthropicError extends Error {
  readonly code: AnthropicErrorCode;
  readonly status?: number;

  constructor(code: AnthropicErrorCode, message: string, status?: number) {
    super(message);
    this.name = "AnthropicError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface AnthropicClientOptions {
  /** User-supplied Anthropic API key (x-api-key). Required; never logged. */
  readonly apiKey: string;
  readonly baseUrl?: string;
  /**
   * HOST-VERIFY: literal default below was not read from oh-my-pi source
   * (resolveAnthropicApiVersion at anthropic.ts:3157 computes it per baseUrl).
   * Confirm the correct value host-side before enabling.
   */
  readonly anthropicVersion?: string;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

export interface AnthropicChatMessage {
  readonly role: string;
  readonly content: string;
}

export interface AnthropicChatInput {
  readonly model: string;
  readonly messages: readonly AnthropicChatMessage[];
  readonly system?: string;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
}

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01"; // HOST-VERIFY, see options doc.
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_TOKENS = 1024;

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Invalid Anthropic baseUrl: not a URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Invalid Anthropic baseUrl: protocol must be http or https");
  }
  return trimmed;
}

function errorCodeForStatus(status: number): AnthropicErrorCode {
  if (status === 401 || status === 403) return "auth-failed";
  if (status === 429) return "rate-limited";
  return "provider-unavailable";
}

export class AnthropicClient {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #anthropicVersion: string;
  readonly #fetchFn: typeof fetch;
  readonly #timeoutMs: number;
  readonly #extraHeaders: Readonly<Record<string, string>>;

  constructor(options: AnthropicClientOptions) {
    if (options.apiKey.trim().length === 0) {
      throw new AnthropicError("auth-failed", "Anthropic requires a non-empty apiKey");
    }
    this.#baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
    this.#apiKey = options.apiKey;
    this.#anthropicVersion = options.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    this.#fetchFn = options.fetchFn ?? fetch;
    const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
    this.#extraHeaders = options.extraHeaders ?? {};
  }

  async listModels(signal?: AbortSignal): Promise<readonly string[]> {
    const body = await this.#requestJson<unknown>("/v1/models", { method: "GET" }, signal);
    const data = (body as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) {
      throw new AnthropicError(
        "malformed-response",
        "Anthropic /v1/models response missing data array",
      );
    }
    const ids: string[] = [];
    for (const entry of data as readonly { id?: unknown }[]) {
      if (typeof entry?.id === "string" && entry.id.length > 0) ids.push(entry.id);
    }
    return Object.freeze(ids);
  }

  async chat(input: AnthropicChatInput): Promise<string> {
    if (input.model.trim().length === 0) {
      throw new AnthropicError("malformed-response", "Anthropic chat requires a non-empty model");
    }
    const payload: Record<string, unknown> = {
      model: input.model,
      max_tokens: input.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages: input.messages,
    };
    if (input.system !== undefined) payload.system = input.system;
    const body = await this.#requestJson<unknown>(
      "/v1/messages",
      { method: "POST", body: JSON.stringify(payload) },
      input.signal,
    );
    const blocks = (body as { content?: unknown } | null)?.content;
    if (!Array.isArray(blocks)) {
      throw new AnthropicError(
        "malformed-response",
        "Anthropic /v1/messages response missing content array",
      );
    }
    const parts: string[] = [];
    for (const block of blocks as readonly { type?: unknown; text?: unknown }[]) {
      if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
    }
    if (parts.length === 0) {
      throw new AnthropicError(
        "malformed-response",
        "Anthropic /v1/messages response has no text blocks",
      );
    }
    return parts.join("");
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
      headers.set("x-api-key", this.#apiKey);
      headers.set("anthropic-version", this.#anthropicVersion);
      if (init.body !== undefined) headers.set("content-type", "application/json");
      const response = await this.#fetchFn(`${this.#baseUrl}${path}`, {
        ...init,
        headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new AnthropicError(
          errorCodeForStatus(response.status),
          `HTTP ${response.status} from ${this.#baseUrl}${path}`,
          response.status,
        );
      }
      return (await response.json()) as T;
    } catch (err) {
      if (err instanceof AnthropicError) throw err;
      if (timedOut) {
        throw new AnthropicError(
          "timeout",
          `Anthropic request to ${path} timed out after ${this.#timeoutMs}ms`,
        );
      }
      if (callerSignal?.aborted) {
        throw new AnthropicError("unreachable", `Anthropic request to ${path} aborted by caller`);
      }
      throw new AnthropicError("unreachable", `Anthropic request to ${path} failed`);
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
}
