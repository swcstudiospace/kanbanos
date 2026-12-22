// Azure OpenAI Responses 请求改写：同 oh-my-pi azure-openai-responses.ts 的 buildAzureResponsesRequest
// （string api key 是单个 api-key 头、永不发 Authorization: Bearer；api-version 走 query 参数，默认 "v1"；
// /responses 不是 deployment-scoped 路径，无 /deployments/{model} 改写，请求 model 即 deployment 名）。
// baseUrl 由配置给出（含 /openai/v1），SDK 拼出 {baseUrl}/responses 后由本 shim 补 api-version 并换鉴权头。
//
// Provenance: request shape from oh-my-pi packages/ai/src/providers/azure-openai-responses.ts (MIT,
// Copyright (c) 2025 Mario Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.).

const AZURE_API_VERSION = "v1";

// api-key 只发往 https 且 host 属于 Azure 资源形状（模板 baseUrl 为
// *.openai.azure.com），并绑定到配置的 tenant host（expectedBaseUrl）：
// 仅后缀匹配不够——攻击者可注册自己的 *.openai.azure.com 资源名，
// 若凭据被导入配置指向攻击者 tenant，真实 api-key 会被外传并可重放。
// APIM 网关名 (*.azure-api.net/.cn) 为客户可注册名，不在此列。
// 其余 origin（http、非配置 host、相对/非法 URL）一律 fail-closed。
const AZURE_ALLOWED_HOST = /^[^.]+\.(?:openai|cognitiveservices)\.azure\.(?:com|cn)$/;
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
 * 包裹 Responses fetch：剥离 SDK 的 Authorization: Bearer 头，注入 api-key（调用方已显式设置的
 * 同名头优先，不覆盖），并在 URL 缺失时补 api-version=v1 查询参数（已有参数不覆盖）。
 */
export function createAzureOpenAIResponsesFetch(
  underlying: typeof fetch,
  apiKey: string | undefined,
  options?: { expectedBaseUrl?: string },
): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers !== undefined) {
      for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
    }
    headers.delete("authorization");
    headers.delete("x-kanbanos-azure-tenant-host");
    if (apiKey && !headers.has("api-key")) headers.set("api-key", apiKey);
    const rawUrl =
      input instanceof Request ? input.url : typeof input === "string" ? input : input.href;
    let url = rawUrl;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error("Azure OpenAI request URL is invalid; refusing to send the api-key");
    }
    if (AZURE_PLACEHOLDER_HOSTS.has(parsed.hostname)) {
      throw new Error(
        "Azure OpenAI placeholder tenant host your-resource is not a real resource; replace it with your own resource name before sending the api-key",
      );
    }
    if (parsed.protocol !== "https:" || !AZURE_ALLOWED_HOST.test(parsed.hostname)) {
      throw new Error(
        `Azure OpenAI api-key is only sent to https://*.openai.azure.com hosts; refusing ${parsed.origin}`,
      );
    }
    if (apiKey && options?.expectedBaseUrl === undefined) {
      throw new Error("Azure OpenAI api-key requires an independently pinned tenant host (x-kanbanos-azure-tenant-host); refusing to send to an unpinned tenant");
    }
    if (options?.expectedBaseUrl !== undefined) {
      let expected: URL;
      try {
        expected = new URL(options.expectedBaseUrl);
      } catch {
        throw new Error("Azure OpenAI configured endpoint is invalid; refusing to send the api-key");
      }
      if (
        expected.protocol !== "https:" ||
        AZURE_PLACEHOLDER_HOSTS.has(expected.hostname) ||
        !AZURE_ALLOWED_HOST.test(expected.hostname) ||
        parsed.hostname !== expected.hostname
      ) {
        throw new Error(
          `Azure OpenAI api-key is only sent to the configured tenant host ${expected.hostname}; refusing ${parsed.origin}`,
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
      const request = new Request(url, input);
      const overrides: RequestInit & { duplex?: string } = { headers };
      const record = init as Record<string, unknown> | undefined;
      for (const key of ["method", "body", "signal", "mode", "credentials", "cache", "redirect", "referrer", "referrerPolicy", "integrity", "keepalive", "duplex"] as const) {
        if (record?.[key] !== undefined) (overrides as Record<string, unknown>)[key] = record[key];
      }
      overrides.redirect = "error";
      const overridden = new Request(request, overrides as RequestInit);
      overridden.headers.delete("authorization");
      return underlying(overridden);
    }
    return underlying(url, { ...init, headers, redirect: "error" });
  };
}
