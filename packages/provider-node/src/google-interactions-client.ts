/**
 * DRAFT PORT — UNVERIFIED, UNREGISTERED. Host must typecheck, confirm the
 * Interactions payload/output shapes against google-interactions.ts (only
 * base URL, Bearer auth, POST method, and `/interactions` path were read
 * verbatim this turn), wire into provider-registry-runtime with credentials
 * from the credential-security bound store, and add mocked-transport tests
 * before enabling. See tmp-STATE-ADDENDUM-W3m.md.
 *
 * Provenance: kind `google-interactions` from oh-my-pi (MIT, Copyright (c)
 * 2025 Mario Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.),
 * packages/ai/src/providers/google-interactions.ts — base
 * https://generativelanguage.googleapis.com/v1beta (:60), standard
 * `/interactions` method (:62; per-user-quota variant
 * `/interactions:createPerUserQuota` :65 OUT OF SCOPE), Authorization Bearer
 * (:820), POST (:835). pi-* imports NOT copied. Retain this notice in any
 * distribution containing this file.
 */

export type GoogleInteractionsErrorCode =
  | "unreachable"
  | "timeout"
  | "auth-failed"
  | "rate-limited"
  | "provider-unavailable"
  | "malformed-response";

export class GoogleInteractionsError extends Error {
  readonly code: GoogleInteractionsErrorCode;
  readonly status?: number;

  constructor(code: GoogleInteractionsErrorCode, message: string, status?: number) {
    super(message);
    this.name = "GoogleInteractionsError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface GoogleInteractionsClientOptions {
  /** User-supplied Google AI key sent as Bearer. Required; never logged. */
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface GoogleInteractionsMessage {
  readonly role: string;
  readonly content: string;
}

export interface GoogleInteractionsChatInput {
  readonly model: string;
  readonly messages: readonly GoogleInteractionsMessage[];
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
    throw new Error("Invalid Google Interactions baseUrl: not a URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Invalid Google Interactions baseUrl: protocol must be http or https");
  }
  return trimmed;
}

function errorCodeForStatus(status: number): GoogleInteractionsErrorCode {
  if (status === 401 || status === 403) return "auth-failed";
  if (status === 429) return "rate-limited";
  return "provider-unavailable";
}

export class GoogleInteractionsClient {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #fetchFn: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: GoogleInteractionsClientOptions) {
    if (options.apiKey.trim().length === 0) {
      throw new GoogleInteractionsError(
        "auth-failed",
        "Google Interactions requires a non-empty apiKey",
      );
    }
    this.#baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
    this.#apiKey = options.apiKey;
    this.#fetchFn = options.fetchFn ?? fetch;
    const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
  }

  async chat(input: GoogleInteractionsChatInput): Promise<string> {
    if (input.model.trim().length === 0) {
      throw new GoogleInteractionsError(
        "malformed-response",
        "Google Interactions chat requires a non-empty model",
      );
    }
    // HOST-VERIFY payload shape against google-interactions.ts before enabling.
    const payload: Record<string, unknown> = {
      model: input.model,
      input: input.messages.map((m) => ({
        role: m.role,
        content: [{ type: "text", text: m.content }],
      })),
    };
    if (input.system !== undefined) payload.system = input.system;
    const body = await this.#requestJson<unknown>(
      "/interactions",
      { method: "POST", body: JSON.stringify(payload) },
      input.signal,
    );
    const direct = (body as { output_text?: unknown } | null)?.output_text;
    if (typeof direct === "string" && direct.length > 0) return direct;
    const output = (body as { output?: unknown } | null)?.output;
    if (Array.isArray(output)) {
      const parts: string[] = [];
      for (const item of output as readonly { content?: unknown; text?: unknown }[]) {
        if (typeof item?.text === "string") parts.push(item.text);
        const content = item?.content;
        if (!Array.isArray(content)) continue;
        for (const block of content as readonly { text?: unknown }[]) {
          if (typeof block?.text === "string") parts.push(block.text);
        }
      }
      if (parts.length > 0) return parts.join("");
    }
    throw new GoogleInteractionsError(
      "malformed-response",
      "Google Interactions response missing output text",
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
        throw new GoogleInteractionsError(
          errorCodeForStatus(response.status),
          `HTTP ${response.status} from ${this.#baseUrl}${path}`,
          response.status,
        );
      }
      return (await response.json()) as T;
    } catch (err) {
      if (err instanceof GoogleInteractionsError) throw err;
      if (timedOut) {
        throw new GoogleInteractionsError(
          "timeout",
          `Google Interactions request to ${path} timed out after ${this.#timeoutMs}ms`,
        );
      }
      if (callerSignal?.aborted) {
        throw new GoogleInteractionsError(
          "unreachable",
          `Google Interactions request to ${path} aborted by caller`,
        );
      }
      throw new GoogleInteractionsError(
        "unreachable",
        `Google Interactions request to ${path} failed`,
      );
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
}
