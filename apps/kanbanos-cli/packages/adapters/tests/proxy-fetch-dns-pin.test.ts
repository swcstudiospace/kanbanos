import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createNetworkProxyFetch,
  registerPinnedDispatcherAddresses,
} from "../src/network/proxy-fetch.js";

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
});
