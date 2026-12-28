import { createServer, request, type Server } from "node:http";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { createNodeNetworkCapture, withoutNetworkCapture } from "@kanbanos/shared/node";
import type { NetworkCaptureBatch } from "@kanbanos/shared";
import { createNetworkProxyFetch } from "../src/network/proxy-fetch.js";
import { createMcpTransportFetch } from "../src/mcp/network.js";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

it("CLI 原有 proxy/noProxy 路由与响应不变，目标只记一条，MCP 直连和代理均排除", async () => {
  const upstream = createServer((_req, res) => res.end("unchanged"));
  const target = await listen(upstream);
  let forwarded = 0;
  const proxy = createServer((req, res) =>
    withoutNetworkCapture(() => {
      forwarded++;
      const forwardUrl = req.url!.replace("upstream.example", "127.0.0.1");
      const outgoing = request(forwardUrl, { method: req.method }, (response) => response.pipe(res));
      outgoing.on("error", () => res.destroy());
      req.pipe(outgoing);
    }),
  );
  const httpProxy = await listen(proxy);
  // loopback 默认直连；F-8 显式 opt-in 后可经代理。MCP 经代理用占位域名由测试代理转回本地上游。
  const proxied = target.replace("127.0.0.1", "upstream.example");
  const original = globalThis.fetch;
  const batches: NetworkCaptureBatch[] = [];
  const capture = createNodeNetworkCapture("cli", (batch) => batches.push(batch));
  capture.setCaptureId("cli-proxy");
  try {
    const proxyFetch = createNetworkProxyFetch({ env: {}, httpProxy, proxyLoopback: true });
    expect(await (await proxyFetch(`${target}/proxy?key=secret`)).text()).toBe("unchanged");
    expect(forwarded).toBe(1);
    const bypass = createNetworkProxyFetch({ env: {}, httpProxy, noProxy: "127.0.0.1" });
    expect(await (await bypass(`${target}/bypass`)).text()).toBe("unchanged");
    expect(forwarded).toBe(1);
    await (await createMcpTransportFetch({ env: {} })(`${target}/mcp-direct`)).text();
    await (
      await createMcpTransportFetch({ env: {}, network: { httpProxy } })(`${proxied}/mcp-proxy`)
    ).text();
    expect(forwarded).toBe(2);
    await vi.waitFor(() => expect(batches.flatMap((batch) => batch.records)).toHaveLength(2));
    const records = batches.flatMap((batch) => batch.records);
    expect(records.map((record) => record.url)).toEqual([
      `${target}/proxy?key=%5Bredacted%5D`,
      `${target}/bypass`,
    ]);
    expect(globalThis.fetch).toBe(original);
  } finally {
    capture.setCaptureId(null);
    await close(proxy);
    await close(upstream);
  }
});
