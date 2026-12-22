// Azure OpenAI Responses 请求改写：同 oh-my-pi azure-openai-responses.ts 的 buildAzureResponsesRequest
// （string api key 是单个 api-key 头、永不发 Authorization: Bearer；api-version 走 query 参数，默认 "v1"；
// /responses 不是 deployment-scoped 路径，无 /deployments/{model} 改写，请求 model 即 deployment 名）。
// baseUrl 由配置给出（含 /openai/v1），SDK 拼出 {baseUrl}/responses 后由本 shim 补 api-version 并换鉴权头。
//
// Provenance: request shape from oh-my-pi packages/ai/src/providers/azure-openai-responses.ts (MIT,
// Copyright (c) 2025 Mario Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.).

const AZURE_API_VERSION = "v1";

/**
 * 包裹 Responses fetch：剥离 SDK 的 Authorization: Bearer 头，注入 api-key（调用方已显式设置的
 * 同名头优先，不覆盖），并在 URL 缺失时补 api-version=v1 查询参数（已有参数不覆盖）。
 */
export function createAzureOpenAIResponsesFetch(
  underlying: typeof fetch,
  apiKey: string | undefined,
): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers !== undefined) {
      for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
    }
    headers.delete("authorization");
    if (apiKey && !headers.has("api-key")) headers.set("api-key", apiKey);
    const rawUrl =
      input instanceof Request ? input.url : typeof input === "string" ? input : input.href;
    let url = rawUrl;
    try {
      const parsed = new URL(rawUrl);
      if (!parsed.searchParams.has("api-version")) {
        parsed.searchParams.set("api-version", AZURE_API_VERSION);
        url = parsed.toString();
      }
    } catch {
      // 非绝对 URL（相对路径等）原样透传，交给底层 transport 处理。
    }
    if (input instanceof Request) {
      const request = new Request(url, input);
      for (const [name, value] of headers) request.headers.set(name, value);
      request.headers.delete("authorization");
      // 不透传 init：init.headers 会整表覆盖已合并头（含刚注入的 api-key 头），同 openai-codex-fetch。
      return underlying(request);
    }
    return underlying(url, { ...init, headers });
  };
}
