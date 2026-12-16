/**
 * DRAFT PORT — UNVERIFIED, UNREGISTERED. Host must typecheck, wire into
 * provider-registry-runtime with credentials from the credential-security
 * bound store (separate namespace), confirm endpoints against
 * resolveGoogleBaseUrl/models handling in source, and add mocked-transport
 * tests before enabling. See tmp-STATE-ADDENDUM-W3k.md.
 *
 * Provenance: kind `google-generative-ai` from oh-my-pi (MIT, Copyright (c)
 * 2025 Mario Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.),
 * packages/ai/src/providers/google.ts — default base
 * https://generativelanguage.googleapis.com/v1beta (:16), `x-goog-api-key`
 * header (:43). HOST-VERIFY: `:generateContent` action suffix and /models
 * response shape were not read verbatim from source this turn. pi-* imports
 * NOT copied. Retain this notice in any distribution containing this file.
 */

export type GoogleErrorCode =
  | "unreachable"
  | "timeout"
  | "auth-failed"
  | "rate-limited"
  | "provider-unavailable"
  | "malformed-response";

export class GoogleError extends Error {
  readonly code: GoogleErrorCode;
  readonly status?: number;

  constructor(code: GoogleErrorCode, message: string, status?: number) {
    super(message);
    this.name = "GoogleError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface GoogleClientOptions {
  /** User-supplied Google AI API key (x-goog-api-key). Required; never logged. */
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface GoogleChatMessage {
  readonly role: string;
  readonly content: string;
}

export interface GoogleChatInput {
  readonly model: string;
  readonly messages: readonly GoogleChatMessage[];
  readonly system?: string;
  readonly signal?: AbortSignal;
}

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_TIMEOUT_MS = 30_000;

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Invalid Google baseUrl: not a URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Invalid Google baseUrl: protocol must be http or https");
  }
  return trimmed;
}

function errorCodeForStatus(status: number): GoogleErrorCode {
  if (status === 401 || status === 403) return "auth-failed";
  if (status === 429) return "rate-limited";
  return "provider-unavailable";
}

export class GoogleClient {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #fetchFn: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: GoogleClientOptions) {
    if (options.apiKey.trim().length === 0) {
      throw new GoogleError("auth-failed", "Google Generative AI requires a non-empty apiKey");
    }
    this.#baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
    this.#apiKey = options.apiKey;
    this.#fetchFn = options.fetchFn ?? fetch;
    const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
  }

  async listModels(signal?: AbortSignal): Promise<readonly string[]> {
    const body = await this.#requestJson<unknown>("/models", { method: "GET" }, signal);
    const models = (body as { models?: unknown } | null)?.models;
    if (!Array.isArray(models)) {
      throw new GoogleError("malformed-response", "Google /models response missing models array");
    }
    const ids: string[] = [];
    for (const entry of models as readonly { name?: unknown }[]) {
      const name = entry?.name;
      if (typeof name === "string" && name.length > 0) {
        ids.push(name.startsWith("models/") ? name.slice("models/".length) : name);
      }
    }
    return Object.freeze(ids);
  }

  async chat(input: GoogleChatInput): Promise<string> {
    if (input.model.trim().length === 0) {
      throw new GoogleError("malformed-response", "Google chat requires a non-empty model");
    }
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
      `/models/${encodeURIComponent(input.model)}:generateContent`,
      { method: "POST", body: JSON.stringify(payload) },
      input.signal,
    );
    const parts = (
      body as {
        candidates?: readonly { content?: { parts?: readonly { text?: unknown }[] } }[];
      } | null
    )?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) {
      throw new GoogleError(
        "malformed-response",
        "Google generateContent response missing candidates[0].content.parts",
      );
    }
    const texts: string[] = [];
    for (const part of parts) {
      if (typeof part?.text === "string") texts.push(part.text);
    }
    if (texts.length === 0) {
      throw new GoogleError(
        "malformed-response",
        "Google generateContent response has no text parts",
      );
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
      const headers = new Headers(init.headers);
      headers.set("x-goog-api-key", this.#apiKey);
      if (init.body !== undefined) headers.set("content-type", "application/json");
      const response = await this.#fetchFn(`${this.#baseUrl}${path}`, {
        ...init,
        headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new GoogleError(
          errorCodeForStatus(response.status),
          `HTTP ${response.status} from ${this.#baseUrl}${path}`,
          response.status,
        );
      }
      return (await response.json()) as T;
    } catch (err) {
      if (err instanceof GoogleError) throw err;
      if (timedOut) {
        throw new GoogleError(
          "timeout",
          `Google request to ${path} timed out after ${this.#timeoutMs}ms`,
        );
      }
      if (callerSignal?.aborted) {
        throw new GoogleError("unreachable", `Google request to ${path} aborted by caller`);
      }
      throw new GoogleError("unreachable", `Google request to ${path} failed`);
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
}
