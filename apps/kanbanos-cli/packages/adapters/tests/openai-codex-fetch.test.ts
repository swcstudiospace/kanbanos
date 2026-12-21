import { describe, expect, it } from "vitest";
import { createOpenAICodexFetch } from "../src/model/openai-codex-fetch.js";

function jwt(payload: Record<string, unknown>): string {
  const seg = (value: unknown) => Buffer.from(JSON.stringify(value), "utf-8").toString("base64url");
  return `${seg({ alg: "none" })}.${seg(payload)}.sig`;
}

const tokenWithAccount = jwt({
  "https://api.openai.com/auth": { chatgpt_account_id: "acct-123", chatgpt_plan_type: "plus" },
});

describe("OpenAI Codex fetch wrapper", () => {
  it("injects account id, originator and version headers", async () => {
    const seen: { url: string; headers: Headers }[] = [];
    const underlying = (async (input: unknown, init?: RequestInit) => {
      seen.push({ url: String(input), headers: new Headers(init?.headers) });
      return new Response("{}");
    }) as typeof fetch;
    const fetchFn = createOpenAICodexFetch(underlying, tokenWithAccount);
    await fetchFn("https://chatgpt.com/backend-api/responses", {
      method: "POST",
      headers: { Authorization: "Bearer token", "Content-Type": "application/json" },
      body: "{}",
    });
    expect(seen[0]?.url).toBe("https://chatgpt.com/backend-api/responses");
    expect(seen[0]?.headers.get("chatgpt-account-id")).toBe("acct-123");
    expect(seen[0]?.headers.get("originator")).toBe("omp");
    expect(seen[0]?.headers.get("version")).toBe("0.172.0");
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer token");
  });

  it("does not override caller-supplied headers and omits account id when absent", async () => {
    const seen: { headers: Headers }[] = [];
    const underlying = (async (_input: unknown, init?: RequestInit) => {
      seen.push({ headers: new Headers(init?.headers) });
      return new Response("{}");
    }) as typeof fetch;
    const fetchFn = createOpenAICodexFetch(underlying, jwt({ sub: "nobody" }));
    await fetchFn("https://chatgpt.com/backend-api/responses", {
      method: "POST",
      headers: { originator: "custom-client" },
      body: "{}",
    });
    expect(seen[0]?.headers.get("originator")).toBe("custom-client");
    expect(seen[0]?.headers.get("chatgpt-account-id")).toBeNull();
    expect(seen[0]?.headers.get("version")).toBe("0.172.0");
  });
});

describe("OpenAI Codex fetch wrapper — Request path", () => {
  it("injects headers onto a Request and never forwards init", async () => {
    const seen: { url: string; headers: Headers }[] = [];
    const underlying = (async (input: unknown, init?: RequestInit) => {
      expect(init).toBeUndefined();
      seen.push({
        url: String(input instanceof Request ? input.url : input),
        headers: (input as Request).headers,
      });
      return new Response("{}");
    }) as typeof fetch;
    const fetchFn = createOpenAICodexFetch(underlying, tokenWithAccount);
    const request = new Request("https://chatgpt.com/backend-api/responses", {
      method: "POST",
      headers: { "x-custom": "from-request" },
      body: "{}",
    });
    await fetchFn(request, { headers: { "x-custom": "from-init" } });
    expect(seen[0]?.url).toBe("https://chatgpt.com/backend-api/responses");
    expect(seen[0]?.headers.get("chatgpt-account-id")).toBe("acct-123");
    expect(seen[0]?.headers.get("originator")).toBe("omp");
    expect(seen[0]?.headers.get("x-custom")).toBe("from-init");
  });
});
