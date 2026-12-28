import { request } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import { loadPeerPidLookup } from "../src/peer-credentials.js";
import { createSubstrateProxy, type SubstrateProxyGrant } from "../src/substrate-proxy.js";
import { bearerSeen, call, cleanups, keys, substrate } from "./substrate-stubs.js";

async function proxyFor(
  upstreamUrl: string,
  grants: Record<string, SubstrateProxyGrant>,
  peerPid = process.pid,
) {
  const failures: string[] = [];
  const proxy = await createSubstrateProxy({
    upstreamUrl,
    lookup: (id) => grants[id],
    peerPid: () => peerPid,
    processStartTime: async () => "t0",
    onAttestationFailure: (_id, kind) => failures.push(kind),
    onCredentialRejected: () => failures.push("rejected"),
  });
  cleanups.push(() => proxy.close());
  return { proxy, failures };
}

const grant = (secret: string, fingerprint: string): SubstrateProxyGrant => ({
  secret,
  fingerprint,
  token: "substrate-token",
  peer: { pid: process.pid, startTime: "t0" },
});

describe.skipIf(process.platform === "win32")("Main Substrate MCP proxy", () => {
  it("attests, then replaces the proxy secret with the bearer", async () => {
    const { privateKey, fingerprint } = keys();
    const upstream = await substrate(privateKey);
    const { proxy } = await proxyFor(upstream.url, { a: grant("secret-a", fingerprint) });

    expect(await call(proxy.socketPath, "a", "secret-a")).toBe(200);
    expect(bearerSeen(upstream.seen)).toEqual(["Bearer substrate-token"]);
  });

  it.each([
    ["a squatter without a proof", undefined, {}],
    ["a signer whose key is not pinned", keys().privateKey, {}],
  ] as const)("never sends the bearer to %s", async (_name, signer, options) => {
    const upstream = await substrate(signer, options);
    const { proxy, failures } = await proxyFor(upstream.url, {
      a: grant("secret-a", keys().fingerprint),
    });

    expect(await call(proxy.socketPath, "a", "secret-a")).toBe(503);
    expect(bearerSeen(upstream.seen)).toEqual([]);
    expect(failures).toEqual(["server-unverified"]);
  });

  it("never re-dials with the bearer when 7410 closes the attested connection", async () => {
    const { privateKey, fingerprint } = keys();
    const upstream = await substrate(privateKey, { closeOnChallenge: true });
    const { proxy, failures } = await proxyFor(upstream.url, {
      a: grant("secret-a", fingerprint),
    });

    expect(await call(proxy.socketPath, "a", "secret-a")).toBe(503);
    expect(bearerSeen(upstream.seen)).toEqual([]);
    expect(failures).toEqual(["server-unverified"]);
  });

  it("does not blame 7410 for a call the caller aborts during attestation", async () => {
    const { privateKey, fingerprint } = keys();
    const upstream = await substrate(privateKey, { challengeDelayMs: 300 });
    const { proxy, failures } = await proxyFor(upstream.url, {
      a: grant("secret-a", fingerprint),
    });
    const aborted = request({
      socketPath: proxy.socketPath,
      path: "/substrate-mcp/a",
      method: "POST",
      headers: { authorization: "Bearer secret-a" },
    });
    aborted.on("error", () => {});
    aborted.end("{}");
    await expect.poll(() => upstream.seen.length).toBe(1);
    aborted.destroy();

    expect(await call(proxy.socketPath, "a", "secret-a")).toBe(200);
    expect(failures).toEqual([]);
    expect(bearerSeen(upstream.seen)).toEqual(["Bearer substrate-token"]);
  });

  it("reports offline when nothing listens", async () => {
    const closed = createNetServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const address = closed.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const { proxy, failures } = await proxyFor(`http://127.0.0.1:${port}/`, {
      a: grant("secret-a", keys().fingerprint),
    });

    expect(await call(proxy.socketPath, "a", "secret-a")).toBe(503);
    expect(failures).toEqual(["offline"]);
  });

  it("isolates sessions: another session's secret or an unrecorded process does nothing", async () => {
    const { privateKey, fingerprint } = keys();
    const upstream = await substrate(privateKey);
    const grants = { a: grant("secret-a", fingerprint), b: grant("secret-b", fingerprint) };
    const { proxy } = await proxyFor(upstream.url, grants);
    const foreign = await proxyFor(upstream.url, grants, process.pid + 1);

    expect(await call(proxy.socketPath, "b", "secret-a")).toBe(401);
    expect(await call(proxy.socketPath, "unknown", "secret-a")).toBe(401);
    expect(await call(foreign.proxy.socketPath, "a", "secret-a")).toBe(401);
    expect(upstream.seen).toEqual([]);
  });

  it.skipIf(process.platform !== "linux")("reads the peer pid from the kernel", async () => {
    const lookup = await loadPeerPidLookup();
    const directory = await mkdtemp(join(tmpdir(), "kbn-peer-"));
    const socketPath = join(directory, "s");
    const accepted = new Promise<number | undefined>((resolve) => {
      const server = createNetServer((socket) => {
        resolve(lookup?.(socket));
        socket.destroy();
        server.close();
      });
      server.listen(socketPath, () => connect(socketPath));
    });
    expect(await accepted).toBe(process.pid);
    await rm(directory, { recursive: true, force: true });
  });
});

