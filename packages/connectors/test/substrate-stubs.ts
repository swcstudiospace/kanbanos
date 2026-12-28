import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { afterEach } from "vitest";

export const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Loopback stand-in for 7410; `signer` absent means a squatter with no proof. */
export async function substrate(signer?: KeyObject, options: { closeOnChallenge?: boolean; challengeDelayMs?: number; body?: string } = {}) {
  const seen: { method: string | undefined; authorization: string | undefined }[] = [];
  const server: Server = createServer((req, res) => {
    seen.push({ method: req.method, authorization: req.headers.authorization });
    const nonce = req.headers["x-kanbanos-substrate-challenge"];
    if (typeof nonce === "string") {
      const endpoint = `127.0.0.1:${req.socket.localPort}`;
      const payload = ["kanbanos-substrate-attestation/v1", nonce, endpoint, endpoint]
        .map((field) => `${Buffer.byteLength(field)}:${field}`)
        .join("");
      res.writeHead(200, {
        "x-kanbanos-substrate": "kanbanos-substrate",
        "x-kanbanos-substrate-actual-endpoint": endpoint,
        ...(signer
          ? {
              "x-kanbanos-substrate-proof": sign(null, Buffer.from(payload), signer).toString(
                "base64url",
              ),
            }
          : {}),
        ...(options.closeOnChallenge ? { connection: "close" } : {}),
      });
      setTimeout(() => res.end(), options.challengeDelayMs ?? 0);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(options.body ?? '{"ok":true}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no port");
  return { url: `http://127.0.0.1:${address.port}/`, seen };
}

export function keys() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { privateKey, fingerprint: publicKey.export({ format: "pem", type: "spki" }).toString() };
}

export function call(socketPath: string, proxyId: string, secret: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path: `/substrate-mcp/${proxyId}`,
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
      },
      (res: IncomingMessage) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end("{}");
  });
}

export const bearerSeen = (seen: { authorization: string | undefined }[]) =>
  seen.filter((entry) => entry.authorization !== undefined).map((entry) => entry.authorization);
