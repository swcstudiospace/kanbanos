import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchProviderUrl } from "../src/config-service.js";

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
      if (hop === 1) return new Response(null, { status: 307, headers: { location: "/2" } });
      if (hop === 2) return new Response(null, { status: 307, headers: { location: "/3" } });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("payload"));
        controller.close();
      },
    });
    const response = await fetchProviderUrl(undefined, "https://8.8.8.8/v1", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    expect(response.status).toBe(200);
    expect(bodies).toEqual(["payload", "payload", "payload"]);
  });

  it("rejects a literal private-IP public target (F-1)", async () => {
    globalThis.fetch = vi.fn() as typeof fetch;
    await expect(
      fetchProviderUrl(undefined, "https://127.0.0.1/v1", { method: "GET" }),
    ).rejects.toThrow();
  });
});
