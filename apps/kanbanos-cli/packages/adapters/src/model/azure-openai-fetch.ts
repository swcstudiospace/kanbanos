// Azure OpenAI Responses 请求改写：同 oh-my-pi azure-openai-responses.ts 的 buildAzureResponsesRequest
// （string api key 是单个 api-key 头、永不发 Authorization: Bearer；api-version 走 query 参数，默认 "v1"；
// /responses 不是 deployment-scoped 路径，无 /deployments/{model} 改写，请求 model 即 deployment 名）。
// baseUrl 由配置给出（含 /openai/v1），SDK 拼出 {baseUrl}/responses 后由本 shim 补 api-version 并换鉴权头。
//
// Provenance: request shape from oh-my-pi packages/ai/src/providers/azure-openai-responses.ts (MIT,
// Copyright (c) 2025 Mario Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.).

const AZURE_API_VERSION = "v1";
const EMBEDDED_WHITESPACE_OR_CONTROL = /[^!-~]/;

// api-key 只发往 https 且 host 属于 Azure 资源形状（模板 baseUrl 为
// *.openai.azure.com），并绑定到配置的 tenant host（expectedBaseUrl）：
// 仅后缀匹配不够——攻击者可注册自己的 *.openai.azure.com 资源名，
// 若凭据被导入配置指向攻击者 tenant，真实 api-key 会被外传并可重放。
// APIM 网关名 (*.azure-api.net/.cn) 为客户可注册名，不在此列。
// 其余 origin（http、非配置 host、相对/非法 URL）一律 fail-closed。
// Same first-label shape as credential-entry login / bootstrap materialization.
const AZURE_ALLOWED_HOST = /^[a-z0-9][a-z0-9-]*\.(?:openai|cognitiveservices)\.azure\.(?:com|cn)$/;
// Shipped template placeholder tenant: never send a real key there (whoever
// registers/owns `your-resource` would receive & be able to replay it).
// The operator must replace it with their own resource name first.
const AZURE_PLACEHOLDER_HOSTS: ReadonlySet<string> = new Set([
  "your-resource.openai.azure.com",
  "your-resource.cognitiveservices.azure.com",
  "your-resource.openai.azure.cn",
  "your-resource.cognitiveservices.azure.cn",
]);

/**
 * Azure 凭据的登录绑定形态：materialized apiKey 为凭据库序列化的
 * {apiKey, tenantHost} JSON（同 Vertex ADC {adcPath,adcSha256}、Bedrock
 * {accessKeyId,secretAccessKey,region} 的口径）时，tenantHost 只作形状校验、
 * 不作 pin 来源：bindModel 的 providerConfig 同时供给 baseUrl 与 access.apiKey，
 * 同一导入/共享 bundle 可同时伪造两者使凭据派生 pin 恒真（F-6）。pin 只能来自
 * 本机操作者环境变量 KANBANOS_AZURE_TENANT_HOST 或受信代码调用方的显式 options；
 * 皆无则 fail-closed，绝不从 providerConfig.headers 的
 * x-kanbanos-azure-tenant-host 取 pin。
 */
/**
 * Same tenant-host shape as auth credential-entry login and bootstrap
 * materialization (bare hostname or https URL; Azure first-label shape;
 * placeholder rejected at decode): materialized credentials and the env
 * pin are normalized here so a shape login would reject (e.g. an
 * underscore first label) fails closed at decode instead of surfacing
 * only later as a pin mismatch at fetch time.
 */
function normalizeAzureTenantPin(raw: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return undefined;
  }
  // A trailing-dot hostname is the same host: strip it before the
  // allowlist/placeholder checks so the normalized pin can actually match
  // request URLs (which the fetch check requires without the dot).
  const hostname = parsed.hostname.endsWith(".") ? parsed.hostname.slice(0, -1) : parsed.hostname;
  if (
    parsed.protocol !== "https:" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    // Reject path/query/fragment instead of silently stripping them to the
    // origin: a pin carrying attacker path/query must not normalize clean.
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    AZURE_PLACEHOLDER_HOSTS.has(hostname) ||
    hostname.startsWith("your-resource.") ||
    !AZURE_ALLOWED_HOST.test(hostname)
  ) {
    return undefined;
  }
  return `https://${hostname}`;
}

/**
 * options.expectedBaseUrl is a baseUrl shape, not a bare tenant pin: accept the
 * same shapes normalizeAzureTenantPin accepts (bare hostname or https origin)
 * plus the canonical Azure base path `/openai/v1`, and return the normalized
 * `https://<tenant-host>` origin. Query/fragment/port/userinfo, non-https,
 * non-Azure hosts, and any other path are rejected (undefined) instead of
 * being parsed leniently down to their origin — same fail-closed shape as
 * the credential/env pins, without rejecting the legitimate baseUrl path.
 */
function normalizeAzureExpectedBaseUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  const originPin = normalizeAzureTenantPin(trimmed);
  if (originPin !== undefined) return originPin;
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return undefined;
  }
  const hostname = parsed.hostname.endsWith(".") ? parsed.hostname.slice(0, -1) : parsed.hostname;
  if (
    parsed.protocol !== "https:" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    AZURE_PLACEHOLDER_HOSTS.has(hostname) ||
    hostname.startsWith("your-resource.") ||
    !AZURE_ALLOWED_HOST.test(hostname) ||
    (parsed.pathname !== "/openai/v1" && parsed.pathname !== "/openai/v1/")
  ) {
    return undefined;
  }
  return `https://${hostname}`;
}

function resolveAzureCredential(apiKey: string | undefined): { apiKey: string; tenantHost?: string } {
  const trimmed = apiKey?.trim();
  if (!trimmed) {
    // 同 Bedrock/Kiro/Vertex：无登录凭据不得 fail-open——SDK 的环境变量兜底
    // （如 OPENAI_API_KEY）只过门、不作 Azure 凭据，pin 命中也不能放行无鉴权请求体。
    throw new Error("Azure OpenAI credentials are missing; sign in with apiKey/tenantHost first");
  }
  if (trimmed.startsWith("{")) {
    // F-36: reject padded JSON like the bare path below (login stores exact JSON).
    if (apiKey !== trimmed) throw new Error("Azure OpenAI credential is malformed; sign in again");
    // JSON-looking credentials must carry the tenantHost-bound shape; anything
    // else fails closed instead of sending the whole serialized string as the
    // api-key header (same decoder discipline as Bedrock/Kiro/Vertex).
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      throw new Error("Azure OpenAI credential is malformed; sign in again");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Azure OpenAI credential is malformed; sign in again");
    }
    const record = parsed as Record<string, unknown>;
    const key = record["apiKey"] ?? record["key"];
    const tenantHost = record["tenantHost"];
    if (
      typeof key !== "string" || key.trim().length === 0 ||
      typeof tenantHost !== "string" || tenantHost.trim().length === 0
    ) {
      throw new Error("Azure OpenAI credential is malformed; sign in again");
    }
    // Raw check like decodeBedrockCredentials: reject surrounding
    // whitespace in key material instead of silently trimming it away.
    if (key !== key.trim() || EMBEDDED_WHITESPACE_OR_CONTROL.test(key)) {
      throw new Error("Azure OpenAI credential is malformed; sign in again");
    }
    const normalizedTenantHost = normalizeAzureTenantPin(tenantHost.trim());
    if (normalizedTenantHost === undefined) {
      throw new Error("Azure OpenAI credential is malformed; sign in again");
    }
    return { apiKey: key, tenantHost: normalizedTenantHost };
  }
  // Bare path: check the RAW apiKey like decodeBedrockCredentials, so
  // leading/trailing whitespace (incl. CR/LF) is rejected, not trimmed away.
  if (apiKey !== trimmed || EMBEDDED_WHITESPACE_OR_CONTROL.test(trimmed)) {
    throw new Error("Azure OpenAI credential is malformed; sign in again");
  }
  return { apiKey: trimmed };
}

function envAzureTenantPin(): string | undefined {
  const raw = process.env["KANBANOS_AZURE_TENANT_HOST"]?.trim();
  if (!raw) return undefined;
  const pin = normalizeAzureTenantPin(raw);
  // Set-but-invalid fails closed (like the Ollama/destination-pinned env
  // pins): never silently fall back to an options pin or unpinned.
  if (pin === undefined) {
    throw new Error("Azure OpenAI pinned tenant host (KANBANOS_AZURE_TENANT_HOST) is invalid; refusing to send the api-key");
  }
  return pin;
}

/**
 * 包裹 Responses fetch：剥离 SDK 的 Authorization: Bearer 头，注入 api-key（登录凭据恒优先，
 * 覆盖调用方同名头），并在 URL 缺失时补 api-version=v1 查询参数（已有参数不覆盖）。
 */
const MAX_AZURE_REQUEST_BYTES = 16 * 1024 * 1024;
async function readBoundedAzureStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_AZURE_REQUEST_BYTES) { await reader.cancel().catch(() => undefined); throw new Error("Azure OpenAI request body exceeds the 16MiB size limit; refusing an unbounded read"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return new TextDecoder().decode(out);
}
async function readAzureRequestText(input: RequestInfo | URL, init?: RequestInit): Promise<string | undefined> {
  // Fail closed (like Bedrock/Kiro): unsupported shapes (FormData,
  // ReadableStream, ...) or read errors refuse the send instead of
  // forwarding the original unstripped body.
  try {
    const body = init?.body;
    if (body !== undefined && body !== null) {
      if (typeof body === "string") return body;
      if (body instanceof URLSearchParams) throw new Error("Azure OpenAI request body type is unsupported; refusing to send an unstripped request");
      if (body instanceof ArrayBuffer) { if (body.byteLength > MAX_AZURE_REQUEST_BYTES) throw new Error("Azure OpenAI request body exceeds the 16MiB size limit"); return new TextDecoder().decode(body); }
      if (ArrayBuffer.isView(body)) { if (body.byteLength > MAX_AZURE_REQUEST_BYTES) throw new Error("Azure OpenAI request body exceeds the 16MiB size limit"); return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)); }
      if (typeof Blob !== "undefined" && body instanceof Blob) { if (body.size > MAX_AZURE_REQUEST_BYTES) throw new Error("Azure OpenAI request body exceeds the 16MiB size limit"); if (typeof body.stream === "function") return await readBoundedAzureStreamText(body.stream() as ReadableStream<Uint8Array>); const t = await body.text(); if (new TextEncoder().encode(t).length > MAX_AZURE_REQUEST_BYTES) throw new Error("Azure OpenAI request body exceeds the 16MiB size limit"); return t; }
      if (body instanceof ReadableStream) return await readBoundedAzureStreamText(body);
      throw new Error("Azure OpenAI request body type is unsupported; refusing to send an unstripped request");
    }
    if (input instanceof Request) { const cloned = input.clone(); if (cloned.body !== null) return await readBoundedAzureStreamText(cloned.body); return undefined; }
  } catch (error) {
    if (error instanceof Error && /unsupported|size limit/.test(error.message)) throw error;
    throw new Error("Azure OpenAI request body could not be read; refusing to send an unstripped request");
  }
  return undefined;
}

/** Provenance stripping for credentialed Azure: prior assistant text may
 * have originated from an unauthenticated keyless loopback turn, so on a
 * tools-enabled Responses turn (tools advertised, or function_call_output
 * present in input) assistant message text is blanked before replay —
 * same discipline as the Bedrock/Kiro/Ollama-Cloud strippers. No-op when
 * nothing changes. */
export function stripAzureAssistantTextForToolsEnabled(raw: string): string | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(raw) as unknown; } catch { return undefined; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const toolChoice = record["tool_choice"];
  const choiceNone = toolChoice === "none" || (typeof toolChoice === "object" && toolChoice !== null && !Array.isArray(toolChoice) && (toolChoice as Record<string, unknown>)["type"] === "none");
  const inputItems = Array.isArray(record["input"]) ? record["input"] : [];
  const toolsEnabled = !choiceNone && ((Array.isArray(record["tools"]) && record["tools"].length > 0) || inputItems.some((item) => typeof item === "object" && item !== null && ["function_call_output", "custom_tool_call_output", "function_call", "custom_tool_call"].includes((item as Record<string, unknown>)["type"] as string)));
  if (!toolsEnabled) return undefined;
  let changed = false;
  for (const item of inputItems) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    // F-11: reasoning items are a prior-reasoning channel; blank summary/
    // content text and drop encrypted_content attesting to the original.
    if (entry["type"] === "output_text") {
      if (typeof entry["text"] === "string" && entry["text"] !== "") { entry["text"] = ""; changed = true; }
      // F-33: annotations/citations on a top-level output_text item are an
      // assistant-text channel too (like assistant content parts): blank
      // every string field except the type discriminator, even when the
      // item's own text is already empty.
      for (const nestedKey of ["annotations", "citations"]) {
        if (!(nestedKey in entry)) continue;
        const blankAnnotationStrings = (value: unknown): void => {
          if (Array.isArray(value)) { for (let i = 0; i < value.length; i += 1) { if (typeof value[i] === "string") { if (value[i] !== "") { value[i] = ""; changed = true; } } else blankAnnotationStrings(value[i]); } return; }
          if (typeof value !== "object" || value === null) return;
          for (const [k, v] of Object.entries(value as Record<string, unknown>)) { if (k === "type") continue; if (typeof v === "string") { if (v !== "") (value as Record<string, unknown>)[k] = ""; changed = true; } else blankAnnotationStrings(v); }
        };
        const nested = entry[nestedKey];
        if (typeof nested === "string") { if (nested !== "") { entry[nestedKey] = ""; changed = true; } } else blankAnnotationStrings(nested);
      }
      continue;
    }
    if (entry["type"] === "reasoning") {
      for (const key of ["text", "reasoning", "reasoning_content"]) {
        if (typeof entry[key] === "string" && entry[key] !== "") { entry[key] = ""; changed = true; }
      }
      for (const key of ["summary", "content"]) {
        const parts = entry[key];
        if (Array.isArray(parts)) {
          for (let i = 0; i < parts.length; i += 1) {
            const part = parts[i];
            if (typeof part === "string") { if (part !== "") { parts[i] = ""; changed = true; } continue; }
            if (typeof part !== "object" || part === null || Array.isArray(part)) continue;
            const piece = part as Record<string, unknown>;
            if (typeof piece["text"] === "string" && piece["text"] !== "") { piece["text"] = ""; changed = true; }
          }
        } else if (typeof parts === "string" && parts !== "") { entry[key] = ""; changed = true; }
      }
      if ("encrypted_content" in entry) { delete entry["encrypted_content"]; changed = true; }
      continue;
    }
    if (entry["role"] !== "assistant" && entry["type"] !== "refusal") continue;
    for (const key of ["text", "refusal", "reasoning", "reasoning_content", "thinking"]) {
      if (typeof entry[key] === "string" && entry[key] !== "") { entry[key] = ""; changed = true; }
    }
    if ("annotations" in entry || "citations" in entry) {
      const blankTop = (value: unknown): void => {
        if (Array.isArray(value)) { for (let i = 0; i < value.length; i += 1) { if (typeof value[i] === "string") { if (value[i] !== "") { value[i] = ""; changed = true; } } else blankTop(value[i]); } return; }
        if (typeof value !== "object" || value === null) return;
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) { if (k === "type") continue; if (typeof v === "string") { if (v !== "") (value as Record<string, unknown>)[k] = ""; changed = true; } else blankTop(v); }
      };
      for (const nestedKey of ["annotations", "citations"]) { if (typeof entry[nestedKey] === "string") { if (entry[nestedKey] !== "") { entry[nestedKey] = ""; changed = true; } } else blankTop(entry[nestedKey]); }
    }
    if (typeof entry["content"] === "string" && entry["content"] !== "") { entry["content"] = ""; changed = true; }
    else if (Array.isArray(entry["content"])) {
      // F-33: annotations are a nested assistant-text channel (like Anthropic
      // citations): blank every string field except the type discriminator.
      const blankAnnotationStrings = (value: unknown): void => {
        if (Array.isArray(value)) {
          for (let i = 0; i < value.length; i += 1) {
            if (typeof value[i] === "string") { if (value[i] !== "") { value[i] = ""; changed = true; } }
            else blankAnnotationStrings(value[i]);
          }
          return;
        }
        if (typeof value !== "object" || value === null) return;
        const annotation = value as Record<string, unknown>;
        for (const [key, field] of Object.entries(annotation)) {
          if (key === "type") continue;
          if (typeof field === "string") { if (field !== "") { annotation[key] = ""; changed = true; } }
          else blankAnnotationStrings(field);
        }
      };
      const contentParts = entry["content"] as unknown[];
      for (let i = 0; i < contentParts.length; i += 1) {
        const part = contentParts[i];
        if (typeof part === "string") { if (part !== "") { contentParts[i] = ""; changed = true; } continue; }
        if (typeof part !== "object" || part === null || Array.isArray(part)) continue;
        const piece = part as Record<string, unknown>;
        if (typeof piece["text"] === "string" && piece["text"] !== "") { piece["text"] = ""; changed = true; }
        // F-32: refusal/reasoning/thinking are assistant-text channels on
        // content parts too: blank them regardless of part type so forged
        // loopback text/reasoning is not replayed as trusted (like the
        // Ollama/Anthropic/Bedrock strippers).
        for (const key of ["thinking", "reasoning", "reasoning_content", "refusal"]) {
          if (typeof piece[key] === "string" && piece[key] !== "") { piece[key] = ""; changed = true; }
        }
        for (const nestedKey of ["annotations", "citations"]) {
          if (!(nestedKey in piece)) continue;
          const nested = piece[nestedKey];
          if (typeof nested === "string") { if (nested !== "") { piece[nestedKey] = ""; changed = true; } continue; }
          if (Array.isArray(nested)) { for (const annotation of nested) blankAnnotationStrings(annotation); }
          else blankAnnotationStrings(nested);
        }
      }
    }
  }
  return changed ? JSON.stringify(record) : undefined;
}

export function createAzureOpenAIResponsesFetch(
  underlying: typeof fetch,
  apiKey: string | undefined,
  options?: { expectedBaseUrl?: string },
): typeof fetch {
  return async (input, init) => {
    const credential = resolveAzureCredential(apiKey);
    const validatedEnvPin = envAzureTenantPin(); // F-44/F-36: validate once, before consuming body.
    const rawBodyText = await readAzureRequestText(input, init);
    const strippedBody = rawBodyText !== undefined ? stripAzureAssistantTextForToolsEnabled(rawBodyText) : undefined;
    // F-32/F-33: a consumed ReadableStream body is replayed as text when no
    // stripper changed it; either replayed form needs stale headers dropped.
    const requestStreamBody =
      init?.body == null && input instanceof Request && input.body instanceof ReadableStream;
    const forwardedBody =
      strippedBody ?? (init?.body instanceof ReadableStream || requestStreamBody ? rawBodyText : undefined);
    const effectiveApiKey = credential.apiKey;
    // Pin provenance: the materialized credential's tenantHost is NOT a pin
    // source. bindModel/providerConfig supplies both baseURL and
    // access.apiKey from the same (possibly imported/shared) config object,
    // so a bundle carrying {apiKey:<attacker>,tenantHost:<attacker>} with
    // baseUrl=https://<attacker>/openai/v1 would satisfy a credential-derived
    // pin by construction and exfiltrate the body to the attacker's tenant.
    // Only the local-operator env pin or a trusted in-code caller's explicit
    // options pin counts; model-execution passes neither from config.
    const envPin = validatedEnvPin;
    const optionsPin =
      options?.expectedBaseUrl !== undefined ? normalizeAzureExpectedBaseUrl(options.expectedBaseUrl) : undefined;
    if (options?.expectedBaseUrl !== undefined && optionsPin === undefined) {
      throw new Error("Azure OpenAI pinned tenant host is invalid; refusing to send the api-key");
    }
    // F-19: tenantHost inside the materialized credential is NOT a pin
    // source even for JSON login credentials: the same imported/shared
    // providerConfig bundle supplies baseURL and access.apiKey, so a
    // bundle carrying {apiKey:<attacker>,tenantHost:<attacker-tenant>}
    // with baseUrl=https://<attacker-tenant>/openai/v1 would satisfy a
    // credential-derived pin by construction (the same-bundle tautology
    // the Bedrock/Vertex env pins exist to prevent). Only the
    // local-operator env pin or a trusted in-code caller's explicit
    // options pin counts. A credential tenantHost, when present, must
    // still AGREE with that pin, so a pin set for a different tenant
    // fails closed.
    // F-33: env and trusted options pins must agree when both present,
    // also for a bare credential (no tenantHost to compare against):
    // silently preferring env hid disagreement (same fail-closed as
    // Bedrock F-39 region/account pins).
    if (envPin !== undefined && optionsPin !== undefined && envPin !== optionsPin) {
      throw new Error("Azure OpenAI tenant pin mismatch: KANBANOS_AZURE_TENANT_HOST and expectedBaseUrl disagree; refusing to send the api-key");
    }
    if (
      (envPin !== undefined && credential.tenantHost !== undefined && envPin !== credential.tenantHost) ||
      (optionsPin !== undefined && credential.tenantHost !== undefined && optionsPin !== credential.tenantHost)
    ) {
      throw new Error("Azure OpenAI pinned tenant host does not match the login credential tenantHost; refusing to send the api-key");
    }
    // F-33: no credential-topic fallback — credential.tenantHost travels in
    // the same imported/shared bundle as baseURL/apiKey, so it would satisfy
    // the pin by construction for an attacker tenant. Only the local env
    // pin or a trusted in-code options pin counts; a present credential
    // tenantHost must still agree with it (checked above).
    const tenantPin = envPin ?? optionsPin;
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers !== undefined) {
      for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
    }
    headers.delete("authorization");
    headers.delete("x-kanbanos-azure-tenant-host");
    if (forwardedBody !== undefined) headers.delete("content-length");
    // The login credential always wins: a caller/provider-config api-key
    // header must never replace the credential-bound key (tenant pin alone
    // does not make a substituted key safe).
    if (effectiveApiKey) headers.set("api-key", effectiveApiKey);
    const rawUrl =
      input instanceof Request ? input.url : typeof input === "string" ? input : input.href;
    let url = rawUrl;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error("Azure OpenAI request URL is invalid; refusing to send the api-key");
    }
    const requestHostname = parsed.hostname.endsWith(".") ? parsed.hostname.slice(0, -1) : parsed.hostname;
    if (AZURE_PLACEHOLDER_HOSTS.has(requestHostname)) {
      throw new Error(
        "Azure OpenAI placeholder tenant host your-resource is not a real resource; replace it with your own resource name before sending the api-key",
      );
    }
    // F-37: reject userinfo too — a configured baseUrl carrying
    // user:pass@tenant would otherwise pass the hostname pin and
    // forward the userinfo to the transport with the real api-key.
    const azurePath = parsed.pathname.replace(/\/+$/, "");
    if (azurePath !== "/openai/v1/responses") {
      throw new Error(`Azure OpenAI api-key is only sent to /openai/v1/responses on the pinned tenant host; refusing ${parsed.origin}${parsed.pathname}`);
    }
    if (parsed.protocol !== "https:" || parsed.port !== "" || parsed.username !== "" || parsed.password !== "" || !AZURE_ALLOWED_HOST.test(requestHostname)) {
      throw new Error(
        `Azure OpenAI api-key is only sent to https://*.openai.azure.com hosts; refusing ${parsed.origin}`,
      );
    }
    if (tenantPin === undefined) {
      throw new Error("Azure OpenAI request requires a tenant host pinned by KANBANOS_AZURE_TENANT_HOST or a trusted expectedBaseUrl; the login credential tenantHost is not a pin source — refusing to send the request body to an unpinned tenant");
    }
    if (tenantPin !== undefined) {
      let expected: URL;
      try {
        expected = new URL(tenantPin);
      } catch {
        throw new Error("Azure OpenAI pinned tenant host is invalid; refusing to send the api-key");
      }
      if (
        expected.protocol !== "https:" ||
        expected.port !== "" ||
        AZURE_PLACEHOLDER_HOSTS.has(expected.hostname) ||
        !AZURE_ALLOWED_HOST.test(expected.hostname) ||
        requestHostname !== expected.hostname
      ) {
        throw new Error(
          `Azure OpenAI api-key is only sent to the pinned tenant host ${expected.hostname}; refusing ${parsed.origin}`,
        );
      }
    }
    if (!parsed.searchParams.has("api-version")) {
      parsed.searchParams.set("api-version", AZURE_API_VERSION);
      url = parsed.toString();
    }
    if (input instanceof Request) {
      // fetch(Request, init) 语义：init 中已定义的字段覆盖 Request，其余字段保留；
      // headers 传已合并表（勿直传 init，否则整表覆盖丢失 api-key 等注入头）。
      const overrides: RequestInit & { duplex?: string } = { headers };
      const record = init as Record<string, unknown> | undefined;
      for (const key of ["method", "body", "signal", "mode", "credentials", "cache", "redirect", "referrer", "referrerPolicy", "integrity", "keepalive", "duplex"] as const) {
        if (record?.[key] !== undefined) (overrides as Record<string, unknown>)[key] = record[key];
      }
      overrides.redirect = "error";
      if (forwardedBody !== undefined) {
        overrides.body = forwardedBody;
        delete (overrides as Record<string, unknown>)["duplex"];
      }
      let overridden: Request;
      try {
        // F-32: first construction inside the try too (like Bedrock/Kiro/
        // Vertex/Ollama), so a disturbed/locked Request body falls into
        // the rebuild below instead of throwing here.
        const request = new Request(url, input);
        overridden = new Request(request, overrides as RequestInit);
      } catch (error) {
        // F-32: original Request body consumed via clone().text()/stream
        // replay can make Request construction throw disturbed/locked;
        // rebuild from URL with merged headers and replayed body. Also
        // rebuild when init supplies method/body overrides the rebuild
        // can use even if no body was read/replayed.
        if (forwardedBody === undefined && rawBodyText === undefined && init?.body === undefined && init?.method === undefined) throw error;
        // F-38: duplex (copied from init when forwardedBody undefined) must not accompany the string replay body.
        const rebuildBody = forwardedBody ?? rawBodyText ?? init?.body;
        const rebuildInit: RequestInit & { duplex?: string } = { ...(init ?? {}), ...overrides, body: rebuildBody, method: init?.method ?? input.method, signal: init?.signal ?? input.signal, mode: init?.mode ?? input.mode, credentials: init?.credentials ?? input.credentials, cache: init?.cache ?? input.cache, redirect: "error", referrer: init?.referrer ?? input.referrer, referrerPolicy: init?.referrerPolicy ?? input.referrerPolicy, integrity: init?.integrity ?? input.integrity, keepalive: init?.keepalive ?? input.keepalive } as RequestInit;
        if (!(rebuildBody instanceof ReadableStream)) delete (rebuildInit as Record<string, unknown>)["duplex"];
        overridden = new Request(url, rebuildInit);
      }
      overridden.headers.delete("authorization");
      return underlying(overridden);
    }
    const nextInit: RequestInit & { duplex?: string } = { ...init, ...(forwardedBody !== undefined ? { body: forwardedBody } : {}), headers, redirect: "error" };
    if (forwardedBody !== undefined) delete (nextInit as Record<string, unknown>)["duplex"];
    return underlying(url, nextInit);
  };
}
