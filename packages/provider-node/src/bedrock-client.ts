/**
 * DRAFT PORT — UNVERIFIED, UNREGISTERED. Host must typecheck, supply a real
 * SigV4 signer (source: signRequest from ./aws-sigv4, amazon-bedrock.ts:57,
 * invoked :285) backed by the AWS credential chain, wire into
 * provider-registry-runtime, confirm Converse path/payload against source,
 * and add mocked-transport tests before enabling. Unsigned requests are
 * REFUSED by this draft when neither signer nor bearer key is configured —
 * no fake signing. See tmp-STATE-ADDENDUM-W3l.md.
 *
 * Provenance: kind `bedrock-converse-stream` from oh-my-pi (MIT, Copyright
 * (c) 2025 Mario Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs,
 * Inc.), packages/ai/src/providers/amazon-bedrock.ts — direct HTTPS to
 * bedrock-runtime.{region}.amazonaws.com (:6,:187), Bearer API key ahead of
 * SigV4 (:129), Converse service model (:440). Streaming decode out of
 * scope (non-stream Converse only). HOST-VERIFY exact `/model/{id}/converse`
 * path + payload field names against source/AWS docs. pi-* imports NOT
 * copied. Retain this notice in any distribution containing this file.
 */

export type BedrockErrorCode =
  | "unreachable"
  | "timeout"
  | "auth-failed"
  | "rate-limited"
  | "provider-unavailable"
  | "malformed-response";

export class BedrockError extends Error {
  readonly code: BedrockErrorCode;
  readonly status?: number;

  constructor(code: BedrockErrorCode, message: string, status?: number) {
    super(message);
    this.name = "BedrockError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface BedrockSignInput {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly region: string;
  readonly service: string;
}

export type BedrockSigner = (input: BedrockSignInput) => Promise<Readonly<Record<string, string>>>;

export interface BedrockClientOptions {
  readonly region: string;
  /** Bedrock API key (Bearer, ahead of SigV4 per source :129). Never logged. */
  readonly bearerApiKey?: string;
  /** Host-supplied SigV4 signer (aws-sigv4 signRequest equivalent). */
  readonly signer?: BedrockSigner;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface BedrockChatMessage {
  readonly role: string;
  readonly content: string;
}

export interface BedrockChatInput {
  readonly modelId: string;
  readonly messages: readonly BedrockChatMessage[];
  readonly system?: string;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_TOKENS = 1024;

function errorCodeForStatus(status: number): BedrockErrorCode {
  if (status === 401 || status === 403) return "auth-failed";
  if (status === 429) return "rate-limited";
  return "provider-unavailable";
}

export class BedrockClient {
  readonly #region: string;
  readonly #bearerApiKey: string | undefined;
  readonly #signer: BedrockSigner | undefined;
  readonly #fetchFn: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: BedrockClientOptions) {
    if (options.region.trim().length === 0) {
      throw new BedrockError("auth-failed", "Bedrock requires a non-empty region");
    }
    if (
      options.signer === undefined &&
      (options.bearerApiKey === undefined || options.bearerApiKey.trim().length === 0)
    ) {
      throw new BedrockError(
        "auth-failed",
        "Bedrock requires a SigV4 signer or a bearer API key; unsigned requests are refused",
      );
    }
    this.#region = options.region.trim();
    this.#bearerApiKey = options.bearerApiKey;
    this.#signer = options.signer;
    this.#fetchFn = options.fetchFn ?? fetch;
    const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
  }

  async chat(input: BedrockChatInput): Promise<string> {
    if (input.modelId.trim().length === 0) {
      throw new BedrockError("malformed-response", "Bedrock chat requires a non-empty modelId");
    }
    const url = `https://bedrock-runtime.${this.#region}.amazonaws.com/model/${encodeURIComponent(input.modelId)}/converse`;
    const payload: Record<string, unknown> = {
      messages: input.messages.map((m) => ({
        role: m.role,
        content: [{ text: m.content }],
      })),
      inferenceConfig: { maxTokens: input.maxTokens ?? DEFAULT_MAX_TOKENS },
    };
    if (input.system !== undefined) payload.system = [{ text: input.system }];
    const bodyText = JSON.stringify(payload);
    const baseHeaders: Record<string, string> = { "content-type": "application/json" };
    let headers: Record<string, string>;
    if (this.#bearerApiKey !== undefined && this.#bearerApiKey.trim().length > 0) {
      headers = { ...baseHeaders, authorization: `Bearer ${this.#bearerApiKey}` };
    } else if (this.#signer !== undefined) {
      let signed: Readonly<Record<string, string>>;
      try {
        signed = await this.#signer({
          method: "POST",
          url,
          headers: baseHeaders,
          body: bodyText,
          region: this.#region,
          service: "bedrock",
        });
      } catch {
        throw new BedrockError("auth-failed", "Bedrock SigV4 signer failed");
      }
      headers = { ...baseHeaders, ...signed };
    } else {
      throw new BedrockError("auth-failed", "Bedrock request has no signer or bearer key");
    }
    const body = await this.#requestJson<unknown>(
      url,
      { method: "POST", headers, body: bodyText },
      input.signal,
    );
    const content = (body as { output?: { message?: { content?: unknown } } } | null)?.output
      ?.message?.content;
    if (!Array.isArray(content)) {
      throw new BedrockError(
        "malformed-response",
        "Bedrock Converse response missing output.message.content",
      );
    }
    const parts: string[] = [];
    for (const block of content as readonly { text?: unknown }[]) {
      if (typeof block?.text === "string") parts.push(block.text);
    }
    if (parts.length === 0) {
      throw new BedrockError("malformed-response", "Bedrock Converse response has no text blocks");
    }
    return parts.join("");
  }

  async #requestJson<T>(url: string, init: RequestInit, callerSignal?: AbortSignal): Promise<T> {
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
      const response = await this.#fetchFn(url, { ...init, signal: controller.signal });
      if (!response.ok) {
        throw new BedrockError(
          errorCodeForStatus(response.status),
          `HTTP ${response.status} from Bedrock Converse`,
          response.status,
        );
      }
      return (await response.json()) as T;
    } catch (err) {
      if (err instanceof BedrockError) throw err;
      if (timedOut) {
        throw new BedrockError("timeout", `Bedrock request timed out after ${this.#timeoutMs}ms`);
      }
      if (callerSignal?.aborted) {
        throw new BedrockError("unreachable", "Bedrock request aborted by caller");
      }
      throw new BedrockError("unreachable", "Bedrock request failed");
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
}
