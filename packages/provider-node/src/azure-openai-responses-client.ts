/**
 * DRAFT PORT — UNVERIFIED, UNREGISTERED. Host must typecheck, wire into
 * provider-registry-runtime with credentials from the credential-security
 * bound store (separate namespace), confirm /responses payload/output shapes
 * against source, and add mocked-transport tests before enabling. See
 * tmp-STATE-ADDENDUM-W3k.md.
 *
 * Provenance: kind `azure-openai-responses` from oh-my-pi (MIT, Copyright
 * (c) 2025 Mario Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs,
 * Inc.), packages/ai/src/providers/azure-openai-responses.ts — base
 * https://{resource}.openai.azure.com/openai/v1 (:260), string key becomes
 * single `api-key` header never Authorization Bearer (:297-299,:321),
 * POST {baseUrl}/responses?api-version=… (:329). Default api-version
 * "2024-10-21" from openai-completions.ts:2224 (AZURE_OPENAI_API_VERSION
 * override). Entra/token auth (source host-verify note) is OUT OF SCOPE for
 * this draft: API-key path only. pi-* imports NOT copied. Retain this notice
 * in any distribution containing this file.
 */

export type AzureOpenAIErrorCode =
  | "unreachable"
  | "timeout"
  | "auth-failed"
  | "rate-limited"
  | "provider-unavailable"
  | "malformed-response";

export class AzureOpenAIError extends Error {
  readonly code: AzureOpenAIErrorCode;
  readonly status?: number;

  constructor(code: AzureOpenAIErrorCode, message: string, status?: number) {
    super(message);
    this.name = "AzureOpenAIError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface AzureOpenAIResponsesClientOptions {
  /** User-supplied Azure OpenAI api-key. Required; never logged. */
  readonly apiKey: string;
  /** Azure resource name → https://{resource}.openai.azure.com/openai/v1 */
  readonly resourceName?: string;
  /** Full base URL override (host-verify path shape before enabling). */
  readonly baseUrl?: string;
  readonly apiVersion?: string;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface AzureChatMessage {
  readonly role: string;
  readonly content: string;
}

export interface AzureChatInput {
  readonly model: string;
  readonly messages: readonly AzureChatMessage[];
  readonly signal?: AbortSignal;
}

const DEFAULT_API_VERSION = "2024-10-21"; // HOST-VERIFY current preview pin host-side.
const DEFAULT_TIMEOUT_MS = 30_000;

function resolveBaseUrl(options: AzureOpenAIResponsesClientOptions): string {
  const raw =
    options.baseUrl ??
    (options.resourceName !== undefined && options.resourceName.trim().length > 0
      ? `https://${options.resourceName.trim()}.openai.azure.com/openai/v1`
      : undefined);
  if (raw === undefined) {
    throw new Error("Azure OpenAI requires resourceName or baseUrl");
  }
  const trimmed = raw.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Invalid Azure OpenAI baseUrl: not a URL");
  }
  if (url.protocol !== "https:") {
    throw new Error("Invalid Azure OpenAI baseUrl: protocol must be https");
  }
  return trimmed;
}

function errorCodeForStatus(status: number): AzureOpenAIErrorCode {
  if (status === 401 || status === 403) return "auth-failed";
  if (status === 429) return "rate-limited";
  return "provider-unavailable";
}

export class AzureOpenAIResponsesClient {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #apiVersion: string;
  readonly #fetchFn: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: AzureOpenAIResponsesClientOptions) {
    if (options.apiKey.trim().length === 0) {
      throw new AzureOpenAIError("auth-failed", "Azure OpenAI requires a non-empty apiKey");
    }
    this.#baseUrl = resolveBaseUrl(options);
    this.#apiKey = options.apiKey;
    this.#apiVersion = options.apiVersion ?? DEFAULT_API_VERSION;
    this.#fetchFn = options.fetchFn ?? fetch;
    const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
  }

  /**
   * No models-list method: Azure deployments are configured per-resource.
   * Host supplies model deployment names via provider config; never invent.
   */
  async chat(input: AzureChatInput): Promise<string> {
    if (input.model.trim().length === 0) {
      throw new AzureOpenAIError(
        "malformed-response",
        "Azure chat requires a non-empty model/deployment",
      );
    }
    const path = `/responses?api-version=${encodeURIComponent(this.#apiVersion)}`;
    const body = await this.#requestJson<unknown>(
      path,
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
    throw new AzureOpenAIError(
      "malformed-response",
      "Azure /responses response missing output text",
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
      headers.set("api-key", this.#apiKey);
      if (init.body !== undefined) headers.set("content-type", "application/json");
      const response = await this.#fetchFn(`${this.#baseUrl}${path}`, {
        ...init,
        headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new AzureOpenAIError(
          errorCodeForStatus(response.status),
          `HTTP ${response.status} from ${this.#baseUrl}${path}`,
          response.status,
        );
      }
      return (await response.json()) as T;
    } catch (err) {
      if (err instanceof AzureOpenAIError) throw err;
      if (timedOut) {
        throw new AzureOpenAIError(
          "timeout",
          `Azure OpenAI request to ${path} timed out after ${this.#timeoutMs}ms`,
        );
      }
      if (callerSignal?.aborted) {
        throw new AzureOpenAIError(
          "unreachable",
          `Azure OpenAI request to ${path} aborted by caller`,
        );
      }
      throw new AzureOpenAIError("unreachable", `Azure OpenAI request to ${path} failed`);
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
}
