import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  createMuseBridgePort,
  KANBANOS_MUSE_BRIDGE_URL_ENV,
  MUSE_BRIDGE_ENDPOINT_KEY,
  MUSE_BRIDGE_TOKEN_KEY,
  MUSE_BRIDGE_VERIFIED_AT_KEY,
  type MuseBridgeCredentialStore,
  type MuseBridgeFetch,
  type MuseBridgeWebSocketCtor,
} from "../src/muse-bridge-port.js";
import {
  connectMuseBridge,
  disconnectMuseBridge,
  getMuseBridgeStatus,
  verifyMuseBridge,
} from "../src/kanbanos-protocol/muse-bridge.js";
import type { KanbanOSProtocolAgentServerContext } from "../src/kanbanos-protocol/server-types.js";

function createMemoryStore(): MuseBridgeCredentialStore & { entries: Record<string, string | null> } {
  const entries: Record<string, string | null> = {};
  return {
    entries,
    async loadMany(keys) {
      const out: Record<string, string | null> = {};
      for (const key of keys) out[key] = entries[key] ?? null;
      return out;
    },
    async updateMany(next) {
      for (const [key, value] of Object.entries(next)) entries[key] = value;
    },
  };
}

const endpoint = "https://muse.tailnet.test/bridge";
const token = "muse-bridge-token-xyz";

function recordingFetch(handler: (url: string, init?: RequestInit) => Promise<Response>) {
  const calls: Array<{ url: string; method?: string; auth?: string }> = [];
  const fetchFn: MuseBridgeFetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    calls.push({ url, method: init?.method, auth: headers.get("authorization") ?? undefined });
    return handler(url, init);
  };
  return { calls, fetchFn };
}

function fakeGatewaySocket(mode: "ok" | "mismatch") {
  const instances: Array<{ url: string; sent: string[] }> = [];
  class FakeWebSocket {
    readonly sent: string[] = [];
    readonly #listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
    constructor(readonly url: string) {
      instances.push(this);
      queueMicrotask(() =>
        this.emit("message", {
          data: JSON.stringify({
            type: "event",
            event: "connect.challenge",
            payload: { nonce: "nonce-1", ts: 1 },
          }),
        }),
      );
    }
    addEventListener(type: string, listener: (event: { data?: unknown }) => void) {
      const list = this.#listeners.get(type) ?? [];
      list.push(listener);
      this.#listeners.set(type, list);
    }
    send(data: string) {
      this.sent.push(data);
      const req = JSON.parse(data) as { id: string };
      queueMicrotask(() =>
        this.emit("message", {
          data: JSON.stringify(
            mode === "ok"
              ? { type: "res", id: req.id, ok: true, payload: { type: "hello-ok", protocol: 4 } }
              : {
                  type: "res",
                  id: req.id,
                  ok: false,
                  error: { code: "INVALID_REQUEST", details: { code: "AUTH_TOKEN_MISMATCH" } },
                },
          ),
        }),
      );
    }
    close() {}
    emit(type: string, event: { data?: unknown }) {
      for (const listener of this.#listeners.get(type) ?? []) listener(event);
    }
  }
  return { ctor: FakeWebSocket as unknown as MuseBridgeWebSocketCtor, instances };
}

function contextWith(port: ReturnType<typeof createMuseBridgePort>) {
  return { museBridge: port } as unknown as KanbanOSProtocolAgentServerContext;
}

describe("muse bridge port", () => {
  it("reports not_configured without endpoint, and invalid_endpoint for non-http or credential URLs", async () => {
    const store = createMemoryStore();
    const port = createMuseBridgePort({ store, env: {} });
    await expect(port.connect({ token })).resolves.toEqual({
      ok: false,
      reason: "not_configured",
    });
    for (const bad of [
      "ftp://muse.test/bridge",
      "not a url",
      "https://user:pass@muse.test/bridge",
      // 非回环明文端点会让 Bearer token 明文外发，必须在发请求前拒绝。
      "http://muse.test/bridge",
      "ws://muse.test/bridge",
      // 仅以 "127." 开头的主机名是攻击者可控的远端 DNS 名（如 127.evil.com），不是回环 IPv4。
      "http://127.evil.com/bridge",
      "http://127.0.0.1.evil.com/bridge",
      "ws://127.evil.com/bridge",
    ]) {
      await expect(port.connect({ token, endpoint: bad })).resolves.toEqual({
        ok: false,
        reason: "invalid_endpoint",
      });
    }
  });

  it("actively verifies the token with a bearer GET, then persists and reports connected", async () => {
    const store = createMemoryStore();
    const { calls, fetchFn } = recordingFetch(async () => new Response("{}", { status: 200 }));
    const onConnected: string[] = [];
    const port = createMuseBridgePort({
      store,
      env: { [KANBANOS_MUSE_BRIDGE_URL_ENV]: endpoint },
      fetchFn,
      now: () => Date.parse("2026-12-20T20:00:00.000Z"),
      onConnected: (value) => {
        onConnected.push(value);
      },
    });
    await expect(port.connect({ token })).resolves.toEqual({
      ok: true,
      status: {
        connected: true,
        endpoint,
        verifiedAt: "2026-12-20T20:00:00.000Z",
      },
    });
    expect(calls).toEqual([{ url: endpoint, method: "GET", auth: `Bearer ${token}` }]);
    expect(store.entries[MUSE_BRIDGE_TOKEN_KEY]).toBe(token);
    expect(store.entries[MUSE_BRIDGE_ENDPOINT_KEY]).toBe(endpoint);
    expect(store.entries[MUSE_BRIDGE_VERIFIED_AT_KEY]).toBe("2026-12-20T20:00:00.000Z");
    expect(onConnected).toEqual([token]);
    const status = await port.status();
    expect(status).toEqual({
      connected: true,
      endpoint,
      verifiedAt: "2026-12-20T20:00:00.000Z",
    });
    expect(JSON.stringify(status)).not.toContain(token);
  });

  it("trims surrounding whitespace from the supplied token before probing and persisting", async () => {
    const store = createMemoryStore();
    const { calls, fetchFn } = recordingFetch(async () => new Response("{}", { status: 200 }));
    const onConnected: string[] = [];
    const port = createMuseBridgePort({
      store,
      env: { [KANBANOS_MUSE_BRIDGE_URL_ENV]: endpoint },
      fetchFn,
      now: () => Date.parse("2026-12-20T20:00:00.000Z"),
      onConnected: (value) => {
        onConnected.push(value);
      },
    });
    await expect(port.connect({ token: "  good-token  " })).resolves.toEqual({
      ok: true,
      status: {
        connected: true,
        endpoint,
        verifiedAt: "2026-12-20T20:00:00.000Z",
      },
    });
    expect(calls).toEqual([{ url: endpoint, method: "GET", auth: "Bearer good-token" }]);
    expect(store.entries[MUSE_BRIDGE_TOKEN_KEY]).toBe("good-token");
    expect(onConnected).toEqual(["good-token"]);
  });

  it("verifies wss endpoints via the gateway connect handshake and persists on hello-ok", async () => {
    const store = createMemoryStore();
    const { ctor, instances } = fakeGatewaySocket("ok");
    const port = createMuseBridgePort({ store, env: {}, webSocketCtor: ctor });
    await expect(
      port.connect({ token, endpoint: "wss://gateway.test/bridge/v1" }),
    ).resolves.toEqual({
      ok: true,
      status: { connected: true, endpoint: "wss://gateway.test/bridge/v1", verifiedAt: expect.any(String) },
    });
    expect(instances).toHaveLength(1);
    const sent = JSON.parse(instances[0].sent[0]) as {
      method: string;
      params: { auth: { token: string }; minProtocol: number; maxProtocol: number };
    };
    expect(sent.method).toBe("connect");
    expect(sent.params.auth.token).toBe(token);
    expect(sent.params.minProtocol).toBeLessThanOrEqual(sent.params.maxProtocol);
    expect(store.entries[MUSE_BRIDGE_TOKEN_KEY]).toBe(token);
  });

  it("maps gateway AUTH_TOKEN_MISMATCH on wss endpoints to token_rejected without persisting", async () => {
    const store = createMemoryStore();
    const { ctor } = fakeGatewaySocket("mismatch");
    const port = createMuseBridgePort({ store, env: {}, webSocketCtor: ctor });
    await expect(
      port.connect({ token, endpoint: "wss://gateway.test/bridge/v1" }),
    ).resolves.toEqual({ ok: false, reason: "token_rejected", detail: "AUTH_TOKEN_MISMATCH" });
    expect(store.entries[MUSE_BRIDGE_TOKEN_KEY]).toBeUndefined();
  });

  it("maps 401/403 to token_rejected, other statuses to unexpected_response, and failures do not persist", async () => {
    for (const [status, reason] of [
      [401, "token_rejected"],
      [403, "token_rejected"],
      [500, "unexpected_response"],
    ] as const) {
      const store = createMemoryStore();
      const { fetchFn } = recordingFetch(async () => new Response("nope", { status }));
      const port = createMuseBridgePort({ store, env: { [KANBANOS_MUSE_BRIDGE_URL_ENV]: endpoint }, fetchFn });
      const result = await port.connect({ token });
      expect(result).toEqual({ ok: false, reason, detail: `HTTP ${status}` });
      expect(JSON.stringify(result)).not.toContain(token);
      expect(store.entries[MUSE_BRIDGE_TOKEN_KEY]).toBeUndefined();
      await expect(port.status()).resolves.toEqual({ connected: false, endpoint });
    }
  });

  it("maps network errors to unreachable and aborted requests to timeout", async () => {
    const store = createMemoryStore();
    const unreachablePort = createMuseBridgePort({
      store,
      env: { [KANBANOS_MUSE_BRIDGE_URL_ENV]: endpoint },
      fetchFn: async () => {
        throw new Error("network down");
      },
    });
    await expect(unreachablePort.connect({ token })).resolves.toEqual({
      ok: false,
      reason: "unreachable",
    });

    const timeoutPort = createMuseBridgePort({
      store,
      env: { [KANBANOS_MUSE_BRIDGE_URL_ENV]: endpoint },
      verifyTimeoutMs: 5,
      fetchFn: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    await expect(timeoutPort.connect({ token })).resolves.toEqual({ ok: false, reason: "timeout" });
  });

  it("verify re-probes with the saved token, clears it on token_rejected, and keeps state on network failure", async () => {
    const store = createMemoryStore();
    store.entries[MUSE_BRIDGE_TOKEN_KEY] = token;
    store.entries[MUSE_BRIDGE_ENDPOINT_KEY] = endpoint;
    store.entries[MUSE_BRIDGE_VERIFIED_AT_KEY] = "2026-12-20T19:00:00.000Z";
    let mode: "ok" | "rejected" | "down" = "ok";
    const { calls, fetchFn } = recordingFetch(async () => {
      if (mode === "ok") return new Response("{}", { status: 200 });
      if (mode === "rejected") return new Response("no", { status: 401 });
      throw new Error("network down");
    });
    const port = createMuseBridgePort({
      store,
      fetchFn,
      now: () => Date.parse("2026-12-20T20:30:00.000Z"),
    });
    await expect(port.verify()).resolves.toEqual({
      ok: true,
      status: { connected: true, endpoint, verifiedAt: "2026-12-20T20:30:00.000Z" },
    });
    expect(calls[0]).toEqual({ url: endpoint, method: "GET", auth: `Bearer ${token}` });

    mode = "down";
    await expect(port.verify()).resolves.toEqual({ ok: false, reason: "unreachable" });
    expect(store.entries[MUSE_BRIDGE_TOKEN_KEY]).toBe(token);
    expect(store.entries[MUSE_BRIDGE_VERIFIED_AT_KEY]).toBe("2026-12-20T20:30:00.000Z");

    mode = "rejected";
    await expect(port.verify()).resolves.toEqual({
      ok: false,
      reason: "token_rejected",
      detail: "HTTP 401",
    });
    expect(store.entries[MUSE_BRIDGE_TOKEN_KEY]).toBeNull();
    expect(store.entries[MUSE_BRIDGE_VERIFIED_AT_KEY]).toBeNull();
    await expect(port.status()).resolves.toEqual({ connected: false, endpoint });
  });

  it("verify without a saved token returns not_connected", async () => {
    const port = createMuseBridgePort({ store: createMemoryStore(), env: {} });
    await expect(port.verify()).resolves.toEqual({ ok: false, reason: "not_connected" });
  });

  it("disconnect clears token, endpoint override and verification time", async () => {
    const store = createMemoryStore();
    const { fetchFn } = recordingFetch(async () => new Response("{}", { status: 200 }));
    const port = createMuseBridgePort({ store, env: {}, fetchFn });
    await port.connect({ token, endpoint });
    await expect(port.disconnect()).resolves.toEqual({ connected: false });
    expect(store.entries[MUSE_BRIDGE_TOKEN_KEY]).toBeNull();
    expect(store.entries[MUSE_BRIDGE_ENDPOINT_KEY]).toBeNull();
    expect(store.entries[MUSE_BRIDGE_VERIFIED_AT_KEY]).toBeNull();
  });

  it("protocol handlers validate params/results and reject when the port is absent", async () => {
    const store = createMemoryStore();
    const { fetchFn } = recordingFetch(async () => new Response("{}", { status: 200 }));
    const port = createMuseBridgePort({ store, env: { [KANBANOS_MUSE_BRIDGE_URL_ENV]: endpoint }, fetchFn });
    const context = contextWith(port);
    await expect(getMuseBridgeStatus(context, {})).resolves.toEqual({
      connected: false,
      endpoint,
    });
    await expect(connectMuseBridge(context, { token })).resolves.toMatchObject({ ok: true });
    await expect(verifyMuseBridge(context, {})).resolves.toMatchObject({ ok: true });
    await expect(disconnectMuseBridge(context, {})).resolves.toEqual({
      connected: false,
      endpoint,
    });
    await expect(connectMuseBridge({} as KanbanOSProtocolAgentServerContext, { token })).rejects.toThrow(
      /not configured/,
    );
  });

  it("sends the WebSocket probe through the configured network proxy", async () => {
    const connects: string[] = [];
    const proxy = createServer();
    proxy.on("connect", (request, socket) => {
      connects.push(request.url ?? "");
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    try {
      const port = createMuseBridgePort({
        store: createMemoryStore(),
        env: {},
        network: { httpProxy: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` },
      });
      await expect(
        port.connect({ token, endpoint: "wss://muse.tailnet.test:8443/bridge/v1" }),
      ).resolves.toEqual({ ok: false, reason: "unreachable" });
      expect(connects).toEqual(["muse.tailnet.test:8443"]);
    } finally {
      proxy.close();
    }
  });
});
