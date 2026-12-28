import { describe, expect, it } from "vitest";
import { createGitLabDuoFetch } from "../src/model/gitlab-duo-fetch.js";

function exchangeOk(calls: { count: number }): typeof fetch {
  return (async () => {
    calls.count += 1;
    return Response.json({
      token: "duo-token",
      headers: { Authorization: "Bearer duo-token", "X-Gitlab-Duo": "1" },
    });
  }) as typeof fetch;
}

describe("GitLab Duo fetch wrapper", () => {
  it("rewrites to the anthropic proxy, strips SDK auth headers and merges duo headers", async () => {
    const exchangeCalls = { count: 0 };
    const seen: { url: string; headers: Headers }[] = [];
    const underlying = (async (input: unknown, init?: RequestInit) => {
      seen.push({ url: String(input), headers: new Headers(init?.headers) });
      return new Response("{}");
    }) as typeof fetch;
    const fetchFn = createGitLabDuoFetch(underlying, exchangeOk(exchangeCalls), "pat-token");
    await fetchFn("https://gitlab.com/v1/messages?beta=true", {
      method: "POST",
      headers: {
        "x-api-key": "pat-token",
        Authorization: "Bearer pat-token",
        "anthropic-version": "2023-06-01",
      },
      body: "{}",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(
      "https://cloud.gitlab.com/ai/v1/proxy/anthropic/v1/messages?beta=true",
    );
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer duo-token");
    expect(seen[0]?.headers.get("x-api-key")).toBeNull();
    expect(seen[0]?.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(seen[0]?.headers.get("x-gitlab-duo")).toBe("1");
  });

  it("caches the exchange across calls", async () => {
    const exchangeCalls = { count: 0 };
    const underlying = (async () => new Response("{}")) as typeof fetch;
    const fetchFn = createGitLabDuoFetch(underlying, exchangeOk(exchangeCalls), "pat-token-2");
    await fetchFn("https://gitlab.com/v1/messages", { method: "POST", body: "{}" });
    await fetchFn("https://gitlab.com/v1/messages", { method: "POST", body: "{}" });
    expect(exchangeCalls.count).toBe(1);
  });

  it("surfaces exchange 403 as access denied without calling upstream", async () => {
    let upstreamCalls = 0;
    const exchangeFetch = (async () => new Response("no", { status: 403 })) as typeof fetch;
    const underlying = (async () => {
      upstreamCalls += 1;
      return new Response("{}");
    }) as typeof fetch;
    const fetchFn = createGitLabDuoFetch(underlying, exchangeFetch, "pat-token-3");
    await expect(
      fetchFn("https://gitlab.com/v1/messages", { method: "POST", body: "{}" }),
    ).rejects.toThrowError(/access denied/i);
    expect(upstreamCalls).toBe(0);
  });
});

describe("GitLab Duo fetch wrapper — Request path", () => {
  it("merges init headers into the Request and never forwards init", async () => {
    const exchangeCalls = { count: 0 };
    const seen: { url: string; headers: Headers }[] = [];
    const underlying = (async (input: unknown, init?: RequestInit) => {
      expect(init).toBeUndefined();
      seen.push({
        url: String(input instanceof Request ? input.url : input),
        headers: (input as Request).headers,
      });
      return new Response("{}");
    }) as typeof fetch;
    const fetchFn = createGitLabDuoFetch(underlying, exchangeOk(exchangeCalls), "pat-token-req");
    const request = new Request("https://gitlab.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": "pat-token-req", "x-custom": "from-request" },
      body: "{}",
    });
    await fetchFn(request, { headers: { "x-custom": "from-init" } });
    expect(seen[0]?.url).toBe("https://cloud.gitlab.com/ai/v1/proxy/anthropic/v1/messages");
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer duo-token");
    expect(seen[0]?.headers.get("x-api-key")).toBeNull();
    expect(seen[0]?.headers.get("x-custom")).toBe("from-init");
  });

  it("preserves init-overridable fields on the no-body Request branch", async () => {
    const exchangeCalls = { count: 0 };
    const seen: { request: Request }[] = [];
    const underlying = (async (input: unknown) => {
      seen.push({ request: input as Request });
      return new Response("{}");
    }) as typeof fetch;
    const fetchFn = createGitLabDuoFetch(underlying, exchangeOk(exchangeCalls), "pat-token-nobody");
    const controller = new AbortController();
    const request = new Request("https://gitlab.com/v1/messages", { method: "GET" });
    await fetchFn(request, {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      mode: "same-origin",
      referrerPolicy: "no-referrer",
      integrity: "sha256-ceciitest",
      keepalive: true,
      signal: controller.signal,
    });
    const forwarded = seen[0]?.request;
    expect(forwarded?.method).toBe("POST");
    expect(forwarded?.credentials).toBe("include");
    expect(forwarded?.cache).toBe("no-store");
    expect(forwarded?.mode).toBe("same-origin");
    expect(forwarded?.referrerPolicy).toBe("no-referrer");
    expect(forwarded?.integrity).toBe("sha256-ceciitest");
    expect(forwarded?.keepalive).toBe(true);
    // Request.signal 按规范是跟随原信号的新对象，断言中止能传到即可。
    controller.abort();
    expect(forwarded?.signal.aborted).toBe(true);
    expect(forwarded?.redirect).toBe("error");
  });
});
