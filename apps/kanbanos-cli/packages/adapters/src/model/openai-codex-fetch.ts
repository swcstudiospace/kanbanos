// OpenAI Codex（ChatGPT backend-api）请求头适配：同 oh-my-pi openai-codex-responses.ts 的最小头集——
// chatgpt-account-id 从 access token JWT 声明提取（缓存按 token 摘要）、originator 代码版本头。
// 其余 codex-rs 专有头（attestation/residency/routing/session affinity）不在本切片：企业 residency
// 工作空间可能因此 401，非企业账号不受影响。JWT 解码失败时只省略 account 头，请求照常发出。
//
// Provenance: header names/values from oh-my-pi packages/catalog/src/wire/codex.ts (MIT,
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

/**
 * 包裹 Responses fetch：注入 chatgpt-account-id（JWT 可解时）、originator、version；
 * 调用方已显式设置的同名头优先（不覆盖）。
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
      const request = new Request(input, { redirect: "error" });
      for (const [name, value] of headers) request.headers.set(name, value);
      // 不透传 init：init.headers 会整表覆盖已合并头（含刚注入的 account 头）。
      // SDK 实际调用走 (url, init) 形状；Request 形状的非头 init 字段有意丢弃（同 gitlab wrapper）。
      return underlying(request);
    }
    return underlying(input, { ...init, headers, redirect: "error" });
  };
}
