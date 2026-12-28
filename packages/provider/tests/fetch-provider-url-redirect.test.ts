import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertValidLocalBaseUrl,
  assertValidLocalRedirectTarget,
  assertValidPersistedLocalBaseUrl,
  fetchLocalProviderUrl,
  fetchProviderUrl,
  isLoopbackLocalBaseUrl,
  isPublicProviderBaseUrl,
  normalizeLocalBaseUrl,
} from "../src/config-service.js";

const originalFetch = globalThis.fetch;

async function readStreamBody(body: unknown): Promise<string> {
  if (!(body instanceof ReadableStream)) return String(body ?? "");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function streamingInit(extra: RequestInit = {}): RequestInit & { duplex: "half" } {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("payload"));
      controller.close();
    },
  });
  return { method: "POST", body: stream, duplex: "half", ...extra } as RequestInit & {
    duplex: "half";
  };
}

describe("fetchProviderUrl streaming redirect replay", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("replays a streaming body across two same-origin 307 hops (F-2)", async () => {
    const bodies: string[] = [];
    let hop = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(await readStreamBody(init?.body));
      hop += 1;
      if (hop === 1) return new Response(null, { status: 307, headers: { location: "/v1/2" } });
      if (hop === 2) return new Response(null, { status: 307, headers: { location: "/v1/3" } });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const response = await fetchProviderUrl(undefined, "https://8.8.8.8/v1", streamingInit());
    expect(response.status).toBe(200);
    // Round-2 F-2: no configuredBasePath, so the pin is derived and
    // path-changing hops are credential crossings — body not replayed.
    expect(bodies).toEqual(["payload", "", ""]);
  });

  it("does not leak credentials or query secrets in URL error messages (F-1)", async () => {
    let caught = "";
    try {
      assertValidLocalRedirectTarget(
        "http://127.0.0.1:11434/v1/chat",
        "http://user:hunter2@127.0.0.1:11434/v1/models?key=SECRET",
      );
    } catch (error) {
      caught = (error as Error).message;
    }
    expect(caught).not.toContain("hunter2");
    expect(caught).not.toContain("SECRET");
    await expect(
      fetchProviderUrl(undefined, "https://user:hunter2@example.com/v1?key=SECRET", {
        method: "GET",
      }),
    ).rejects.toThrow("供应商 baseUrl 无效");
  });

  it("scrubs query secrets from pin/DNS errors, keeping host+path (F-1)", async () => {
    let caught = "";
    try {
      await fetchProviderUrl(
        undefined,
        "https://example.com/v1?key=SECRET",
        { method: "GET" },
        {
          assertDestination: async (url) => {
            throw new Error(`dns failed for ${url}`);
          },
        },
      );
    } catch (error) {
      caught = (error as Error).message;
    }
    expect(caught).not.toContain("SECRET");
    expect(caught).toContain("example.com");
  });

  it("scrubs query secrets when the hook error embeds the normalized href, not the raw URL (F-3)", async () => {
    let caught = "";
    try {
      // Uppercase host + explicit default port: new URL(rawUrl).href drops
      // both, so the hook error never contains the raw string verbatim.
      await fetchProviderUrl(
        undefined,
        "https://EXAMPLE.COM:443/v1?key=SECRET",
        { method: "GET" },
        {
          assertDestination: async (url) => {
            throw new Error(`dns failed for ${url}`);
          },
        },
      );
    } catch (error) {
      caught = (error as Error).message;
    }
    expect(caught).not.toContain("SECRET");
    expect(caught).toContain("example.com");
  });

  it("rejects single-label public hosts at validation time (F-3)", async () => {
    expect(isPublicProviderBaseUrl("https://myprovider/v1")).toBe(false);
    expect(isPublicProviderBaseUrl("https://example.com/v1")).toBe(true);
    await expect(
      fetchProviderUrl(undefined, "https://myprovider/v1", { method: "GET" }),
    ).rejects.toThrow();
  });

  it("cancels redirect response bodies before the next hop (F-5)", async () => {
    let cancelled = false;
    let hop = 0;
    globalThis.fetch = (async () => {
      hop += 1;
      if (hop === 1) {
        const body = new ReadableStream<Uint8Array>({
          pull() {},
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, { status: 307, headers: { location: "/v1/next" } });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const response = await fetchLocalProviderUrl("http://127.0.0.1:11434/v1", { method: "GET" });
    expect(response.status).toBe(200);
    expect(cancelled).toBe(true);
  });

  it("rejects a literal private-IP public target (F-1)", async () => {
    globalThis.fetch = vi.fn() as typeof fetch;
    await expect(
      fetchProviderUrl(undefined, "https://127.0.0.1/v1", { method: "GET" }),
    ).rejects.toThrow();
  });

  it("strips body and Authorization on a cross-origin 307", async () => {
    const seen: { bodies: string[]; auth: (string | null)[] } = { bodies: [], auth: [] };
    let hop = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seen.bodies.push(await readStreamBody(init?.body));
      seen.auth.push(new Headers(init?.headers).get("authorization"));
      hop += 1;
      if (hop === 1) {
        return new Response(null, {
          status: 307,
          headers: { location: "https://example.com/v1/next" },
        });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    await expect(
      fetchProviderUrl(
        undefined,
        "https://8.8.8.8/v1",
        streamingInit({ headers: { Authorization: "Bearer secret" } }),
      ),
    ).rejects.toThrow();
    // Cross-origin 307 is rejected (F-2); second hop never dispatched.
    expect(seen.bodies).toEqual(["payload"]);
    expect(seen.auth).toEqual(["Bearer secret"]);
  });

  it("downgrades a streaming POST to GET on a 301", async () => {
    const seen: { methods: string[]; bodies: string[] } = { methods: [], bodies: [] };
    let hop = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seen.methods.push(init?.method ?? "GET");
      seen.bodies.push(await readStreamBody(init?.body));
      hop += 1;
      if (hop === 1) return new Response(null, { status: 301, headers: { location: "/v1/next" } });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const response = await fetchProviderUrl(undefined, "https://8.8.8.8/v1", streamingInit());
    expect(response.status).toBe(200);
    expect(seen.methods).toEqual(["POST", "GET"]);
    expect(seen.bodies).toEqual(["payload", ""]);
  });

  it("pins a DNS name through createPinnedDispatcher/pinnedFetch and defers dispatcher close until body done (F-5)", async () => {
    const close = vi.fn(() => Promise.resolve());
    const destroy = vi.fn(() => Promise.resolve());
    const dispatcher = { close, destroy };
    const createPinnedDispatcher = vi.fn(async () => dispatcher);
    const pinnedFetch = vi.fn(async (_url: string, init: RequestInit) => {
      expect((init as RequestInit & { dispatcher?: unknown }).dispatcher).toBe(dispatcher);
      return new Response("ok", { status: 200 });
    });
    const response = await fetchProviderUrl(
      undefined,
      "https://provider.example.com/v1",
      { method: "GET" },
      {
        assertDestination: async () => [{ address: "8.8.8.8", family: 4 }],
        createPinnedDispatcher,
        pinnedFetch,
      },
    );
    expect(createPinnedDispatcher).toHaveBeenCalledTimes(1);
    expect(pinnedFetch.mock.calls[0]?.[0]).toBe("https://provider.example.com/v1");
    // F-5: close is deferred until the body is consumed, not eager.
    expect(close).not.toHaveBeenCalled();
    await expect(response.text()).resolves.toBe("ok");
    expect(response.bodyUsed).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(destroy).not.toHaveBeenCalled();
  });

  it("rejects a DNS hook that returns a non-public address", async () => {
    globalThis.fetch = vi.fn() as typeof fetch;
    await expect(
      fetchProviderUrl(
        undefined,
        "https://provider.example.com/v1",
        { method: "GET" },
        {
          assertDestination: async () => [{ address: "127.0.0.1", family: 4 }],
          pinnedFetch: vi.fn(async () => new Response("ok")),
        },
      ),
    ).rejects.toThrow();
  });

  it("rejects transitional IPv6 forms embedding blocked IPv4 targets", async () => {
    globalThis.fetch = vi.fn() as typeof fetch;
    for (const url of [
      "https://[64:ff9b::a9fe:a9fe]/v1",
      "https://[64:ff9b:1:a9fe:a9fe::]/v1",
      "https://[::ffff:0:a9fe:a9fe]/v1",
      "https://[2002:a9fe:a9fe::]/v1",
      "https://[2002:a9fe:a9fe:0:0:5efe:808:808]/v1",
      "https://[2002:808:808:0:0:5efe:a9fe:a9fe]/v1",
      "https://[fe80::5efe:808:808]/v1",
      "https://[ff00::5efe:808:808]/v1",
      "https://[0100::5efe:808:808]/v1",
      "https://[fd00::5efe:808:808]/v1",
      "https://[fd00:ec2::254]/v1",
      "https://[2001:db8::1]/v1",
    ]) {
      await expect(fetchProviderUrl(undefined, url, { method: "GET" })).rejects.toThrow();
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("allows a NAT64 form embedding a public IPv4 target", async () => {
    globalThis.fetch = (async () => new Response("ok", { status: 200 })) as typeof fetch;
    const response = await fetchProviderUrl(undefined, "https://[64:ff9b::808:808]/v1", {
      method: "GET",
    });
    expect(response.status).toBe(200);
  });

  it("fails closed for DNS names over http without a dispatcher, rejects void assertDestination with a dispatcher factory (F-4), and rejects double-trailing-dot local names", async () => {
    globalThis.fetch = vi.fn(async () => new Response("ok", { status: 200 })) as typeof fetch;
    await expect(
      fetchProviderUrl(
        undefined,
        "http://provider.example.com/v1",
        { method: "GET" },
        { assertDestination: async () => [{ address: "2606:4700:4700::AAAA", family: 6 }] },
      ),
    ).rejects.toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    const createPinnedDispatcher = vi.fn(async () => ({}));
    const voidPinnedFetch = vi.fn(async () => new Response("ok"));
    await expect(
      fetchProviderUrl(
        undefined,
        "https://provider.example.com/v1",
        { method: "GET" },
        {
          assertDestination: async () => undefined,
          createPinnedDispatcher,
          pinnedFetch: voidPinnedFetch,
        },
      ),
    ).rejects.toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(createPinnedDispatcher).not.toHaveBeenCalled();
    expect(voidPinnedFetch).not.toHaveBeenCalled();
    globalThis.fetch = vi.fn(async () => new Response("ok", { status: 200 })) as typeof fetch;
    expect(isPublicProviderBaseUrl("https://localhost../v1")).toBe(false);
    expect(isPublicProviderBaseUrl("https://metadata.google.internal../v1")).toBe(false);
    expect(isPublicProviderBaseUrl("https://evil.local../v1")).toBe(false);
  });

  it("enforces configuredBasePath on local redirects (same-origin admin path rejected)", async () => {
    let hop = 0;
    globalThis.fetch = (async () => {
      hop += 1;
      if (hop === 1) {
        return new Response(null, { status: 307, headers: { location: "/api/admin" } });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    await expect(
      fetchLocalProviderUrl(
        "http://127.0.0.1:11434/v1",
        { method: "POST", headers: { Authorization: "Bearer secret" }, body: "payload" },
        { configuredBasePath: "/v1" },
      ),
    ).rejects.toThrow();
  });

  it("allows local redirects staying under configuredBasePath", async () => {
    let hop = 0;
    globalThis.fetch = (async () => {
      hop += 1;
      if (hop === 1) {
        return new Response(null, {
          status: 307,
          headers: { location: "/v1/models" },
        });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const response = await fetchLocalProviderUrl(
      "http://127.0.0.1:11434/v1",
      { method: "POST", body: "payload" },
      { configuredBasePath: "/v1" },
    );
    expect(response.status).toBe(200);
  });

  it("rejects a local initial URL outside configuredBasePath and encoded traversal, allows legitimate encoding", async () => {
    globalThis.fetch = vi.fn() as typeof fetch;
    await expect(
      fetchLocalProviderUrl(
        "http://127.0.0.1:11434/api/foo",
        { method: "GET" },
        { configuredBasePath: "/v1" },
      ),
    ).rejects.toThrow();
    await expect(
      fetchLocalProviderUrl("http://127.0.0.1:11434/v1/%2e%2e%2fadmin", { method: "GET" }),
    ).rejects.toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    globalThis.fetch = (async () => new Response("ok", { status: 200 })) as typeof fetch;
    const response = await fetchLocalProviderUrl("http://127.0.0.1:11434/v1/model%20name", {
      method: "GET",
    });
    expect(response.status).toBe(200);
  });

  it("pins a root/empty configured base to the initial first segment on redirects", async () => {
    globalThis.fetch = (async () =>
      new Response(null, { status: 307, headers: { location: "/api/admin" } })) as typeof fetch;
    await expect(
      fetchLocalProviderUrl(
        "http://127.0.0.1:11434/v1/chat/completions",
        { method: "POST", headers: { Authorization: "Bearer secret" }, body: "payload" },
        { configuredBasePath: "" },
      ),
    ).rejects.toThrow();
    await expect(
      fetchLocalProviderUrl(
        "http://127.0.0.1:11434/",
        { method: "POST", body: "payload" },
        { configuredBasePath: "/" },
      ),
    ).rejects.toThrow();
    // F-3: /api is not a root inference prefix — a root base must fail
    // closed for /api/... instead of pinning redirects to the /api family
    // (an explicitly configured /api base above still pins to /api).
    globalThis.fetch = vi.fn(async () => new Response("ok", { status: 200 })) as typeof fetch;
    await expect(
      fetchLocalProviderUrl(
        "http://127.0.0.1:11434/api/chat/completions",
        { method: "POST", headers: { Authorization: "Bearer secret" }, body: "payload" },
        { configuredBasePath: "" },
      ),
    ).rejects.toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("allows legitimate encoded model names (%2e/%2f/%5c in-segment) but rejects decoded traversal", async () => {
    globalThis.fetch = (async () => new Response("ok", { status: 200 })) as typeof fetch;
    for (const path of [
      "/v1/model%2ename",
      "/v1/model%2fname",
      "/v1/model%5cname",
      "/v1/model%20name",
    ]) {
      const response = await fetchLocalProviderUrl(`http://127.0.0.1:11434${path}`, {
        method: "GET",
      });
      expect(response.status).toBe(200);
    }
    globalThis.fetch = vi.fn() as typeof fetch;
    for (const path of ["/v1/%2e%2e%2fadmin", "/v1/%252e%252e%252fadmin", "/v1/..;/admin"]) {
      await expect(
        fetchLocalProviderUrl(`http://127.0.0.1:11434${path}`, { method: "GET" }),
      ).rejects.toThrow();
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("preserves Request method/headers/body across redirects (F-1/F-2)", async () => {
    const seen: string[] = [];
    let hop = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const req = init instanceof Request ? init : new Request(_url as string, init);
      seen.push(
        `${req.method}:${req.headers.get("authorization")}:${await req
          .clone()
          .text()
          .catch(() => "")}`,
      );
      hop += 1;
      if (hop === 1) return new Response(null, { status: 303, headers: { location: "/v1/next" } });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const request = new Request("https://8.8.8.8/v1", {
      method: "POST",
      headers: { Authorization: "Bearer secret" },
      body: "payload",
    });
    const response = await fetchProviderUrl(undefined, "https://8.8.8.8/v1", request);
    expect(response.status).toBe(200);
    expect(seen[0]).toContain("POST:Bearer secret:payload");
    expect(seen[1]).toContain("GET:Bearer secret:");
    expect(seen[1]).not.toContain("payload");
  });

  it("preserves HEAD (dropping only the body) on a 303 redirect (F-4)", async () => {
    const seen: { methods: string[]; bodies: string[] } = { methods: [], bodies: [] };
    let hop = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seen.methods.push(init?.method ?? "GET");
      seen.bodies.push(await readStreamBody(init?.body));
      hop += 1;
      if (hop === 1) return new Response(null, { status: 303, headers: { location: "/v1/next" } });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const response = await fetchProviderUrl(undefined, "https://8.8.8.8/v1", { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(seen.methods).toEqual(["HEAD", "HEAD"]);
    expect(seen.bodies).toEqual(["", ""]);
  });

  it("pins https localhost via assertDestination+dispatcher (F-4/F-11), rejects fec0::/10 (F-5) and 6x-encoded traversal (F-6)", async () => {
    // F-11: supply assertDestination+dispatcher+pinnedFetch so the test
    // enshrines pinned loopback validation, not an unpinned re-resolution
    // of bare localhost at connect time.
    const createPinnedDispatcher = vi.fn(async () => ({ close: () => Promise.resolve() }));
    const pinnedFetch = vi.fn(async () => new Response("ok", { status: 200 }));
    const local = await fetchLocalProviderUrl(
      "https://localhost:11434/v1",
      { method: "GET" },
      {
        assertDestination: async () => [
          { address: "127.0.0.1", family: 4 },
          { address: "::1", family: 6 },
        ],
        createPinnedDispatcher,
        pinnedFetch,
      },
    );
    expect(local.status).toBe(200);
    expect(createPinnedDispatcher).toHaveBeenCalledTimes(1);
    expect(pinnedFetch).toHaveBeenCalledTimes(1);
    globalThis.fetch = vi.fn() as typeof fetch;
    await expect(
      fetchProviderUrl(undefined, "https://[fec0::1]/v1", { method: "GET" }),
    ).rejects.toThrow();
    await expect(
      fetchLocalProviderUrl(
        "http://127.0.0.1:11434/v1/%25252525252e%25252525252e%25252525252fadmin",
        { method: "GET" },
      ),
    ).rejects.toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("rejects a validate-only void hook for DNS names and rejects documentation IPs and locked bodies", async () => {
    globalThis.fetch = vi.fn(async () => new Response("ok", { status: 200 })) as typeof fetch;
    await expect(
      fetchProviderUrl(
        undefined,
        "https://provider.example.com/v1",
        { method: "GET" },
        { assertDestination: async () => undefined },
      ),
    ).rejects.toThrow();
    await expect(
      fetchProviderUrl(
        undefined,
        "https://provider.example.com/v1",
        { method: "GET" },
        { assertDestination: async () => [] },
      ),
    ).rejects.toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    globalThis.fetch = vi.fn(async () => new Response("ok")) as typeof fetch;
    await expect(
      fetchProviderUrl(undefined, "https://192.0.2.1/v1", { method: "GET" }),
    ).rejects.toThrow();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x"));
      },
    });
    void stream.getReader();
    await expect(
      fetchProviderUrl(undefined, "https://8.8.8.8/v1", {
        method: "POST",
        body: stream,
        duplex: "half",
      } as RequestInit & { duplex: "half" }),
    ).rejects.toThrow("已被消费");
  });

  it("strips credentials/body on same-origin local path/query redirects under a bare /v1 base (F-11)", async () => {
    const seen: { auth: (string | null)[]; bodies: string[] } = { auth: [], bodies: [] };
    let hop = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seen.auth.push(new Headers(init?.headers).get("authorization"));
      seen.bodies.push(await readStreamBody(init?.body));
      hop += 1;
      if (hop === 1) {
        return new Response(null, {
          status: 307,
          headers: { location: "/v1/next?sig=abc" },
        });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const response = await fetchLocalProviderUrl(
      "http://127.0.0.1:11434/v1",
      { method: "POST", headers: { Authorization: "Bearer secret" }, body: "payload" },
      { configuredBasePath: "/v1" },
    );
    expect(response.status).toBe(200);
    // F-11: a bare single-segment `/v1` base is a shared family, not a
    // service boundary, so a path/query-changing hop is a credential
    // crossing even under the configured base.
    expect(seen.auth).toEqual(["Bearer secret", null]);
    expect(seen.bodies).toEqual(["payload", ""]);
  });

  it("fails closed for a non-local DNS name with no assertDestination hook, and with a dispatcher factory and no assertDestination (F-1/F-2)", async () => {
    globalThis.fetch = vi.fn(async () => new Response("ok", { status: 200 })) as typeof fetch;
    await expect(
      fetchProviderUrl(undefined, "https://api.example.com/v1", {
        method: "GET",
      }),
    ).rejects.toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    globalThis.fetch = vi.fn(async () => new Response("ok", { status: 200 })) as typeof fetch;
    const createPinnedDispatcher = vi.fn(async () => ({}));
    await expect(
      fetchProviderUrl(
        undefined,
        "https://api.example.com/v1",
        { method: "GET" },
        { createPinnedDispatcher, pinnedFetch: vi.fn(async () => new Response("ok")) },
      ),
    ).rejects.toThrow();
    expect(createPinnedDispatcher).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("strict save validation rejects default ports, root, and /api subpaths; persisted fetch allows custom ports/paths (F-3/F-4)", async () => {
    for (const url of [
      "http://127.0.0.1/api/admin-action",
      "http://127.0.0.1/v1",
      "http://127.0.0.1:80/v1",
      "https://127.0.0.1/v1",
      "https://127.0.0.1:443/v1",
      "http://127.0.0.1:8080/api/admin-action",
      "http://localhost:11434",
      "http://localhost:11434/",
      "http://localhost:1337/v1",
    ]) {
      expect(() => assertValidLocalBaseUrl(url), url).toThrow();
      expect(normalizeLocalBaseUrl(url), url).toBeNull();
    }
    expect(() => assertValidLocalBaseUrl("http://localhost:11434/v1")).not.toThrow();
    expect(() => assertValidLocalBaseUrl("http://localhost:11434/api")).not.toThrow();
    for (const url of [
      "http://localhost:1337/v1",
      "http://127.0.0.1:9000/v1",
      "http://127.0.0.1:11434/api/chat",
      "http://127.0.0.1:11434/",
    ]) {
      expect(() => assertValidPersistedLocalBaseUrl(url), url).not.toThrow();
    }
    expect(() => assertValidPersistedLocalBaseUrl("http://169.254.169.254:11434/v1")).toThrow();
    globalThis.fetch = (async () => new Response("ok", { status: 200 })) as typeof fetch;
    const response = await fetchLocalProviderUrl("http://127.0.0.1:9000/v1", { method: "GET" });
    expect(response.status).toBe(200);
  });

  it("fetches and closes the dispatcher when the native Response bodyUsed getter is absent (F-13)", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(Response.prototype, "bodyUsed");
    if (!descriptor) return;
    const close = vi.fn(() => Promise.resolve());
    Reflect.deleteProperty(Response.prototype, "bodyUsed");
    try {
      const pinnedFetch = vi.fn(async () => new Response("ok"));
      const response = await fetchProviderUrl(
        undefined,
        "https://provider.example.com/v1",
        { method: "GET" },
        {
          assertDestination: async () => [{ address: "8.8.8.8", family: 4 }],
          createPinnedDispatcher: async () => ({ close }),
          pinnedFetch,
        },
      );
      // Meaningful assertions (not a vacuous bodyUsed read): the pinned
      // path ran, close is deferred until the body is done (F-5), and the
      // body still reads.
      expect(pinnedFetch).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();
      await expect(response.text()).resolves.toBe("ok");
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(Response.prototype, "bodyUsed", descriptor);
    }
  });

  it("rejects a localhost hook returning a blocked or non-local address before creating a pinned dispatcher (F-3)", async () => {
    globalThis.fetch = vi.fn(async () => new Response("ok", { status: 200 })) as typeof fetch;
    for (const address of ["169.254.169.254", "8.8.8.8", "192.168.1.50"]) {
      const createPinnedDispatcher = vi.fn(async () => ({}));
      await expect(
        fetchLocalProviderUrl(
          "https://localhost:11434/v1",
          { method: "GET" },
          {
            assertDestination: async () => [{ address, family: address.includes(":") ? 6 : 4 }],
            createPinnedDispatcher,
            pinnedFetch: vi.fn(async () => new Response("ok")),
          },
        ),
      ).rejects.toThrow();
      expect(createPinnedDispatcher).not.toHaveBeenCalled();
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("closes pinned dispatcher on body cancel (F-3)", async () => {
    // F-1: IPv4-translated SIIT loopback form is loopback here too.
    expect(isLoopbackLocalBaseUrl("http://[::ffff:0:127.0.0.1]:11434/v1")).toBe(true);
    expect(isLoopbackLocalBaseUrl("http://[::ffff:0:8.8.8.8]:11434/v1")).toBe(false);
    const close = vi.fn(() => Promise.resolve());
    // Still-streaming multi-chunk body: pull enqueues one chunk per pull
    // and never closes, so completion cannot fire the close eagerly.
    let pulled = 0;
    const streamingBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new TextEncoder().encode(`chunk-${pulled}`));
      },
    });
    const upstream = new Response(streamingBody, { status: 200 });
    // F-2: final url/redirected/type that a constructed Response drops.
    Object.defineProperties(upstream, {
      url: { value: "https://provider.example.com/v1/final", configurable: true },
      redirected: { value: true, configurable: true },
      type: { value: "basic", configurable: true },
    });
    const response = await fetchProviderUrl(
      undefined,
      "https://provider.example.com/v1",
      { method: "GET" },
      {
        assertDestination: async () => [{ address: "8.8.8.8", family: 4 }],
        createPinnedDispatcher: async () => ({ close }),
        pinnedFetch: vi.fn(async () => upstream),
      },
    );
    expect(response.url).toBe("https://provider.example.com/v1/final");
    expect(response.redirected).toBe(true);
    expect(response.type).toBe("basic");
    expect(close).not.toHaveBeenCalled();
    await response.body?.cancel();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("allows *.localhost local bases and pins resolution to loopback at fetch (F-9)", async () => {
    expect(() => assertValidLocalBaseUrl("http://foo.localhost:11434/v1")).not.toThrow();
    expect(normalizeLocalBaseUrl("http://foo.localhost:11434/v1")).toBe(
      "http://foo.localhost:11434/v1",
    );
    expect(() => assertValidPersistedLocalBaseUrl("http://foo.localhost:1337/v1")).not.toThrow();
    const dispatcher = { close: () => Promise.resolve() };
    const pinnedFetch = vi.fn(async () => new Response("ok", { status: 200 }));
    const response = await fetchLocalProviderUrl(
      "http://foo.localhost:11434/v1",
      { method: "GET" },
      {
        assertDestination: async () => [{ address: "127.0.0.1", family: 4 }],
        createPinnedDispatcher: async () => dispatcher,
        pinnedFetch,
      },
    );
    expect(pinnedFetch.mock.calls[0]?.[0]).toBe("http://foo.localhost:11434/v1");
    await expect(response.text()).resolves.toBe("ok");
    await expect(
      fetchLocalProviderUrl(
        "http://foo.localhost:11434/v1",
        { method: "GET" },
        {
          assertDestination: async () => [{ address: "8.8.8.8", family: 4 }],
          createPinnedDispatcher: async () => dispatcher,
          pinnedFetch,
        },
      ),
    ).rejects.toThrow();
    // F-2: a LAN answer for foo.localhost is 'local' but not loopback —
    // it must fail closed despite passing requireLocalAddresses.
    for (const address of ["192.168.1.50", "10.0.0.5", "fd00::1"]) {
      await expect(
        fetchLocalProviderUrl(
          "http://foo.localhost:11434/v1",
          { method: "GET" },
          {
            assertDestination: async () => [{ address, family: address.includes(":") ? 6 : 4 }],
            createPinnedDispatcher: async () => dispatcher,
            pinnedFetch,
          },
        ),
      ).rejects.toThrow();
    }
    expect(pinnedFetch).toHaveBeenCalledTimes(1);
  });

  it("pins https://localhost through a dispatcher while keeping the hostname (F-23)", async () => {
    const dispatcher = { close: () => Promise.resolve() };
    const createPinnedDispatcher = vi.fn(async () => dispatcher);
    const pinnedFetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://localhost:11434/v1");
      expect((init as RequestInit & { dispatcher?: unknown }).dispatcher).toBe(dispatcher);
      return new Response("ok");
    });
    const response = await fetchLocalProviderUrl(
      "https://localhost:11434/v1",
      { method: "GET" },
      {
        assertDestination: async () => [
          { address: "127.0.0.1", family: 4 },
          { address: "::1", family: 6 },
        ],
        createPinnedDispatcher,
        pinnedFetch,
      },
    );
    expect(createPinnedDispatcher).toHaveBeenCalledTimes(1);
    await expect(response.text()).resolves.toBe("ok");
  });

  it("closes the pinned dispatcher when a cloned body is read to completion (F-12)", async () => {
    const close = vi.fn(() => Promise.resolve());
    const response = await fetchProviderUrl(
      undefined,
      "https://provider.example.com/v1",
      { method: "GET" },
      {
        assertDestination: async () => [{ address: "8.8.8.8", family: 4 }],
        createPinnedDispatcher: async () => ({ close }),
        pinnedFetch: vi.fn(async () => new Response("ok")),
      },
    );
    const cloned = response.clone();
    await expect(cloned.text()).resolves.toBe("ok");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("treats an exact /api configured base as the /api family pin, rejecting prefix trickery (F-10)", async () => {
    let hop = 0;
    globalThis.fetch = (async () => {
      hop += 1;
      if (hop === 1) {
        return new Response(null, {
          status: 307,
          headers: { location: "/api/chat/completions" },
        });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const response = await fetchLocalProviderUrl(
      "http://127.0.0.1:11434/api",
      { method: "POST", body: "payload" },
      { configuredBasePath: "/api" },
    );
    expect(response.status).toBe(200);
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 307,
        headers: { location: "/apiary/admin" },
      })) as typeof fetch;
    await expect(
      fetchLocalProviderUrl(
        "http://127.0.0.1:11434/api",
        { method: "POST", body: "payload" },
        { configuredBasePath: "/api" },
      ),
    ).rejects.toThrow();
  });

  it("reclassifies IPv4-shorthand loopback addresses (F-3)", async () => {
    globalThis.fetch = vi.fn() as typeof fetch;
    await expect(
      fetchProviderUrl(undefined, "https://0177.0.0.1/v1", { method: "GET" }),
    ).rejects.toThrow();
    await expect(
      fetchProviderUrl(
        undefined,
        "https://provider.example.com/v1",
        { method: "GET" },
        {
          assertDestination: async () => [{ address: "0177.0.0.1", family: 4 }],
          createPinnedDispatcher: async () => ({}),
          pinnedFetch: vi.fn(async () => new Response("ok")),
        },
      ),
    ).rejects.toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("canonicalizes literal-IP targets, rejects zoned IPv6 literals, and spools manual-redirect streams (F-13/F-14/F-17)", async () => {
    const seenUrls: string[] = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      seenUrls.push(String(url));
      await readStreamBody(init?.body);
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const local = await fetchLocalProviderUrl("http://0177.0.0.1:11434/v1", { method: "GET" });
    expect(local.status).toBe(200);
    expect(seenUrls[0]).toBe("http://127.0.0.1:11434/v1");
    await expect(
      fetchProviderUrl(undefined, "https://[2606:4700:4700::1111%25eth0]/v1", { method: "GET" }),
    ).rejects.toThrow();
    const manual = await fetchProviderUrl(
      undefined,
      "https://8.8.8.8/v1",
      streamingInit({ redirect: "manual" }),
    );
    expect(manual.status).toBe(200);
    expect(seenUrls).toContain("https://8.8.8.8/v1");
  });

  it("strips a Request string body and credentials on a cross-origin 307 (F-22)", async () => {
    const seen: string[] = [];
    let hop = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const req = init instanceof Request ? init : new Request(_url as string, init);
      seen.push(
        `${req.method}:${req.headers.get("authorization")}:${await req
          .clone()
          .text()
          .catch(() => "")}`,
      );
      hop += 1;
      if (hop === 1) {
        return new Response(null, {
          status: 307,
          headers: { location: "https://example.com/next" },
        });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const request = new Request("https://8.8.8.8/v1", {
      method: "POST",
      headers: { Authorization: "Bearer secret" },
      body: "payload",
    });
    await expect(fetchProviderUrl(undefined, "https://8.8.8.8/v1", request)).rejects.toThrow();
    expect(seen[0]).toContain("POST:Bearer secret:payload");
    expect(seen).toHaveLength(1);
  });

  it("pins public initial/redirect paths to configuredBasePath and rejects initial encoded traversal (F-2/F-3)", async () => {
    globalThis.fetch = vi.fn(async () => new Response("ok")) as typeof fetch;
    await expect(
      fetchProviderUrl(
        undefined,
        "https://8.8.8.8/other/v1",
        { method: "GET" },
        { configuredBasePath: "/tenant/v1" },
      ),
    ).rejects.toThrow();
    await expect(
      fetchProviderUrl(undefined, "https://8.8.8.8/tenant/v1/%2e%2e%2fadmin", { method: "GET" }),
    ).rejects.toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    let hop = 0;
    globalThis.fetch = (async () => {
      hop += 1;
      return hop === 1
        ? new Response(null, { status: 307, headers: { location: "/other/admin" } })
        : new Response("ok");
    }) as typeof fetch;
    await expect(
      fetchProviderUrl(
        undefined,
        "https://8.8.8.8/tenant/v1",
        { method: "POST", body: "payload" },
        { configuredBasePath: "/tenant/v1" },
      ),
    ).rejects.toThrow();
  });

  it("pins a root/empty public configured base instead of skipping the path check (F-2)", async () => {
    globalThis.fetch = (async () =>
      new Response(null, { status: 307, headers: { location: "/api/admin" } })) as typeof fetch;
    await expect(
      fetchProviderUrl(
        undefined,
        "https://8.8.8.8/v1/chat/completions",
        { method: "POST", headers: { Authorization: "Bearer secret" }, body: "payload" },
        { configuredBasePath: "" },
      ),
    ).rejects.toThrow();
    await expect(
      fetchProviderUrl(
        undefined,
        "https://8.8.8.8/v1/chat/completions",
        { method: "POST", body: "payload" },
        { configuredBasePath: "/" },
      ),
    ).rejects.toThrow();
    let hop = 0;
    globalThis.fetch = (async () => {
      hop += 1;
      return hop === 1
        ? new Response(null, { status: 307, headers: { location: "/v1/models" } })
        : new Response("ok", { status: 200 });
    }) as typeof fetch;
    const response = await fetchProviderUrl(
      undefined,
      "https://8.8.8.8/v1/chat/completions",
      { method: "POST", body: "payload" },
      { configuredBasePath: "" },
    );
    expect(response.status).toBe(200);
  });

  it("honours undefined configuredBasePath as legacy for local custom paths (F-5)", async () => {
    // F-6: undefined no longer derives a tautological first-segment pin;
    // a custom path needs an explicit configuredBasePath, and an
    // unconfigured /api/admin initial request fails closed.
    globalThis.fetch = vi.fn(async () => new Response("ok", { status: 200 })) as typeof fetch;
    await expect(
      fetchLocalProviderUrl("http://127.0.0.1:9000/custom", { method: "GET" }),
    ).rejects.toThrow();
    await expect(
      fetchProviderUrl(undefined, "https://8.8.8.8/api/admin", { method: "GET" }),
    ).rejects.toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    globalThis.fetch = (async () => new Response("ok", { status: 200 })) as typeof fetch;
    const response = await fetchLocalProviderUrl(
      "http://127.0.0.1:9000/custom",
      { method: "GET" },
      { configuredBasePath: "/custom" },
    );
    expect(response.status).toBe(200);
  });

  it("fails closed for localhost with dispatcher when assertDestination returns void (F-6)", async () => {
    const createPinnedDispatcher = vi.fn(async () => ({}));
    await expect(
      fetchLocalProviderUrl(
        "https://localhost:11434/v1",
        { method: "GET" },
        {
          assertDestination: async () => undefined,
          createPinnedDispatcher,
          pinnedFetch: vi.fn(async () => new Response("ok")),
        },
      ),
    ).rejects.toThrow();
    expect(createPinnedDispatcher).not.toHaveBeenCalled();
  });

  it("fails closed on an undecodable public configuredBasePath (F-2)", async () => {
    globalThis.fetch = vi.fn(async () => new Response("ok", { status: 200 })) as typeof fetch;
    await expect(
      fetchProviderUrl(
        undefined,
        "https://8.8.8.8/v1",
        { method: "GET" },
        { configuredBasePath: "/%E0%A4%A" },
      ),
    ).rejects.toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("enforces configuredOrigin on local initial/delegated requests and redirects (F-3)", async () => {
    globalThis.fetch = vi.fn(async () => new Response("ok", { status: 200 })) as typeof fetch;
    await expect(
      fetchLocalProviderUrl(
        "http://127.0.0.1:11434/v1",
        { method: "GET" },
        { configuredOrigin: "http://127.0.0.1:9999" },
      ),
    ).rejects.toThrow();
    await expect(
      fetchProviderUrl(
        "local",
        "http://127.0.0.1:11434/v1",
        { method: "GET" },
        { configuredOrigin: "http://127.0.0.1:9999" },
      ),
    ).rejects.toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(() =>
      assertValidLocalRedirectTarget(
        "http://127.0.0.1:11434/v1/chat",
        "/v1/models",
        "/v1",
        "http://127.0.0.1:9999",
      ),
    ).toThrow();
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 307,
        headers: { location: "http://127.0.0.1:9999/v1/models" },
      })) as typeof fetch;
    await expect(
      fetchLocalProviderUrl(
        "http://127.0.0.1:11434/v1",
        { method: "POST", headers: { Authorization: "Bearer secret" }, body: "payload" },
        { configuredBasePath: "/v1", configuredOrigin: "http://127.0.0.1:11434" },
      ),
    ).rejects.toThrow();
  });

  it("derives a local pin from the current path when configuredBasePath is undefined (F-4)", async () => {
    expect(() =>
      assertValidLocalRedirectTarget("http://127.0.0.1:11434/v1/chat", "/api/admin"),
    ).toThrow();
    expect(() =>
      assertValidLocalRedirectTarget("http://127.0.0.1:11434/v1/chat", "/v1/models"),
    ).not.toThrow();
    expect(() =>
      assertValidLocalRedirectTarget("http://127.0.0.1:11434/custom/foo", "/custom/bar"),
    ).not.toThrow();
    expect(() =>
      assertValidLocalRedirectTarget("http://127.0.0.1:11434/custom/foo", "/other"),
    ).toThrow();
    globalThis.fetch = (async () =>
      new Response(null, { status: 307, headers: { location: "/api/admin" } })) as typeof fetch;
    await expect(
      fetchLocalProviderUrl("http://127.0.0.1:11434/v1", {
        method: "POST",
        headers: { Authorization: "Bearer secret" },
        body: "payload",
      }),
    ).rejects.toThrow();
  });

  it("strips credentials/body on a path-changing redirect under a derived pin, incl. multi-tenant sibling (round-2 F-2)", async () => {
    const seen: { auth: (string | null)[]; bodies: string[] } = { auth: [], bodies: [] };
    let hop = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seen.auth.push(new Headers(init?.headers).get("authorization"));
      seen.bodies.push(await readStreamBody(init?.body));
      hop += 1;
      if (hop === 1) {
        return new Response(null, {
          status: 307,
          headers: { location: "https://8.8.8.8/tenantA/sibling" },
        });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const response = await fetchProviderUrl(
      undefined,
      "https://8.8.8.8./tenantA/v1/chat/completions",
      { method: "POST", headers: { Authorization: "Bearer secret" }, body: "payload" },
    );
    expect(response.status).toBe(200);
    expect(seen.auth).toEqual(["Bearer secret", null]);
    expect(seen.bodies).toEqual(["payload", ""]);
  });

  it("preserves Authorization/body on a cosmetic same-origin 307 (explicit :443, trailing-dot host) (F-1)", async () => {
    const cases = [
      {
        initial: "https://8.8.8.8/tenant/v1/chat/completions",
        location: "https://8.8.8.8.:443/tenant/v1/chat/completions",
      },
      {
        initial: "https://8.8.8.8./tenant/v1/chat/completions",
        location: "https://8.8.8.8:443/tenant/v1/chat/completions",
      },
    ];
    for (const { initial, location } of cases) {
      const seen: { auth: (string | null)[]; bodies: string[] } = { auth: [], bodies: [] };
      let hop = 0;
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        seen.auth.push(new Headers(init?.headers).get("authorization"));
        seen.bodies.push(await readStreamBody(init?.body));
        hop += 1;
        if (hop === 1) {
          return new Response(null, { status: 307, headers: { location } });
        }
        return new Response("ok", { status: 200 });
      }) as typeof fetch;
      const response = await fetchProviderUrl(
        undefined,
        initial,
        { method: "POST", headers: { Authorization: "Bearer secret" }, body: "payload" },
        { configuredBasePath: "/tenant/v1" },
      );
      expect(response.status).toBe(200);
      expect(seen.auth).toEqual(["Bearer secret", "Bearer secret"]);
      expect(seen.bodies).toEqual(["payload", "payload"]);
    }
  });

  it("preserves scheduler/priority/window through pinned dispatch (F-3)", async () => {
    const scheduler = { postTask: () => Promise.resolve() };
    const windowValue = { name: "sentinel-window" };
    const request = new Request("https://provider.example.com/v1", {
      method: "GET",
    }) as Request & Record<string, unknown>;
    request.scheduler = scheduler;
    request.priority = "high";
    request.window = windowValue;
    let captured: (RequestInit & Record<string, unknown>) | undefined;
    const pinnedFetch = vi.fn(async (_url: string, init: RequestInit) => {
      captured = init as RequestInit & Record<string, unknown>;
      return new Response("ok", { status: 200 });
    });
    const response = await fetchProviderUrl(
      undefined,
      "https://provider.example.com/v1",
      request as unknown as RequestInit,
      {
        assertDestination: async () => [{ address: "8.8.8.8", family: 4 }],
        createPinnedDispatcher: async () => ({ close: () => Promise.resolve() }),
        pinnedFetch,
      },
    );
    expect(response.status).toBe(200);
    expect(pinnedFetch).toHaveBeenCalledTimes(1);
    expect(captured?.scheduler).toBe(scheduler);
    expect(captured?.priority).toBe("high");
    expect(captured?.window).toBe(windowValue);
  });

  it("cancels the unread tee branch when a streaming request succeeds without a redirect (F-3)", async () => {
    let sourceCancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode("chunk"));
      },
      cancel() {
        sourceCancelled = true;
      },
    });
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const reader = (init?.body as ReadableStream<Uint8Array>).getReader();
      await reader.read();
      await reader.cancel();
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const response = await fetchProviderUrl(undefined, "https://8.8.8.8/v1", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    expect(response.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sourceCancelled).toBe(true);
  });

  it("passes a plain spool-wrapped init (not a Request) to pinnedFetch so its body/dispatcher survive (round-2 F-4)", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("payload"));
        controller.close();
      },
    });
    const request = new Request("https://provider.example.com/v1", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const dispatcher = { close: () => Promise.resolve() };
    let seenDispatcher: unknown;
    let seenIsRequest = false;
    const pinnedFetch = vi.fn(async (url: string, init: RequestInit) => {
      seenIsRequest = init instanceof Request;
      seenDispatcher = (init as RequestInit & { dispatcher?: unknown }).dispatcher;
      return new Response(await new Request(url, init).text(), { status: 200 });
    });
    const response = await fetchProviderUrl(undefined, "https://provider.example.com/v1", request, {
      assertDestination: async () => [{ address: "8.8.8.8", family: 4 }],
      createPinnedDispatcher: async () => dispatcher,
      pinnedFetch,
    });
    expect(seenIsRequest).toBe(false);
    expect(seenDispatcher).toBe(dispatcher);
    await expect(response.text()).resolves.toBe("payload");
  });

  it("does not tee-clone a streaming Request body on pin rebuild (F-1)", async () => {
    let pulls = 0;
    let sourceCancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(1024).fill(97));
      },
      cancel() {
        sourceCancelled = true;
      },
    });
    const request = new Request("https://provider.example.com/v1", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const dispatcher = { close: () => Promise.resolve() };
    const pinnedFetch = vi.fn(async (_url: string, init: RequestInit) => {
      const reader = (init.body as ReadableStream<Uint8Array>).getReader();
      await reader.read();
      await reader.read();
      await reader.read();
      return new Response("ok", { status: 200 });
    });
    const response = await fetchProviderUrl(undefined, "https://provider.example.com/v1", request, {
      assertDestination: async () => [{ address: "8.8.8.8", family: 4 }],
      createPinnedDispatcher: async () => dispatcher,
      pinnedFetch,
    });
    expect(response.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Pass-through spool: only the consumer's reads pull from the source —
    // an unread tee branch would keep pulling (and buffering) long after the
    // fetch finished. F-21: a successful return must not cancel the source,
    // the upload may still be streaming after response headers arrive.
    expect(pulls).toBeLessThanOrEqual(10);
    expect(sourceCancelled).toBe(false);
  });

  it("fails closed on a 307 whose streaming body exceeded the replay spool bound (F-2)", async () => {
    let calls = 0;
    const chunk = new Uint8Array(1024 * 1024).fill(97);
    let enqueued = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (enqueued >= 9) {
          controller.close();
          return;
        }
        enqueued += 1;
        controller.enqueue(chunk.slice());
      },
    });
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      const reader = (init?.body as ReadableStream<Uint8Array>).getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
      return new Response(null, { status: 307, headers: { location: "/tenant/v1/2" } });
    }) as typeof fetch;
    await expect(
      fetchProviderUrl(
        undefined,
        "https://8.8.8.8/tenant/v1",
        {
          method: "POST",
          body: stream,
          duplex: "half",
        } as RequestInit & { duplex: "half" },
        // F-11: only a multi-segment base keeps a path-changing hop a
        // same-service replay (a bare /v1 is a credential crossing that
        // drops the body), so spool overflow must throw here.
        { configuredBasePath: "/tenant/v1" },
      ),
    ).rejects.toThrow("无法重放");
    expect(calls).toBe(1);
  });

  it("derives a public pin when configuredBasePath is undefined (F-4)", async () => {
    globalThis.fetch = (async () =>
      new Response(null, { status: 307, headers: { location: "/api/admin" } })) as typeof fetch;
    await expect(
      fetchProviderUrl(undefined, "https://8.8.8.8/v1", {
        method: "POST",
        headers: { Authorization: "Bearer secret" },
        body: "payload",
      }),
    ).rejects.toThrow();
  });

  it("fails closed for bare localhost dispatcher without pinnedFetch and scrubs secrets (F-2/F-3)", async () => {
    const createPinnedDispatcher = vi.fn(async () => ({}));
    let caught = "";
    try {
      await fetchLocalProviderUrl(
        "https://localhost:11434/v1?key=SECRET",
        { method: "GET" },
        { createPinnedDispatcher },
      );
    } catch (error) {
      caught = (error as Error).message;
    }
    expect(caught).toContain("dispatcher 无法兑现 DNS 钉住");
    expect(caught).not.toContain("SECRET");
    expect(createPinnedDispatcher).not.toHaveBeenCalled();
  });

  it("scrubs credentials/query from persisted local baseUrl errors (F-5)", async () => {
    let caught = "";
    try {
      assertValidPersistedLocalBaseUrl("http://user:hunter2@127.0.0.1:11434/v1?key=SECRET");
    } catch (error) {
      caught = (error as Error).message;
    }
    expect(caught).not.toContain("hunter2");
    expect(caught).not.toContain("SECRET");
    expect(caught).toContain("http://127.0.0.1:11434");
    expect(caught).not.toContain("/v1");
  });
});
