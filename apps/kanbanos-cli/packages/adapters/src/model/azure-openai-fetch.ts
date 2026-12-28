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
export function createAzureOpenAIResponsesFetch(
  underlying: typeof fetch,
  apiKey: string | undefined,
  options?: { expectedBaseUrl?: string },
): typeof fetch {
  return async (input, init) => {
    const credential = resolveAzureCredential(apiKey);
    const validatedEnvPin = envAzureTenantPin(); // F-44/F-36: validate once, before consuming body.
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
    // 根因：这里曾在带工具的回合抹掉历史里的 assistant 文本和加密推理；请求体现在原样转发。
    const effectiveApiKey = credential.apiKey;
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers !== undefined) {
      for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
    }
    headers.delete("authorization");
    headers.delete("x-kanbanos-azure-tenant-host");
    // The login credential always wins: a caller/provider-config api-key
    // header must never replace the credential-bound key (tenant pin alone
    // does not make a substituted key safe).
    if (effectiveApiKey) headers.set("api-key", effectiveApiKey);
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
      const overridden = new Request(new Request(url, input), overrides as RequestInit);
      overridden.headers.delete("authorization");
      return underlying(overridden);
    }
    return underlying(url, { ...init, headers, redirect: "error" });
  };
}
