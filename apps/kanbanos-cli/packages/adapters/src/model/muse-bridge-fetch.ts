// Muse AI bridge fetch shim (W4, kanbanos-tools-wiring).
//
// Translates the OpenAI chat-completions shape the AI SDK layer produces
// into the Muse session-provider bridge's dispatch protocol
// (muse_session_provider/provider.py, contract 1.0.0):
//
//   - model listing: GET {root}/provider -> `roster` tiers. The bridge
//     publishes tiers only (ember = default, wonder = escalation-only and
//     reason-gated, haiku/spark = budget); it publishes NO context windows
//     or other model properties, so this shim invents none either.
//   - one model call -> one dispatch: POST {root}/dispatch with
//     {contract_version: "1.0.0", tool: "session.dispatch", arguments:
//     {prompt, tier: <modelId>, tool_surface: "kanbanos"}}. The full
//     conversation is rendered into the dispatch prompt; the remote Muse
//     session runs with the KanbanOS tool surface and its final summary is
//     the completion text (the bridge is async store-and-forward — no
//     synchronous chat-completions endpoint exists for the app pool).
//   - streaming: poll GET {root}/dispatch/<id>/events and the dispatch
//     record; terminal COMPLETED -> finish chunk, FAILED/CANCELLED -> a
//     specific error carrying the bridge's status/summary, never a
//     fabricated partial answer.
//   - HITL: an open HITL question (WAITING_HITL / hitl.question event)
//     surfaces as a MuseBridgeHitlPauseError naming the dispatch — the
//     shim never answers a HITL question itself. The paused dispatch is
//     left WAITING_HITL on the bridge; once answered through the bridge's
//     HITL channel the caller resumes polling that same dispatch via
//     `resumeDispatchId` instead of retrying (a retry would POST a new
//     dispatch and start a second agentic session for the same work).
//   - max output tokens: the bridge dispatch protocol has no such field,
//     so a configured max_tokens limit is rejected loudly instead of
//     being silently dropped.
//   - latency: a dispatch is a whole Muse session (minutes). No HTTP-style
//     short timeout is imposed on the event poll; an aborted caller signal
//     maps to the bridge's POST /dispatch/<id>/cancel route (the kanbanos
//     principal may cancel), attempted best-effort before the abort error.
//
// Endpoint resolution (never hard-coded): the caller injects
// `resolveEndpoint` (model-execution wires the persisted
// `muse-bridge:endpoint` credential, then KANBANOS_MUSE_BRIDGE_URL);
// the only other credential-bearing source is a code-supplied trusted
// `baseUrl` (model-execution passes the provider baseUrl only when it
// matches the publisher trustedBaseUrl anchor — a user-supplied provider
// baseUrl is never an arbitrary-host fallback for the bridge token).
// The SDK request URL is NEVER treated as the bridge root —
// it is derived from provider baseURL, so trusting it would send the
// bridge Bearer token to whatever host that generic path named. When
// neither source is present the shim fails loudly before sending
// anything. A persisted endpoint usually names the probe URL
// ({origin}/provider); the bridge root strips a trailing /provider
// (or /chat/completions) segment.
// The bridge token is the materialised provider's apiKey; when it is
// absent the shim fails loudly before sending anything — no dummy token
// is ever substituted. The token is only sent over https (plain http is
// allowed solely for loopback endpoints, where no other host can read it).

export const MUSE_BRIDGE_CONTRACT_VERSION = "1.0.0";
export const MUSE_BRIDGE_TOOL_SURFACE = "kanbanos";
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const EVENT_PAGE_LIMIT = 200;
/** Overall wait bound when the caller does not pin maxWaitMs: a dispatch
 * is a whole Muse session, but polling must never be unbounded. */
export const MUSE_BRIDGE_DEFAULT_MAX_WAIT_MS = 30 * 60 * 1_000;
/** Consecutive non-empty event pages that fail to advance the cursor
 * before the poll fails loudly instead of rescanning the same page. */
const MAX_STAGNANT_EVENT_POLLS = 5;

export class MuseBridgeHitlPauseError extends Error {
  readonly isMuseBridgeHitlPause = true;
  readonly dispatchId: string;
  readonly hitlId?: string;
  constructor(dispatchId: string, hitlId?: string) {
    super(
      `Muse bridge dispatch ${dispatchId} is paused awaiting a HITL answer` +
        (hitlId !== undefined ? ` (${hitlId})` : "") +
        `; the muse-bridge shim never answers HITL questions itself — answer it through the bridge's HITL channel, then resume polling this same dispatch via createMuseBridgeFetch(..., { resumeDispatchId: "${dispatchId}" }); do not retry the original request, which would POST a new dispatch and start a second session for the same work`,
    );
    this.name = "MuseBridgeHitlPauseError";
    this.dispatchId = dispatchId;
    if (hitlId !== undefined) this.hitlId = hitlId;
  }
}

/** Typed unknown-outcome POST failure (F-78): callers extract the
 * idempotency key / HTTP status programmatically instead of parsing
 * the message. A retry must reuse `idempotencyKey` (same key), never
 * mint a fresh dispatch blindly. */
export class MuseBridgeUnknownOutcomeError extends Error {
  readonly isMuseBridgeUnknownOutcome = true;
  readonly isUnknownOutcome = true;
  readonly idempotencyKey: string;
  readonly httpStatus?: number;
  readonly dispatchId?: string;
  constructor(idempotencyKey: string, cause: unknown, opts?: { httpStatus?: number; dispatchId?: string }) {
    super(
      `Muse bridge dispatch outcome is unknown (idempotency-key ${idempotencyKey}): ${cause instanceof Error ? cause.message : String(cause)}; the bridge may have accepted the dispatch — do not retry blindly, which would start a duplicate Muse session for the same work`,
      { cause },
    );
    this.name = "MuseBridgeUnknownOutcomeError";
    this.idempotencyKey = idempotencyKey;
    if (opts?.httpStatus !== undefined) this.httpStatus = opts.httpStatus;
    if (opts?.dispatchId) this.dispatchId = opts.dispatchId;
  }
}

export function isMuseBridgeUnknownOutcome(error: unknown): error is MuseBridgeUnknownOutcomeError {
  return (
    error instanceof MuseBridgeUnknownOutcomeError ||
    (typeof error === "object" && error !== null &&
      (error as { isUnknownOutcome?: unknown }).isUnknownOutcome === true)
  );
}

interface RetainedHitlCandidate {
  readonly hitlId?: string;
  readonly seq?: number;
  readonly question?: string;
  readonly payloadFingerprint?: string;
}

function hitlCandidateMatchesOpen(candidate: RetainedHitlCandidate, entry: unknown): boolean {
  const r = (typeof entry === "object" && entry !== null && !Array.isArray(entry))
    ? (entry as Record<string, unknown>) : undefined;
  if (r === undefined) return false;
  const entryId = typeof r["hitl_id"] === "string" && r["hitl_id"] !== "" ? r["hitl_id"] : undefined;
  if (candidate.hitlId !== undefined) return entryId === candidate.hitlId;
  // Anonymous candidate (F-70): only an anonymous open entry can match,
  // and only by seq/question/payload — never merely because some named
  // hitl is open.
  if (entryId !== undefined) return false;
  if (candidate.seq !== undefined && r["seq"] !== undefined) {
    const s = typeof r["seq"] === "number" ? r["seq"] : Number(r["seq"]);
    if (Number.isFinite(s)) return s === candidate.seq;
  }
  if (candidate.question !== undefined && typeof r["question"] === "string") {
    return r["question"] === candidate.question;
  }
  if (candidate.payloadFingerprint !== undefined) {
    return JSON.stringify(r) === candidate.payloadFingerprint ||
      candidate.payloadFingerprint === "{}" || candidate.payloadFingerprint === "null";
  }
  return true;
}

const MAX_DISPATCH_POST_ATTEMPTS = 3;

export interface MuseBridgeFetchOptions {
  /** The bridge token (materialised provider apiKey). Missing -> loud error, no request sent. */
  readonly apiKey?: string;
  /** Provider config baseUrl (template default / fallback endpoint). */
  readonly baseUrl?: string;
  /** Persisted-endpoint resolver (muse-bridge:endpoint, then env). Wins over baseUrl. */
  readonly resolveEndpoint?: () => Promise<string | undefined>;
  /** Event poll cadence; tests inject a tiny value. */
  readonly pollIntervalMs?: number;
  /** Resume polling this existing dispatch (e.g. a HITL-paused one) instead of POSTing a new dispatch. */
  readonly resumeDispatchId?: string;
  /** Optional overall wait deadline in ms; expiry fails loudly instead of polling forever. */
  readonly maxWaitMs?: number;
}

const RECOGNIZED_DISPATCH_STATUSES = new Set([
  "QUEUED", "PENDING", "CREATED", "RUNNING", "IN_PROGRESS", "STARTED", "PROCESSING",
  "WAITING_HITL", "COMPLETED", "FAILED", "CANCELLED", "CANCELED",
]);
const MAX_TOKEN_FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const;

/** Escape lines that would otherwise read as a forged prompt block header. */
function escapeForgedBlockHeaders(text: string): string {
  return text
    .replace(
      /^([ \t]*)\[(system|user|assistant|tool(?: result(?:\s*\([^)]*\))?)?)\s*\]/gim,
      "$1\\[$2]",
    )
    .replace(/^([ \t]*)\[(assistant called tool )/gim, "$1\\[$2");
}

const CANCEL_TIMEOUT_MS = 2_000;
// Gateway statuses a proxy/network blip surfaces as; other non-ok poll
// responses are refusals and stay terminal (see waitForCompletion).
const TRANSIENT_HTTP_STATUSES = new Set([502, 503, 504]);

function markTransient<T extends Error>(error: T): T {
  Object.assign(error, { isTransientBridgeError: true });
  return error;
}

function isTransientBridgeError(error: unknown): boolean {
  if (
    typeof error === "object" &&
    error !== null &&
    (error as { isTransientBridgeError?: unknown }).isTransientBridgeError === true
  ) {
    return true;
  }
  return error instanceof Error && error.message.startsWith("Muse bridge is unreachable");
}

// F-53/F-54: no fetch error code proves a dispatch POST was never sent.
// ECONNREFUSED/ENOTFOUND/EAI_AGAIN can surface from a proxy or a
// mid-connection failure after the bridge accepted the dispatch, and a
// code nested anywhere in an AggregateError/cause graph (however deep)
// is not proof nothing was sent. Every POST failure therefore stays
// unknown-outcome with its cause attached (see dispatch below); there is
// deliberately no pre-send exemption to re-derive here.

function bridgeRefusalError(action: string, status: number, body: Record<string, unknown>): Error {
  const error = new Error(bridgeRefusalMessage(action, status, body));
  return TRANSIENT_HTTP_STATUSES.has(status) ? markTransient(error) : error;
}

interface BridgeEvent {
  readonly seq?: unknown;
  readonly class?: unknown;
  readonly payload?: unknown;
}

interface DispatchRecord {
  readonly status?: unknown;
  readonly summary?: unknown;
  readonly open_hitl?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  const ipv4 = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return ipv4 !== null && ipv4.slice(1).every((octet) => Number(octet) <= 255);
}

function bridgeRoot(rawEndpoint: string): string {
  let url: URL;
  try {
    url = new URL(rawEndpoint.trim());
  } catch {
    throw new Error(`Muse bridge endpoint is not a valid URL: ${rawEndpoint}`);
  }
  const isHttps = url.protocol === "https:";
  const isLoopbackHttp = url.protocol === "http:" && isLoopbackHostname(url.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new Error(
      `Muse bridge endpoint must use https (http is allowed only for loopback), got ${url.protocol}//${url.hostname} — refusing to send the bridge Bearer token in cleartext or to a non-https host`,
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("Muse bridge endpoint must not embed credentials in its URL; refusing to dispatch");
  }
  if (url.hostname.toLowerCase() === "muse-bridge.invalid") {
    throw new Error(
      "Muse bridge endpoint is not configured: 'muse-bridge.invalid' is the template placeholder, not a bridge endpoint; set the persisted muse-bridge:endpoint credential or KANBANOS_MUSE_BRIDGE_URL, refusing to dispatch",
    );
  }
  const path = url.pathname.replace(/\/+$/, "").replace(/\/(provider|chat\/completions)$/, "");
  return `${url.origin}${path}`;
}

function parseSeq(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

async function readBridgeJson(response: Response): Promise<Record<string, unknown>> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    // A non-ok gateway/proxy error page (502/503/504 HTML) is a refusal
    // with a status, not an unreadable success body: return {} so the
    // caller surfaces bridgeRefusalMessage/status (transient for gateway
    // statuses via bridgeRefusalError) instead of a generic malformed error.
    if (!response.ok) return {};
    const error = new Error(
      `Muse bridge returned an unreadable response (HTTP ${response.status})`,
    );
    throw TRANSIENT_HTTP_STATUSES.has(response.status) ? markTransient(error) : error;
  }
  const record = asRecord(payload);
  if (record === undefined) {
    if (!response.ok) return {};
    throw new Error(`Muse bridge returned a malformed response (HTTP ${response.status})`);
  }
  return record;
}

function bridgeRefusalMessage(action: string, status: number, body: Record<string, unknown>): string {
  const code = typeof body["error_code"] === "string" ? body["error_code"] : undefined;
  const detail =
    typeof body["detail"] === "string"
      ? body["detail"]
      : typeof body["message"] === "string"
        ? body["message"]
        : undefined;
  return (
    `Muse bridge ${action} failed with HTTP ${status}` +
    (code !== undefined ? ` (${code})` : "") +
    (detail !== undefined ? `: ${detail}` : "")
  );
}

/** Roster tiers from GET /provider, minus wonder (escalation-only, reason-gated). */
export async function listMuseBridgeModels(
  fetchFn: typeof fetch,
  options: { readonly endpoint: string; readonly apiKey: string; readonly signal?: AbortSignal },
): Promise<readonly string[]> {
  const root = bridgeRoot(options.endpoint);
  let response: Response;
  try {
    response = await fetchFn(`${root}/provider`, {
      method: "GET",
      headers: { accept: "application/json", authorization: `Bearer ${options.apiKey}` },
      redirect: "error",
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (options.signal?.aborted === true) throw error;
    throw new Error(
      `Muse bridge is unreachable at ${root} (GET /provider): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const body = await readBridgeJson(response);
  if (!response.ok) throw bridgeRefusalError("roster lookup", response.status, body);
  const roster = body["roster"];
  if (!Array.isArray(roster) || roster.length === 0) {
    throw new Error(
      "Muse bridge /provider response is malformed: roster is missing or empty; refusing to guess model ids",
    );
  }
  const tiers: string[] = [];
  for (const [index, entry] of roster.entries()) {
    const tier = asRecord(entry)?.["tier"];
    if (typeof tier !== "string" || tier.trim() === "") {
      throw new Error(
        `Muse bridge /provider response is malformed: roster entry ${index} has no non-empty string tier; refusing to guess model ids`,
      );
    }
    // wonder is escalation-only and the bridge refuses unreasoned wonder
    // dispatches; it is never a selectable model (see the muse template).
    // Compare trimmed+lowercased so 'Wonder'/' wonder ' cannot bypass.
    const normalizedTier = tier.trim();
    if (normalizedTier.toLowerCase() === "wonder") continue;
    tiers.push(normalizedTier);
  }
  return tiers;
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    const record = asRecord(part);
    if (record === undefined) continue;
    if (typeof record["text"] === "string") parts.push(record["text"]);
    else if (record["type"] === "image_url" || record["type"] === "image") {
      // Text-only bridge: fail loudly instead of silently dropping media
      // (callers projecting tool-result images here must not lose them quietly).
      throw new Error(
        "Muse bridge dispatch prompt is text-only and cannot carry image content; refusing to silently drop image parts — use a media-capable provider/model for image inputs",
      );
    } else if (typeof record["type"] === "string") {
      parts.push(`[non-text content part omitted: ${record["type"]}]`);
    }
  }
  return parts.join("");
}

/** Body of one rendered message, without its `[label]` header: the single
 * source both renderMuseBridgePrompt and conversationHasContent judge, so
 * the empty-conversation guard can never disagree with what is rendered
 * for structured (array) content parts or malformed tool calls. */
function renderMessageBody(message: Record<string, unknown>): string {
  let text = escapeForgedBlockHeaders(contentToText(message["content"]));
  const toolCalls = message["tool_calls"];
  if (Array.isArray(toolCalls)) {
    for (const call of toolCalls) {
      const callRecord = asRecord(call);
      const fn = asRecord(callRecord?.["function"]);
      const rawName = typeof fn?.["name"] === "string" ? fn["name"] : undefined;
      const callId = typeof callRecord?.["id"] === "string" ? callRecord["id"] : undefined;
      const rawArgs = fn?.["arguments"];
      const args =
        typeof rawArgs === "string"
          ? rawArgs
          : rawArgs === undefined
            ? ""
            : (JSON.stringify(rawArgs) ?? "");
      // A nameless call carrying an id or arguments still carries
      // information: preserve it under a placeholder name instead of
      // silently dropping the arguments (an empty nameless call with
      // neither is genuinely content-free and stays dropped).
      // F-57/F-64: an explicit ""/blank (incl. whitespace-only) id is no
      // id at all, trimmed like rawName — it must not preserve an
      // otherwise content-free nameless call as fabricated
      // "unknown tool" content.
      const hasCallId = callId !== undefined && callId.trim() !== "";
      const trimmedId = hasCallId ? (callId as string).trim() : undefined;
      // F-79: trim name and id consistently (no padded JSON strings).
      const name = rawName !== undefined && rawName.trim() !== "" ? rawName.trim() : "unknown tool";
      if (
        (rawName === undefined || rawName.trim() === "") &&
        !hasCallId &&
        args === ""
      ) {
        // F-80: dropped only when it would be the sole content; alongside
        // real text preserve a placeholder so history is not silently altered.
        if (text.trim() !== "") {
          text += `${text.length > 0 ? "\n" : ""}[assistant called tool ${JSON.stringify(name)} with arguments ${JSON.stringify(args)}]`;
        }
        continue;
      }
      text += `${text.length > 0 ? "\n" : ""}[assistant called tool ${JSON.stringify(name)}${trimmedId !== undefined ? ` (id=${JSON.stringify(trimmedId)})` : ""} with arguments ${JSON.stringify(args)}]`;
    }
  }
  return text;
}

/** Render the full chat conversation into the dispatch prompt (design default, W4 prep §4.1). */
export function renderMuseBridgePrompt(messages: readonly unknown[]): string {
  const blocks: string[] = [];
  for (const raw of messages) {
    const message = asRecord(raw);
    if (message === undefined) continue;
    const role = typeof message["role"] === "string" ? message["role"] : "user";
    let label: string;
    if (role === "system") label = "system";
    else if (role === "assistant") label = "assistant";
    else if (role === "tool" || role === "function") {
      // Preserve which call this result answers: JSON-quoted values cannot
      // break out of the label with embedded newlines or brackets.
      const identity: string[] = [];
      const toolCallId =
        typeof message["tool_call_id"] === "string"
          ? message["tool_call_id"]
          : typeof message["toolCallId"] === "string"
            ? message["toolCallId"]
            : undefined;
      if (toolCallId !== undefined && toolCallId !== "") {
        identity.push(`tool_call_id=${JSON.stringify(toolCallId)}`);
      }
      if (typeof message["name"] === "string" && message["name"] !== "") {
        identity.push(`name=${JSON.stringify(message["name"])}`);
      }
      label = identity.length > 0 ? `tool result (${identity.join(", ")})` : "tool result";
    } else label = "user";
    // Escape untrusted content before appending genuine tool-call lines,
    // so a forged "[assistant called tool ...]" line stays escaped and
    // distinguishable from the genuine history appended below.
    const text = renderMessageBody(message);
    blocks.push(`[${label}]\n${text}`);
  }
  return blocks.join("\n\n");
}

/**
 * True when any message carries real content. Judged on the messages
 * themselves, not the rendered prompt: renderMuseBridgePrompt prefixes
 * every block with a `[label]` header, so empty/whitespace-only content
 * renders a non-empty prompt (e.g. `[user]`) that must still be refused.
 * A message with tool calls but empty content renders a genuine
 * `[assistant called tool ...]` line and counts as content.
 */
function conversationHasContent(messages: readonly unknown[]): boolean {
  // Judged on the rendered body (label header excluded): identical to
  // what renderMuseBridgePrompt emits for content parts and tool calls.
  return messages.some((raw) => {
    const message = asRecord(raw);
    return message !== undefined && renderMessageBody(message).trim() !== "";
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Muse bridge dispatch wait aborted by the caller"));
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(new Error("Muse bridge dispatch wait aborted by the caller"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function openHitlId(record: DispatchRecord): string | undefined {
  const open = record.open_hitl;
  if (!Array.isArray(open) || open.length === 0) return undefined;
  const hitlId = asRecord(open[0])?.["hitl_id"];
  return typeof hitlId === "string" && hitlId !== "" ? hitlId : undefined;
}

const ZERO_USAGE = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } as const;

function sseChunk(
  model: string,
  delta: Record<string, unknown>,
  finishReason: string | null,
  usage?: typeof ZERO_USAGE,
): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-muse-bridge",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage === undefined ? {} : { usage: { ...usage } }),
  })}\n\n`;
}

let dispatchIdempotencyCounter = 0;

async function dispatchIdempotencyKey(model: string, prompt: string): Promise<string> {
  // Per-logical-call nonce (monotonic counter plus random UUID when
  // available): two independent calls with identical model+prompt must
  // NOT share a key, or a bridge deduplicating on the key could return
  // the first dispatch instead of executing the second. The key is
  // computed once and surfaced in the unknown-outcome error; nothing
  // recomputes it for lookup.
  dispatchIdempotencyCounter += 1;
  const counter = dispatchIdempotencyCounter;
  // F-55: nonce generation gets its own try/catch BEFORE material is
  // built. A throwing randomUUID/getRandomValues (non-secure context)
  // falls back to entropy that does not restart predictably across
  // processes: wall clock + monotonic clock + Math.random (seeded per
  // process) + pid, on top of the in-process counter. The previous code
  // built material with the counter-only nonce and embedded that same
  // counter in the fallback key, so a restarted process at counter 1
  // with the same model+prompt collided exactly.
  const fallbackNonce = (): string => {
    const pid = (globalThis as { process?: { pid?: unknown } }).process?.pid;
    const monotonic =
      typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : 0;
    return `${counter}-${Date.now()}-${monotonic}-${Math.random().toString(36).slice(2)}-${String(pid ?? "")}`;
  };
  let nonce: string;
  try {
    const cryptoGlobal = globalThis.crypto;
    if (typeof cryptoGlobal?.randomUUID === "function") {
      nonce = cryptoGlobal.randomUUID();
    } else if (typeof cryptoGlobal?.getRandomValues === "function") {
      const bytes = new Uint8Array(16);
      cryptoGlobal.getRandomValues(bytes);
      nonce = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    } else {
      nonce = fallbackNonce();
    }
  } catch {
    nonce = fallbackNonce();
  }
  const material = `${model}\n${counter}:${nonce}\n${prompt}`;
  try {
    // Inside the try so a runtime with no crypto global (or no subtle)
    // falls through to the fallback instead of throwing on access.
    const subtle = globalThis.crypto?.subtle;
    if (subtle === undefined) throw new Error("crypto.subtle is unavailable");
    const digest = await subtle.digest("SHA-256", new TextEncoder().encode(material));
    return `muse-bridge-${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  } catch {
    // No 32-bit truncation: the counter segment is embedded unhashed, so
    // keys are distinct per call in-process even if the nonce repeats or
    // the wide hash collides; the nonce carries cross-process entropy.
    let hash = 0xcbf29ce484222325n;
    for (const char of material) {
      hash ^= BigInt(char.codePointAt(0) ?? 0);
      hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    return `muse-bridge-${counter}-${nonce}-${hash.toString(16).padStart(16, "0")}`;
  }
}

export function createMuseBridgeFetch(
  underlying: typeof fetch,
  options: MuseBridgeFetchOptions,
): typeof fetch {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  return async (input, init) => {
    const apiKey = options.apiKey?.trim() ?? "";
    if (apiKey === "") {
      // No dummy token: materialisation writes the real bridge token into
      // the provider's apiKey; absent means the bridge was never connected.
      throw new Error(
        "Muse bridge token is missing: connect the Muse AI bridge first (museBridge/connect persists the token the Muse provider materialises from); refusing to send an unauthenticated dispatch",
      );
    }
    const callerSignal =
      init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? undefined;
    // Effective signal for every bridge wait: forwards a caller abort and
    // is also aborted by a downstream stream cancel (below), so cancelling
    // the ReadableStream stops polling and cancels the remote dispatch.
    const streamCancelController = new AbortController();
    if (callerSignal !== undefined) {
      if (callerSignal.aborted) {
        streamCancelController.abort();
      } else {
        callerSignal.addEventListener("abort", () => streamCancelController.abort(), {
          once: true,
        });
      }
    }
    const signal: AbortSignal = streamCancelController.signal;
    const resumeDispatchId = options.resumeDispatchId?.trim() ?? "";
    const isResuming = resumeDispatchId !== "";

    let requestText: string;
    try {
      requestText =
        init?.body !== undefined && init?.body !== null
          ? typeof init.body === "string"
            ? init.body
            : await new Response(init.body as BodyInit).text()
          : input instanceof Request
            ? await input.clone().text()
            : "";
    } catch {
      throw new Error("Muse bridge request body could not be read");
    }
    let requestBody: Record<string, unknown>;
    try {
      requestBody = asRecord(JSON.parse(requestText) as unknown) ?? {};
    } catch {
      if (!isResuming) {
        throw new Error("Muse bridge request body is not valid JSON; refusing to fabricate a prompt");
      }
      requestBody = {};
    }
    const rawModel = typeof requestBody["model"] === "string" ? requestBody["model"].trim() : "";
    // On resume nothing from the request body is sent (only the dispatch
    // id is polled), so prompt/model/max-token validation is skipped and
    // the response model falls back to the default tier.
    const model = isResuming
      ? rawModel !== "" && rawModel.toLowerCase() !== "wonder"
        ? rawModel
        : "ember"
      : rawModel;
    if (!isResuming) {
      if (model === "") {
        throw new Error("Muse bridge request carries no model id; refusing to dispatch");
      }
      if (model.toLowerCase() === "wonder") {
        throw new Error(
          "Muse bridge tier 'wonder' is escalation-only and requires a dispatch reason; it is not a selectable model and the muse-bridge shim will not dispatch it",
        );
      }
      for (const field of MAX_TOKEN_FIELDS) {
        if (requestBody[field] !== undefined) {
          throw new Error(
            `Muse bridge does not support a max output token limit (${field} is unsupported by the dispatch protocol); refusing to silently drop it — remove the configured limit or use a provider that enforces it`,
          );
        }
      }
    }
    const messages = Array.isArray(requestBody["messages"]) ? requestBody["messages"] : [];
    const prompt = renderMuseBridgePrompt(messages);
    // Not prompt.trim(): the rendered prompt always carries `[label]`
    // block headers, so empty-content messages render non-empty.
    if (!isResuming && !conversationHasContent(messages)) {
      throw new Error("Muse bridge request carries an empty conversation; refusing to dispatch");
    }
    const streaming = requestBody["stream"] === true;

    const resolvedEndpoint =
      (await options.resolveEndpoint?.())?.trim() || options.baseUrl?.trim() || "";
    if (resolvedEndpoint === "") {
      throw new Error(
        "Muse bridge endpoint is not configured: set the persisted muse-bridge:endpoint credential or KANBANOS_MUSE_BRIDGE_URL; the SDK request URL and provider baseURL origin are never treated as the bridge root, refusing to dispatch",
      );
    }
    const root = bridgeRoot(resolvedEndpoint);
    const headers = {
      accept: "application/json",
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    };
    const bridgeFetch = async (
      path: string,
      init2: RequestInit,
    ): Promise<{ response: Response; body: Record<string, unknown> }> => {
      let response: Response;
      try {
        response = await underlying(`${root}${path}`, { ...init2, redirect: "error" });
      } catch (error) {
        if (signal?.aborted === true) throw error;
        const unreachable = new Error(
          `Muse bridge is unreachable at ${root} (${path}): ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
        throw markTransient(unreachable);
      }
      return { response, body: await readBridgeJson(response) };
    };

    let dispatchId = resumeDispatchId;
    if (dispatchId === "") {
      // Model listing: the roster is the bridge's own truth for tier ids.
      const models = await listMuseBridgeModels(underlying, {
        endpoint: root,
        apiKey,
        ...(signal === undefined ? {} : { signal }),
      });
      if (!models.includes(model)) {
        throw new Error(
          `Muse bridge roster has no selectable tier '${model}' (available: ${models.join(", ") || "none"}); refusing to dispatch an unknown tier`,
        );
      }
      // Single POST only: /dispatch is non-idempotent unless the bridge
      // deduplicates on the key, which this shim cannot prove. A lost or
      // transient-gateway response therefore fails loudly as an unknown
      // outcome instead of re-posting (a second dispatch could start a
      // duplicate Muse session whose result would wrongly be returned).
      // The key mixes a per-call nonce/counter
      // (dispatchIdempotencyKey), so it is NOT recomputable from
      // model+prompt after the fact: the only recovery path is the
      // key surfaced in the unknown-outcome error below.
      const idempotencyKey = await dispatchIdempotencyKey(model, prompt);
      const unknownOutcome = (cause: unknown, opts?: { httpStatus?: number; dispatchId?: string }): MuseBridgeUnknownOutcomeError =>
        new MuseBridgeUnknownOutcomeError(idempotencyKey, cause, opts);
      // F-66/F-77: send and body-read are separate phases so the HTTP
      // status survives a body-read failure (attached to the typed
      // unknown-outcome cause). Transient failures (unreachable /
      // gateway status / unreadable ok body) retry bounded times
      // REUSING the same idempotency key — a bridge deduplicating on
      // the key returns the original dispatch instead of a duplicate;
      // exhausting attempts surfaces MuseBridgeUnknownOutcomeError.
      let created: { response: Response; body: Record<string, unknown> } | undefined;
      for (let attempt = 1; attempt <= MAX_DISPATCH_POST_ATTEMPTS; attempt += 1) {
        let response: Response;
        try {
          response = await underlying(`${root}/dispatch`, {
            method: "POST",
            headers: { ...headers, "idempotency-key": idempotencyKey },
            body: JSON.stringify({
              contract_version: MUSE_BRIDGE_CONTRACT_VERSION,
              tool: "session.dispatch",
              arguments: { prompt, tier: model, tool_surface: MUSE_BRIDGE_TOOL_SURFACE },
            }),
            redirect: "error",
            ...(signal === undefined ? {} : { signal }),
          });
        } catch (error) {
          if (signal?.aborted === true || isAbortError(error)) throw error;
          const unreachable = markTransient(new Error(
            `Muse bridge is unreachable at ${root} (/dispatch): ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          ));
          if (attempt < MAX_DISPATCH_POST_ATTEMPTS) {
            await sleep(pollIntervalMs * attempt, signal).catch(() => undefined);
            if (signal?.aborted === true) throw unreachable;
            continue;
          }
          throw unknownOutcome(unreachable);
        }
        let body: Record<string, unknown>;
        try {
          body = await readBridgeJson(response);
        } catch (error) {
          if (signal?.aborted === true || isAbortError(error)) throw error;
          if (attempt < MAX_DISPATCH_POST_ATTEMPTS) {
            await sleep(pollIntervalMs * attempt, signal).catch(() => undefined);
            if (signal?.aborted === true) throw error;
            continue;
          }
          throw unknownOutcome(error, { httpStatus: response.status });
        }
        created = { response, body };
        // F-67: extract dispatch_id from ANY status before abort checks.
        dispatchId = typeof body["dispatch_id"] === "string" ? body["dispatch_id"] : "";
        if (signal?.aborted === true) {
          if (dispatchId !== "") break; // fall through: waitForCompletion cancels it
          if (!response.ok) {
            // F-68: preserve the refusal reason instead of discarding it for the abort.
            const refusal = bridgeRefusalError("dispatch", response.status, body);
            throw TRANSIENT_HTTP_STATUSES.has(response.status)
              ? unknownOutcome(refusal, { httpStatus: response.status })
              : refusal;
          }
          const abortReason = (callerSignal?.aborted === true ? callerSignal.reason : undefined) ?? signal.reason;
          throw abortReason instanceof Error
            ? abortReason
            : new Error("Muse bridge dispatch aborted by the caller", { cause: abortReason });
        }
        if (!response.ok && TRANSIENT_HTTP_STATUSES.has(response.status)) {
          if (attempt < MAX_DISPATCH_POST_ATTEMPTS) {
            await sleep(pollIntervalMs * attempt, signal).catch(() => undefined);
            if (signal?.aborted === true && dispatchId !== "") break;
            continue;
          }
          throw unknownOutcome(bridgeRefusalError("dispatch", response.status, body), {
            httpStatus: response.status,
            ...(dispatchId !== "" ? { dispatchId } : {}),
          });
        }
        break;
      }
      if (created === undefined) throw unknownOutcome(new Error("Muse bridge dispatch outcome is unknown"));
      if (!created.response.ok) {
        throw bridgeRefusalError("dispatch", created.response.status, created.body);
      }
      if (dispatchId === "") {
        throw new Error("Muse bridge dispatch response carries no dispatch_id");
      }
    }

    // Best effort and bounded: resolves true only when the bridge confirms
    // the cancel (ok response) within CANCEL_TIMEOUT_MS, so a hung or
    // refused cancel neither blocks the caller's abort nor is reported as
    // a successful cancel. The race bounds the wait even if the transport
    // ignores the abort signal.
    const cancelDispatch = async (): Promise<boolean> => {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`Muse bridge cancel timed out after ${CANCEL_TIMEOUT_MS}ms`));
        }, CANCEL_TIMEOUT_MS);
      });
      try {
        const response = await Promise.race([
          underlying(`${root}/dispatch/${encodeURIComponent(dispatchId)}/cancel`, {
            method: "POST",
            headers,
            body: JSON.stringify({ reason: "cancelled by the KanbanOS caller" }),
            redirect: "error",
            signal: controller.signal,
          }),
          timeout,
        ]);
        return response.ok;
      } catch {
        return false;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    const waitForCompletion = async (): Promise<string> => {
      let after = 0;
      // On resume the event log replays from seq 0: pages are drained
      // without hitl scanning until the replay is caught up (see
      // primedAfterPage below), so an already-answered historical
      // hitl.question cannot re-pause this resume.
      let eventsPrimed = !isResuming;
      // One-page delay: the page that first reaches last_seq only arms
      // primingPending; eventsPrimed flips after the following page has
      // also been passed unscanned, so a hitl.question on the reaching
      // page (or a repeat of it) cannot be re-surfaced as live.
      let primingPending = false;
      // Seqs at/below this were replay history when priming armed; a
      // primed scan ignores hitl.questions at/below it even if the
      // bridge repeats the reaching page.
      let replayThroughSeq: number | undefined;
      // A hitl.question captured from an events page whose record read
      // then fails transiently: retained across the retry (and the
      // cursor is not committed), so the pause is not lost when the
      // rescanned page/record still reports RUNNING.
      let retainedHitl: { readonly hitlId?: string } | undefined;
      // Every hitl.question captured from the retained page, in order:
      // if revalidation against open_hitl clears the first (already
      // answered), the next still-open candidate from the same page
      // must surface instead of being skipped with the committed cursor.
      let retainedHitlCandidates: { readonly hitlId?: string }[] = [];
      // Set when a transient failure followed a fetched events page, so
      // the next poll rescans that page: a retained/captured pause from
      // the rescan must be revalidated against open_hitl (below).
      let rescanAfterTransient = false;
      // Cursor 0 has been probed by an earlier page (possibly an empty
      // one): a later empty page may then arm priming (see below).
      let probedCursorZero = false;
      let lastUnsequencedPageSignature: string | undefined;
      // Fingerprints (payload JSON) of hitl.question events seen while
      // draining replay history. The seq filter alone cannot suppress a
      // verbatim repeat of an unsequenced reaching page (no last_seq and
      // no usable seqs, so replayThroughSeq cannot be derived); the
      // fingerprint can. Cleared when priming arms via a transient
      // record failure, so the rescanned page is captured as retained.
      const replayHitlFingerprints = new Set<string>();
      const cancelledError = (cancelConfirmed: boolean) =>
        new Error(
          `Muse bridge dispatch ${dispatchId} cancelled by the caller (${cancelConfirmed ? "bridge cancel route called" : "bridge cancel route did not confirm cancellation; remote dispatch may still be running"})`,
        );
      const maxWaitMs = options.maxWaitMs ?? MUSE_BRIDGE_DEFAULT_MAX_WAIT_MS;
      const deadlineAt = Date.now() + maxWaitMs;
      let transientFailures = 0;
      let stagnantEventPolls = 0;
      for (;;) {
        if (signal?.aborted === true) {
          if (retainedHitl !== undefined) {
            throw new MuseBridgeHitlPauseError(dispatchId, retainedHitl.hitlId);
          }
          throw cancelledError(await cancelDispatch());
        }
        if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
          // A retained HITL captured before repeated transient record-read
          // failures must surface as the pause (with ids), not be lost to
          // the timeout error — and the paused dispatch must not be
          // cancelled, it awaits its answer.
          if (retainedHitl !== undefined) {
            throw new MuseBridgeHitlPauseError(dispatchId, retainedHitl.hitlId);
          }
          // Same best-effort cancel as the abort paths: leaving the remote
          // session running would orphan it and a caller retry would start
          // a second session for the same work.
          await cancelDispatch();
          throw new Error(
            `Muse bridge dispatch ${dispatchId} did not reach a terminal status within ${maxWaitMs}ms; refusing to poll indefinitely`,
          );
        }
        let pagePrimedAfterPage = false;
        // True when hitl.question capture below retained a pause from
        // this page before its cursor commits: a transient record-read
        // failure leaves the cursor uncommitted, so the rescanned page
        // must be revalidated against open_hitl (F-63) even on a full,
        // non-reaching primingPending page (pagePrimedAfterPage false).
        let pageCapturedHitl = false;
        const isRescanAfterTransient = rescanAfterTransient;
        rescanAfterTransient = false;
        try {
          const eventsPage = await bridgeFetch(
            `/dispatch/${encodeURIComponent(dispatchId)}/events?after=${after}&limit=${EVENT_PAGE_LIMIT}`,
            { method: "GET", headers, ...(signal === undefined ? {} : { signal }) },
          );
          if (!eventsPage.response.ok) {
            throw bridgeRefusalError("event read", eventsPage.response.status, eventsPage.body);
          }
          const events = Array.isArray(eventsPage.body["events"])
            ? (eventsPage.body["events"] as BridgeEvent[])
            : [];
          let advancedTo = after;
          let hasUsableSeq = false;
          for (const event of events) {
            const seq = parseSeq(event.seq);
            if (seq !== undefined) {
              hasUsableSeq = true;
              if (seq > advancedTo) advancedTo = seq;
            }
          }
          // last_seq is deliberately NOT trusted here: a stale/zero
          // last_seq on an empty page (or one whose events sit at/below
          // the requested cursor) must neither mark the page usable nor
          // hold the cursor at 0 while the same events are rescanned.
          // The cursor derives from the events themselves, below.
          // Advance by count only for pages with no usable seq/last_seq;
          // a sequenced page at/below the cursor must not jump past unseen
          // seqs (e.g. a later hitl.question). Unsequenced pages must still
          // move the cursor, or the same page is refetched every poll.
          const cursorBefore = after;
          // Candidate cursor only: committed (with the priming flip)
          // after the record read below succeeds. If that read fails
          // transiently the catch retries with `after` unchanged, so
          // this page is rescanned instead of its hitl.question being
          // permanently skipped.
          const nextAfter =
            advancedTo > after
              ? advancedTo
              : !hasUsableSeq && events.length > 0
                ? after + events.length
                : after;
          // Capture, do not throw yet: the dispatch record fetched below
          // is authoritative — a COMPLETED record must win over a
          // replayed historical hitl.question event.
          // Priming decision first (was below capture): F-60 fingerprints
          // are taken only from the reaching page, so a long multi-page
          // drain retains at most one page of payloads instead of every
          // historical hitl payload for the whole drain (and a flip that
          // never occurs cannot accumulate/skip a live repeat forever).
          const lastSeq = parseSeq(eventsPage.body["last_seq"]);
          const probedBeforeThisPage = probedCursorZero;
          if (cursorBefore === 0) probedCursorZero = true;
          let primedAfterPage = eventsPrimed
            ? true
            : events.length > 0
              ? lastSeq !== undefined
                ? nextAfter >= lastSeq
                : events.length < EVENT_PAGE_LIMIT
              : cursorBefore > 0 || probedBeforeThisPage;
          // F-71: a repeated unsequenced full page (bridge ignoring the
          // cursor / always returning full pages without last_seq) arms
          // priming instead of never reaching it.
          let pageSignature: string | undefined;
          if (!eventsPrimed && lastSeq === undefined && events.length > 0 && !hasUsableSeq) {
            pageSignature = events.map((e) => `${String(e.class)}:${JSON.stringify(e.payload ?? null)}`).join("\n");
            if (pageSignature === lastUnsequencedPageSignature) primedAfterPage = true;
            lastUnsequencedPageSignature = pageSignature;
          }
          pagePrimedAfterPage = primedAfterPage;
          // F-72: fingerprint every drained page (bounded), not only the
          // reaching page, so a historical hitl repeated across polls
          // during primingPending is still suppressed.
          if (!eventsPrimed && !primingPending) {
            for (const event of events) {
              if (
                event.class === "hitl.question" &&
                replayHitlFingerprints.size < 2000
              ) {
                replayHitlFingerprints.add(JSON.stringify(event.payload ?? null));
              }
            }
          }
          const suppressedHitlCandidates: RetainedHitlCandidate[] = [];
          if (eventsPrimed || primingPending) {
            // F-59: candidates are only meaningful for the page being
            // captured now (a retained pause from an earlier page either
            // throws on its record read or is revalidated below); reset
            // per page and dedupe so the list cannot grow unboundedly
            // over a long poll.
            if (retainedHitl === undefined) retainedHitlCandidates = [];
            for (const event of events) {
              const seq = parseSeq(event.seq);
              if (seq !== undefined && replayThroughSeq !== undefined && seq <= replayThroughSeq) continue;
              if (event.class === "hitl.question") {
                const payloadRecord = asRecord(event.payload);
                const rawId = payloadRecord?.["hitl_id"];
                const candidate: RetainedHitlCandidate = {
                  ...(typeof rawId === "string" && rawId !== "" ? { hitlId: rawId } : {}),
                  ...(seq !== undefined ? { seq } : {}),
                  ...(typeof payloadRecord?.["question"] === "string" ? { question: payloadRecord["question"] as string } : {}),
                  payloadFingerprint: JSON.stringify(event.payload ?? null),
                };
                // F-74: fingerprint suppression applies only to unsequenced
                // repeats; record suppressed candidates so a genuinely open
                // one (per open_hitl, checked after the record read) still pauses.
                if (
                  !(seq !== undefined && replayThroughSeq !== undefined && seq > replayThroughSeq) &&
                  replayHitlFingerprints.size > 0 &&
                  replayHitlFingerprints.has(candidate.payloadFingerprint as string)
                ) {
                  suppressedHitlCandidates.push(candidate);
                  continue;
                }
                // F-69: dedupe named by id / sequenced anonymous by seq;
                // distinct anonymous occurrences are all retained.
                const duplicate = retainedHitlCandidates.some((c) =>
                  candidate.hitlId !== undefined
                    ? c.hitlId === candidate.hitlId
                    : candidate.seq !== undefined && c.hitlId === undefined && c.seq === candidate.seq);
                if (!duplicate) retainedHitlCandidates.push(candidate);
                retainedHitl ??= candidate;
                pageCapturedHitl = true;
              }
            }
          }
          // Resume priming ends only once the replayed history is
          // drained: a full page means more history follows, and an
          // empty first page at cursor 0 does not by itself prove the
          // log is drained (the historical page may arrive next poll).
          // But once cursor 0 has been probed, a subsequent empty (or
          // partial) page arms priming, so scanning enables on the page
          // after that and a genuinely new hitl.question is not missed
          // forever when the record stays RUNNING (no WAITING_HITL).
          const recordPage = await bridgeFetch(`/dispatch/${encodeURIComponent(dispatchId)}`, {
            method: "GET",
            headers,
            ...(signal === undefined ? {} : { signal }),
          });
          if (!recordPage.response.ok) {
            throw bridgeRefusalError("dispatch read", recordPage.response.status, recordPage.body);
          }
          const record: DispatchRecord = recordPage.body;
          const status = typeof record.status === "string" ? record.status : "";
          if (!RECOGNIZED_DISPATCH_STATUSES.has(status)) {
            throw new Error(
              `Muse bridge dispatch ${dispatchId} returned a malformed record: missing or unrecognized status ${JSON.stringify(record.status) ?? "missing"}; refusing to poll a malformed bridge response indefinitely`,
            );
          }
          // Record read succeeded: commit cursor. Priming flips only
          // on the page after the reaching page (primingPending was
          // armed by that page and this page was passed unscanned for
          // replay seqs); the reaching page itself only arms it.
          after = nextAfter;
          if (!eventsPrimed) {
            if (primingPending) {
              eventsPrimed = true;
              primingPending = false;
              // Fingerprints only bound the one-page priming delay:
              // cleared here so a genuinely new live hitl.question with
              // an identical payload after priming is not skipped forever.
              replayHitlFingerprints.clear();
            } else if (primedAfterPage) {
              primingPending = true;
              // No last_seq on an unsequenced page: nextAfter is a
              // count-derived cursor, not a seq bound, and may sit
              // below a repeated hitl's real seq. Leave the bound
              // unset and rely on replayHitlFingerprints for repeats.
              // F-58: only the bridge's own last_seq is a seq bound.
              // A derived nextAfter (count fallback, or max-seq/cursor
              // when last_seq is absent or the page was capped) can
              // equal the seq of a genuinely live hitl.question and
              // would suppress it forever; without last_seq the
              // (reaching-page-only, F-60) fingerprints bound repeats.
              replayThroughSeq = lastSeq;
            }
          }
          if (status === "WAITING_HITL") {
            throw new MuseBridgeHitlPauseError(dispatchId, openHitlId(record));
          }
          if (status === "COMPLETED") {
            return typeof record.summary === "string" ? record.summary : "";
          }
          if (status === "FAILED" || status === "CANCELLED" || status === "CANCELED") {
            const summary = typeof record.summary === "string" ? record.summary : "";
            throw new Error(
              `Muse bridge dispatch ${dispatchId} ${status}${summary !== "" ? `: ${summary}` : ""}`,
            );
          }
          // Non-terminal record only: a hitl.question event pauses here;
          // terminal/WAITING records above already decided the outcome.
          // On a rescan after a transient failure the bridge may have
          // answered/cancelled the question meanwhile: revalidate a
          // carried-over retained pause against open_hitl before using it.
          // F-82: malformed open_hitl is a terminal malformed record, not a pause.
          if (record.open_hitl !== undefined && !Array.isArray(record.open_hitl)) {
            throw new Error(
              `Muse bridge dispatch ${dispatchId} returned a malformed record: open_hitl is not an array; refusing to surface a HITL pause from a malformed record`,
            );
          }
          // F-74: a fingerprint-suppressed candidate that is actually in open_hitl pauses.
          if (Array.isArray(record.open_hitl)) {
            const suppressedOpen = suppressedHitlCandidates.find((c) =>
              (record.open_hitl as unknown[]).some((e) => hitlCandidateMatchesOpen(c, e)));
            if (suppressedOpen !== undefined) {
              throw new MuseBridgeHitlPauseError(dispatchId, suppressedOpen.hitlId);
            }
          }
          if (
            isRescanAfterTransient &&
            retainedHitl !== undefined &&
            (record.open_hitl === undefined || Array.isArray(record.open_hitl))
          ) {
            const open = Array.isArray(record.open_hitl) ? record.open_hitl : [];
            // F-70: anonymous candidates match only anonymous open entries by seq/question/payload.
            const isStillOpen = (candidate: RetainedHitlCandidate): boolean =>
              open.some((e) => hitlCandidateMatchesOpen(candidate, e));
            // Walk every candidate captured from this page: the cursor
            // commits past the whole page below, so a later still-open
            // hitl.question must take the cleared pause's place now or
            // it is never rescanned.
            const candidates =
              retainedHitlCandidates.length > 0 ? retainedHitlCandidates : [retainedHitl];
            const stillOpen = candidates.find(isStillOpen);
            retainedHitl = stillOpen;
            retainedHitlCandidates = stillOpen === undefined ? [] : [stillOpen];
          }
          if (retainedHitl !== undefined) {
            throw new MuseBridgeHitlPauseError(dispatchId, retainedHitl.hitlId);
          }
          transientFailures = 0;
          if (events.length > 0 && after === cursorBefore) {
            stagnantEventPolls += 1;
            if (stagnantEventPolls > MAX_STAGNANT_EVENT_POLLS) {
              throw new Error(
                `Muse bridge dispatch ${dispatchId} event cursor did not advance past ${after} after ${stagnantEventPolls} non-empty event pages; refusing to poll the same page indefinitely`,
              );
            }
          } else if (after !== cursorBefore) {
            stagnantEventPolls = 0;
          }
          await sleep(pollIntervalMs, signal);
        } catch (error) {
          if (error instanceof MuseBridgeHitlPauseError) throw error;
          // Abort during an events/record bridgeFetch (or the poll sleep)
          // must still cancel the remote dispatch — the fetch rejecting
          // with AbortError does not stop the bridge-side session.
          if (signal?.aborted === true || isAbortError(error)) {
            if (retainedHitl !== undefined) {
              throw new MuseBridgeHitlPauseError(dispatchId, retainedHitl.hitlId);
            }
            throw cancelledError(await cancelDispatch());
          }
          // Transient poll failures (unreachable/gateway blip on the
          // idempotent GETs) are retried with backoff until abort/deadline:
          // the dispatch may still complete bridge-side, and failing here
          // would make the caller's retry POST a duplicate dispatch.
          // Malformed and refused (non-gateway) responses stay terminal.
          if (isTransientBridgeError(error)) {
            // Record read failed on a reaching page: arm priming
            // without a seq bound or replay fingerprints, so the
            // rescanned page's hitl.question is captured as retained
            // (a COMPLETED rescanned record still wins over it).
            // F-63: also when this page captured the retained pause —
            // its cursor was not committed, so it will be rescanned.
            if (pagePrimedAfterPage || isRescanAfterTransient || pageCapturedHitl)
              rescanAfterTransient = true;
            if (pagePrimedAfterPage && !eventsPrimed && !primingPending) {
              primingPending = true;
              replayHitlFingerprints.clear();
            }
            transientFailures += 1;
            if (deadlineAt !== undefined && Date.now() >= deadlineAt) continue;
            const backoffMs = pollIntervalMs * 2 ** Math.min(transientFailures - 1, 10);
            const waitMs =
              deadlineAt !== undefined
                ? Math.min(backoffMs, Math.max(0, deadlineAt - Date.now()))
                : backoffMs;
            try {
              await sleep(waitMs, signal);
            } catch {
              if (retainedHitl !== undefined) {
                throw new MuseBridgeHitlPauseError(dispatchId, retainedHitl.hitlId);
              }
              throw cancelledError(await cancelDispatch());
            }
            continue;
          }
          throw error;
        }
      }
    };

    if (!streaming) {
      const summary = await waitForCompletion();
      return Response.json({
        id: `chatcmpl-${dispatchId}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: summary },
            finish_reason: "stop",
          },
        ],
        // The bridge publishes no token accounting; emit explicit zeros so
        // OpenAI-compatible consumers reading usage never see undefined/NaN.
        usage: { ...ZERO_USAGE },
      });
    }

    const encoder = new TextEncoder();
    // Resume only: await before returning the Response so a resumed
    // HITL pause surfaces as a rejected fetch carrying
    // MuseBridgeHitlPauseError (dispatchId/hitlId) like the
    // non-streaming path. The initial dispatch returns promptly: the
    // wait runs inside the stream, the role chunk is observable at
    // once, and reader.cancel()/caller abort cancel the remote
    // dispatch via streamCancelController. A first-dispatch HITL pause
    // therefore surfaces as a mid-stream controller.error, not a
    // rejected fetch; streamText callers observe it on the stream.
    const resumedSummary = isResuming ? await waitForCompletion() : undefined;
    let streamCancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          controller.enqueue(encoder.encode(sseChunk(model, { role: "assistant", content: "" }, null)));
          // No early return on streamCancelled here: the cancel callback
          // only aborts the signal, and waitForCompletion is what performs
          // the abort path (cancelDispatch); returning would orphan the
          // remote dispatch.
          const summary = resumedSummary ?? (await waitForCompletion());
          if (streamCancelled) return;
          if (summary !== "") {
            controller.enqueue(encoder.encode(sseChunk(model, { content: summary }, null)));
          }
          controller.enqueue(encoder.encode(sseChunk(model, {}, "stop", ZERO_USAGE)));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        } catch (error) {
          if (!streamCancelled) {
            try {
              controller.error(error);
            } catch {
              // Stream already closed/cancelled; nothing left to signal.
            }
          }
        }
      },
      cancel() {
        streamCancelled = true;
        streamCancelController.abort();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
}
