import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates } from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createNetworkProxyFetch,
  registerPinnedDispatcherAddresses,
} from "../src/network/proxy-fetch.js";
import { loadTlsCaBundle } from "../src/network/http-config.js";

const PINNED_ADDRESS = "93.184.216.34";

describe("network proxy fetch DNS pin", () => {
  let proxy: http.Server;
  let proxyUrl: string;
  const connectTargets: string[] = [];

  beforeEach(async () => {
    connectTargets.length = 0;
    proxy = http.createServer((_request, response) => {
      response.writeHead(502).end();
    });
    proxy.on("connect", (request: http.IncomingMessage, socket) => {
      connectTargets.push(request.url ?? "");
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    });
    const listening = Promise.withResolvers<void>();
    proxy.listen(0, "127.0.0.1", listening.resolve);
    await listening.promise;
    proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    proxy.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    proxy.close(() => closed.resolve());
    await closed.promise;
  });

  it("tunnels a pinned https request through the proxy to the validated address", async () => {
    const directFetch = vi.fn<typeof globalThis.fetch>();
    const fetch = createNetworkProxyFetch({ env: {}, fetch: directFetch, httpProxy: proxyUrl });
    const dispatcher = {};
    registerPinnedDispatcherAddresses(dispatcher, [{ address: PINNED_ADDRESS, family: 4 }]);

    await fetch("https://provider.example.com/v1/chat", {
      dispatcher,
    } as RequestInit).catch(() => undefined);

    // 修复前代理按域名重新解析（CONNECT provider.example.com:443），钉住的校验地址被丢弃。
    expect(connectTargets).toEqual([`${PINNED_ADDRESS}:443`]);
    expect(directFetch).not.toHaveBeenCalled();
  });

  it("fails closed when the pinned addresses are unknown to the proxy path", async () => {
    const fetch = createNetworkProxyFetch({ env: {}, fetch: vi.fn(), httpProxy: proxyUrl });

    await expect(
      fetch("https://provider.example.com/v1/chat", { dispatcher: {} } as RequestInit),
    ).rejects.toThrow("代理无法兑现供应商请求 DNS 钉住");
    expect(connectTargets).toEqual([]);
  });

  it("fails closed for a pinned plain-http request an http proxy would resolve", async () => {
    const fetch = createNetworkProxyFetch({ env: {}, fetch: vi.fn(), httpProxy: proxyUrl });
    const dispatcher = {};
    registerPinnedDispatcherAddresses(dispatcher, [{ address: PINNED_ADDRESS, family: 4 }]);

    await expect(
      fetch("http://provider.example.com/v1/chat", { dispatcher } as RequestInit),
    ).rejects.toThrow("代理无法兑现供应商请求 DNS 钉住");
  });

  it.each([
    "http://localhost:11434/v1",
    "http://model.localhost/v1",
    "http://127.0.0.2:11434/v1",
    "http://[::1]:11434/v1",
    "https://localhost:11434/v1",
  ])("connects directly to loopback %s despite a proxy", async (url) => {
    const directFetch = vi.fn<typeof globalThis.fetch>(async () => new Response("direct"));
    const fetch = createNetworkProxyFetch({ env: {}, fetch: directFetch, httpProxy: proxyUrl });
    const init = { dispatcher: {} } as RequestInit;

    await expect((await fetch(url, init)).text()).resolves.toBe("direct");
    expect(directFetch).toHaveBeenCalledWith(url, init);
    expect(connectTargets).toEqual([]);
  });

  it("connects directly to a declared local provider origin", async () => {
    const directFetch = vi.fn<typeof globalThis.fetch>(async () => new Response("direct"));
    const fetch = createNetworkProxyFetch({
      directOrigin: "http://192.168.1.20:11434",
      env: {},
      fetch: directFetch,
      httpProxy: proxyUrl,
    });

    await expect((await fetch("http://192.168.1.20:11434/v1/chat")).text()).resolves.toBe("direct");
  });

  it("prefers a validated IPv4 address for the proxy tunnel", async () => {
    const fetch = createNetworkProxyFetch({ env: {}, fetch: vi.fn(), httpProxy: proxyUrl });
    const dispatcher = {};
    registerPinnedDispatcherAddresses(dispatcher, [
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
      { address: PINNED_ADDRESS, family: 4 },
    ]);

    await fetch("https://provider.example.com/v1/chat", {
      dispatcher,
    } as RequestInit).catch(() => undefined);

    expect(connectTargets).toEqual([`${PINNED_ADDRESS}:443`]);
  });

  it.each(["http://provider.example.com/v1", "https://provider.example.com/v1"])(
    "fails closed for pinned %s through a PAC proxy",
    async (url) => {
      const fetch = createNetworkProxyFetch({
        env: {},
        fetch: vi.fn(),
        httpProxy: `pac+${proxyUrl}/proxy.pac`,
      });
      const dispatcher = {};
      registerPinnedDispatcherAddresses(dispatcher, [{ address: PINNED_ADDRESS, family: 4 }]);

      await expect(fetch(url, { dispatcher } as RequestInit)).rejects.toThrow(
        "代理无法兑现供应商请求 DNS 钉住",
      );
    },
  );

  it("appends a custom CA to the default roots", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kanbanos-ca-bundle-"));
    try {
      const caCertFile = join(directory, "ca.pem");
      await writeFile(caCertFile, "custom-ca", "utf8");
      const bundle = loadTlsCaBundle({ caCertFile });

      expect(bundle).toHaveLength(getCACertificates("default").length + 1);
      expect(String(bundle?.at(-1))).toBe("custom-ca");
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("reaches an IPv6-literal server when a custom CA is configured", async () => {
    const server = http.createServer((_request, response) => response.end("ok"));
    const listening = Promise.withResolvers<void>();
    server.listen(0, "::1", listening.resolve);
    await listening.promise;
    const directory = await mkdtemp(join(tmpdir(), "kanbanos-ca-v6-"));
    try {
      const caCertFile = join(directory, "ca.pem");
      await writeFile(caCertFile, "custom-ca", "utf8");
      const fetch = createNetworkProxyFetch({ env: {}, fetch: vi.fn(), caCertFile });
      const { port } = server.address() as AddressInfo;

      const response = await fetch(`http://[::1]:${port}/v1`);

      expect(await response.text()).toBe("ok");
    } finally {
      server.closeAllConnections();
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
      await rm(directory, { force: true, recursive: true });
    }
  });
});
