// OpenAI Codex（ChatGPT backend-api）请求适配：路由、请求体同 oh-my-pi openai-codex-responses.ts，头取最小集——
// chatgpt-account-id 从 access token JWT 声明提取（缓存按 token 摘要）、originator 代码版本头。
// 其余 codex-rs 专有头（attestation/residency/routing/session affinity）不在本切片：企业 residency
// 工作空间可能因此 401，非企业账号不受影响。JWT 解码失败时只省略 account 头，请求照常发出。
//
// Provenance: URL/body rules from oh-my-pi packages/ai/src/providers/openai-codex-responses.ts and
// openai-codex/request-transformer.ts; header names/values from packages/catalog/src/wire/codex.ts (MIT,
// Copyright (c) 2025 Mario Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.).

// 上游 wire/codex.ts 的 CODEX_CLIENT_VERSION 钉住值（backend 按版本 gating 模型可见性）；
// catalog 每次再生时应核对上游是否已 bump，过期针只会静默隐藏新 SKU，不会报错。
const CODEX_CLIENT_VERSION = "0.172.0";
const CODEX_ORIGINATOR = "omp";
const JWT_AUTH_CLAIM = "https://api.openai.com/auth";
const ACCOUNT_CACHE_LIMIT = 32;

const accountIdCache = new Map<string, string>();

function decodeAccountId(accessToken: string): string | undefined {
  const parts = accessToken.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf-8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const auth = (parsed as Record<string, unknown>)[JWT_AUTH_CLAIM];
    if (typeof auth !== "object" || auth === null || Array.isArray(auth)) return undefined;
    const accountId = (auth as Record<string, unknown>)["chatgpt_account_id"];
    return typeof accountId === "string" && accountId.length > 0 ? accountId : undefined;
  } catch {
    return undefined;
  }
}

async function accountIdForToken(accessToken: string): Promise<string | undefined> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(accessToken));
  const key = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  const cached = accountIdCache.get(key);
  if (cached !== undefined) return cached;
  const accountId = decodeAccountId(accessToken);
  if (accountId !== undefined) {
    if (accountIdCache.size >= ACCOUNT_CACHE_LIMIT) {
      const oldest = accountIdCache.keys().next().value;
      if (oldest !== undefined) accountIdCache.delete(oldest);
    }
    accountIdCache.set(key, accountId);
  }
  return accountId;
}

/** 同 oh-my-pi resolveCodexResponsesUrl：Codex 的路由是 {base}/codex/responses，SDK 只拼 {base}/responses。 */
function toCodexResponsesUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  const path = url.pathname.replace(/\/+$/, "");
  if (path.endsWith("/responses") && !path.endsWith("/codex/responses")) {
    url.pathname = `${path.slice(0, -"/responses".length)}/codex/responses`;
  }
  return url.toString();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const text = asRecord(part)?.["text"];
      return typeof text === "string" ? text : "";
    })
    .join("");
}

/**
 * Codex 请求体规则：首个 system prompt 走 `instructions`，其余降为 developer（后端拒绝 system 消息）；
 * 只接受流式、store:false，拒绝输出上限与采样参数。
 */
function toCodexBody(rawBody: string): { body: string; forcedStream: boolean } | undefined {
  let body: Record<string, unknown> | undefined;
  try {
    body = asRecord(JSON.parse(rawBody) as unknown);
  } catch {
    return undefined;
  }
  if (body === undefined) return undefined;
  if (Array.isArray(body["input"])) {
    let leading = true;
    const input: unknown[] = [];
    for (const item of body["input"] as unknown[]) {
      const record = asRecord(item);
      const role = record?.["role"];
      if (record === undefined || (role !== "system" && role !== "developer")) {
        leading = false;
        input.push(item);
        continue;
      }
      const text = messageText(record["content"]);
      if (leading && body["instructions"] === undefined && text.length > 0) {
        body["instructions"] = text;
        continue;
      }
      input.push(role === "system" ? { ...record, role: "developer" } : record);
    }
    body["input"] = input;
  }
  const forcedStream = body["stream"] !== true;
  body["stream"] = true;
  body["store"] = false;
  const include = Array.isArray(body["include"]) ? (body["include"] as unknown[]) : [];
  body["include"] = [...new Set([...include, "reasoning.encrypted_content"])];
  for (const key of ["max_output_tokens", "max_completion_tokens", "temperature", "top_p"]) {
    delete body[key];
  }
  return { body: JSON.stringify(body), forcedStream };
}

function jsonResponse(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** 非流式调用（generateText）：后端只回 SSE，这里收拢成一个 Responses JSON。 */
async function collectCodexStream(response: Response): Promise<Response> {
  const items = new Map<number, unknown>();
  let final: Record<string, unknown> | undefined;
  let failure: Record<string, unknown> | undefined;
  for (const line of (await response.text()).split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    let event: Record<string, unknown> | undefined;
    try {
      event = asRecord(JSON.parse(line.slice("data:".length)) as unknown);
    } catch {
      continue;
    }
    if (event === undefined) continue;
    const type = event["type"];
    if (type === "response.output_item.done") {
      const index = event["output_index"];
      items.set(typeof index === "number" ? index : items.size, event["item"]);
    } else if (type === "response.completed" || type === "response.done" || type === "response.incomplete") {
      final = asRecord(event["response"]);
    } else if (type === "response.failed") {
      failure = asRecord(asRecord(event["response"])?.["error"]) ?? {};
    } else if (type === "error") {
      failure = asRecord(event["error"]) ?? event;
    }
  }
  if (failure !== undefined || final === undefined) {
    const error = failure ?? { message: "Codex stream ended without a completed response" };
    const code = typeof error["code"] === "string" ? error["code"] : "";
    const status = /rate_limit|usage_limit/.test(code) ? 429 : /context_length|invalid/.test(code) ? 400 : 502;
    return jsonResponse(
      {
        error: {
          message: typeof error["message"] === "string" ? error["message"] : "Codex response failed",
          type: typeof error["type"] === "string" ? error["type"] : "codex_error",
          code: code || null,
        },
      },
      status,
    );
  }
  // 后端的 completed 事件可能带空 output，此时用逐项 done 事件拼回。
  const output =
    Array.isArray(final["output"]) && final["output"].length > 0
      ? final["output"]
      : [...items.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
  return jsonResponse({ ...final, output }, response.status);
}

/**
 * 包裹 Responses fetch：改写到 Codex 路由与请求体，注入 chatgpt-account-id（JWT 可解时）、
 * originator、version；调用方已显式设置的同名头优先（不覆盖）。
 */
export function createOpenAICodexFetch(
  underlying: typeof fetch,
  accessToken: string,
): typeof fetch {
  return async (input, init) => {
    const accountId = await accountIdForToken(accessToken);
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers !== undefined) {
      for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
    }
    if (accountId !== undefined && !headers.has("chatgpt-account-id")) {
      headers.set("chatgpt-account-id", accountId);
    }
    if (!headers.has("originator")) headers.set("originator", CODEX_ORIGINATOR);
    if (!headers.has("version")) headers.set("version", CODEX_CLIENT_VERSION);
    if (input instanceof Request) {
      // 携带 OAuth 凭据：不跟随 307/308，避免请求体和账号头被重发到别处。
      const request = new Request(new Request(toCodexResponsesUrl(input.url), input), {
        redirect: "error",
      });
      for (const [name, value] of headers) request.headers.set(name, value);
      // 不透传 init：init.headers 会整表覆盖已合并头（含刚注入的 account 头）。
      // SDK 实际调用走 (url, init) 形状；Request 形状的非头 init 字段有意丢弃（同 gitlab wrapper）。
      return underlying(request);
    }
    const url = toCodexResponsesUrl(input instanceof URL ? input.href : input);
    const codex = typeof init?.body === "string" ? toCodexBody(init.body) : undefined;
    const response = await underlying(url, {
      ...init,
      ...(codex ? { body: codex.body } : {}),
      headers,
      redirect: "error",
    });
    if (
      !codex?.forcedStream ||
      !response.ok ||
      !response.headers.get("content-type")?.toLowerCase().includes("event-stream")
    ) {
      return response;
    }
    return collectCodexStream(response);
  };
}
