import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import forge from "node-forge";
import { afterEach, describe, expect, it } from "vitest";
import { createNodeHttpClientAdapter } from "../src/http/index.js";
import { createNetworkWebSocketCtor } from "../src/network/proxy-fetch.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// 固定 TLS 私钥会进入公开源码，测试时临时生成。
function selfSigned(host: string): { cert: string; key: string } {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = forge.pki.publicKeyFromPem(publicKey);
  certificate.serialNumber = "01";
  certificate.validity.notBefore = new Date(Date.now() - 60_000);
  certificate.validity.notAfter = new Date(Date.now() + 86_400_000);
  certificate.setSubject([{ name: "commonName", value: host }]);
  certificate.setIssuer(certificate.subject.attributes);
  certificate.setExtensions([
    { name: "basicConstraints", cA: true },
    { name: "subjectAltName", altNames: [{ type: 2, value: host }, { type: 7, ip: "127.0.0.1" }] },
  ]);
  certificate.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
  return { cert: forge.pki.certificateToPem(certificate), key: privateKey };
}

async function listen(server: http.Server | https.Server): Promise<number> {
  const sockets = new Set<Duplex>();
  server.on("connection", (socket) => sockets.add(socket));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

async function caFile(pem: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "kanbanos-ca-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "ca.pem");
  await writeFile(path, pem);
  return path;
}

describe("configured custom CA and proxy", () => {
  it("HTTP adapter appends the custom CA instead of replacing the default roots", async () => {
    const publicRoot = selfSigned("public.test");
    const previous = getCACertificates("default");
    setDefaultCACertificates([...previous, publicRoot.cert]);
    cleanups.push(() => setDefaultCACertificates(previous));
    const port = await listen(https.createServer(publicRoot, (_request, response) => response.end("ok")));
    const client = createNodeHttpClientAdapter({
      env: {},
      caCertFile: await caFile(selfSigned("corp.test").cert),
    });
    const response = await client.request({ url: `https://127.0.0.1:${port}/`, method: "GET" });
    expect(response.status).toBe(200);
  });

  it("opens a wss socket through the configured proxy, trusting the custom CA", async () => {
    const upstreamTls = selfSigned("bridge.test");
    const upstream = https.createServer(upstreamTls);
    upstream.on("upgrade", (request, socket) => {
      const accept = createHash("sha1")
        .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      // 单帧未掩码文本 "hi"。
      socket.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
    });
    const upstreamPort = await listen(upstream);
    const connects: string[] = [];
    const proxy = http.createServer();
    proxy.on("connect", (request, socket, head) => {
      connects.push(request.url ?? "");
      const remote = connect(upstreamPort, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        remote.write(head);
        socket.pipe(remote).pipe(socket);
      });
      cleanups.push(() => remote.destroy());
    });
    const proxyPort = await listen(proxy);
    const Ctor = createNetworkWebSocketCtor({
      env: {},
      network: {
        httpProxy: `http://127.0.0.1:${proxyPort}`,
        caCertFile: await caFile(upstreamTls.cert),
      },
    });

    const socket = new Ctor("wss://bridge.test/bridge/v1");
    cleanups.push(() => socket.close());
    const message = await new Promise((resolve, reject) => {
      socket.addEventListener("message", (event) => resolve(event.data));
      socket.addEventListener("error", () => reject(new Error("websocket error")));
    });
    expect(message).toBe("hi");
    expect(connects).toEqual(["bridge.test:443"]);
  });
});
