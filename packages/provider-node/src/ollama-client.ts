/**
 * DRAFT PORT — UNVERIFIED. Not registered, not typechecked in the authoring
 * realm (no pnpm/node_modules there). Host must typecheck against this repo's
 * tsconfig, wire into provider-registry-runtime, and add mocked-transport tests
 * before enabling. See tmp-STATE-ADDENDUM-W3h.md for the host checklist.
 *
 * Provenance: adapted logic from oh-my-pi (MIT, Copyright (c) 2025 Mario
 * Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.),
 * packages/ai/src/providers/ollama.ts — POST {baseUrl}/api/chat (:589,:605),
 * HTTP status carried on OllamaApiError (:626). Imports from pi-catalog/
 * pi-utils were NOT copied (different dependency graph); this client uses
 * only global fetch so it sits behind the KanbanOS provider contract.
 * Retain this notice in any distribution containing this file.
 */

export type OllamaErrorCode =
  | "unreachable"
  | "timeout"
  | "auth-failed"
  | "rate-limited"
  | "provider-unavailable"
  | "malformed-response";

export class OllamaError extends Error {
  readonly code: OllamaErrorCode;
  readonly status?: number;

  constructor(code: OllamaErrorCode, message: string, status?: number) {
    super(message);
    this.name = "OllamaError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface OllamaClientOptions {
  readonly baseUrl: string;
  /** Optional user-supplied key for proxied/remote Ollama. Never logged. */
  readonly apiKey?: string;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface OllamaChatMessage {
  readonly role: string;
  readonly content: string;
}

export interface OllamaChatInput {
  readonly model: string;
  readonly messages: readonly OllamaChatMessage[];
  readonly signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 30_000;

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Invalid Ollama baseUrl: not a URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Invalid Ollama baseUrl: protocol must be http or https");
  }
  return trimmed;
}

function errorCodeForStatus(status: number): OllamaErrorCode {
  if (status === 401 || status === 403) return "auth-failed";
  if (status === 429) return "rate-limited";
  return "provider-unavailable";
}

export class OllamaClient {
  readonly #baseUrl: string;
  readonly #apiKey: string | undefined;
  readonly #fetchFn: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: OllamaClientOptions) {
    this.#baseUrl = normalizeBaseUrl(options.baseUrl);
    this.#apiKey = options.apiKey;
    this.#fetchFn = options.fetchFn ?? fetch;
    const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
  }

  async listModels(signal?: AbortSignal): Promise<readonly string[]> {
    const body = await this.#requestJson<unknown>("/api/tags", { method: "GET" }, signal);
    const models = (body as { models?: unknown } | null)?.models;
    if (!Array.isArray(models)) {
      throw new OllamaError("malformed-response", "Ollama /api/tags response missing models array");
    }
    const names: string[] = [];
    for (const entry of models as readonly { name?: unknown }[]) {
      if (typeof entry?.name === "string" && entry.name.length > 0) names.push(entry.name);
    }
    return Object.freeze(names);
  }

  async chat(input: OllamaChatInput): Promise<string> {
    if (input.model.trim().length === 0) {
      throw new OllamaError("malformed-response", "Ollama chat requires a non-empty model");
    }
    const body = await this.#requestJson<unknown>(
      "/api/chat",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: input.model, messages: input.messages, stream: false }),
      },
      input.signal,
    );
    const content = (body as { message?: { content?: unknown } } | null)?.message?.content;
    if (typeof content !== "string") {
      throw new OllamaError(
        "malformed-response",
        "Ollama /api/chat response missing message.content",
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
      if (this.#apiKey !== undefined && this.#apiKey.length > 0) {
        headers.set("authorization", `Bearer ${this.#apiKey}`);
      }
      const response = await this.#fetchFn(`${this.#baseUrl}${path}`, {
        ...init,
        headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new OllamaError(
          errorCodeForStatus(response.status),
          `HTTP ${response.status} from ${this.#baseUrl}${path}`,
          response.status,
        );
      }
      return (await response.json()) as T;
    } catch (err) {
      if (err instanceof OllamaError) throw err;
      if (timedOut) {
        throw new OllamaError(
          "timeout",
          `Ollama request to ${path} timed out after ${this.#timeoutMs}ms`,
        );
      }
      if (callerSignal?.aborted) {
        throw new OllamaError("unreachable", `Ollama request to ${path} aborted by caller`);
      }
      throw new OllamaError("unreachable", `Ollama request to ${path} failed`);
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
}
