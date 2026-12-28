/**
 * The per-session Substrate client process Electron Main spawns (specs/phoenix-supervision.md §7).
 *
 * It holds one session's proxy secret, read once from an inherited pipe and kept in memory, and
 * relays MCP Streamable HTTP from the recorded CLI process to Main's proxy. It never sees
 * `SUBSTRATE_TOKEN`, and it exits when Main closes its stdin.
 */
import { once } from "node:events";
import { chmod } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, Socket } from "node:net";
import { loadPeerPidLookup, processStartTime } from "./peer-credentials.js";

/** Non-secret configuration; the only variables Main puts in the client's environment. */
export const SUBSTRATE_CLIENT_ENV = {
  secretFd: "KANBANOS_MCP_PROXY_SECRET_FD",
  proxySocket: "KANBANOS_SUBSTRATE_PROXY_SOCKET",
  proxyId: "KANBANOS_SUBSTRATE_PROXY_ID",
  peerPid: "KANBANOS_SUBSTRATE_PEER_PID",
  peerStart: "KANBANOS_SUBSTRATE_PEER_START",
  socket: "KANBANOS_SUBSTRATE_CLIENT_SOCKET",
} as const;
/** Written to stdout once the client socket accepts connections. */
export const SUBSTRATE_CLIENT_READY = "ready\n";

const SECRET_DEADLINE_MS = 5_000;
const MAX_SECRET_LINE = 65;
const SHUTDOWN_GRACE_MS = 1_000;
const DROPPED_REQUEST_HEADERS = new Set([
  "authorization",
  "connection",
  "host",
  "keep-alive",
  "proxy-authorization",
  "transfer-encoding",
  "upgrade",
]);
const DROPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
]);

/** Exactly one base64url line of at most 64 characters; anything else rejects. Closes `fd`. */
export function readSecretLine(fd: number, deadlineMs = SECRET_DEADLINE_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    const pipe = new Socket({ fd, readable: true, writable: false });
    let text = "";
    const finish = (secret?: string) => {
      clearTimeout(timer);
      pipe.destroy();
      if (secret === undefined) reject(new Error("substrate proxy secret not delivered"));
      else resolve(secret);
    };
    const timer = setTimeout(finish, deadlineMs);
    pipe.on("data", (chunk) => {
      text += chunk.toString("latin1");
      const end = text.indexOf("\n");
      if (end >= 0) {
        const line = text.slice(0, end);
        finish(/^[A-Za-z0-9_-]{1,64}$/.test(line) ? line : undefined);
      } else if (text.length > MAX_SECRET_LINE) finish();
    });
    pipe.on("end", () => finish());
    pipe.on("error", () => finish());
  });
}

function copyHeaders(source: IncomingMessage["headers"], dropped: Set<string>) {
  return Object.fromEntries(Object.entries(source).filter(([name]) => !dropped.has(name)));
}

function fail(response: ServerResponse, status: number, error: string): void {
  if (response.headersSent || response.destroyed) {
    response.destroy();
    return;
  }
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify({ error }));
}

/** Serves until Main closes stdin. Throws (the caller exits non-zero) on any missing precondition. */
export async function runSubstrateClient(env: Record<string, string | undefined>): Promise<void> {
  const config = (key: keyof typeof SUBSTRATE_CLIENT_ENV): string => {
    const value = env[SUBSTRATE_CLIENT_ENV[key]];
    if (!value) throw new Error(`missing ${SUBSTRATE_CLIENT_ENV[key]}`);
    return value;
  };
  const fd = Number(config("secretFd"));
  const proxySocket = config("proxySocket");
  const path = `/substrate-mcp/${config("proxyId")}`;
  const peerPid = Number(config("peerPid"));
  const peerStart = config("peerStart");
  const socketPath = config("socket");
  const lookup = await loadPeerPidLookup();
  if (lookup === undefined) throw new Error("no peer credentials on this platform");
  const secret = await readSecretLine(fd);
  const peers = new WeakMap<Socket, number | undefined>();

  async function isRecordedPeer(socket: Socket): Promise<boolean> {
    if (!peers.has(socket)) peers.set(socket, lookup?.(socket));
    return peers.get(socket) === peerPid && (await processStartTime(peerPid)) === peerStart;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!(await isRecordedPeer(request.socket)) || request.url !== path) {
      fail(response, 401, "substrate-client-unauthorized");
      return;
    }
    // Only Main may receive the secret: whoever replaced its socket file is not our parent.
    const socket = connect(proxySocket);
    response.once("close", () => socket.destroy());
    await once(socket, "connect");
    if (lookup?.(socket) !== process.ppid) {
      socket.destroy();
      fail(response, 502, "substrate-proxy-unverified");
      return;
    }
    if (response.destroyed) return;
    // No agent: one connection per request, on the socket that was just checked.
    const upstream = httpRequest(
      {
        createConnection: () => socket,
        path,
        method: request.method,
        headers: {
          ...copyHeaders(request.headers, DROPPED_REQUEST_HEADERS),
          authorization: `Bearer ${secret}`,
        },
      },
      (reply) => {
        response.writeHead(reply.statusCode ?? 502, copyHeaders(reply.headers, DROPPED_RESPONSE_HEADERS));
        response.flushHeaders();
        reply.on("error", () => response.destroy());
        reply.pipe(response);
      },
    );
    upstream.on("error", () => fail(response, 502, "substrate-proxy-unreachable"));
    response.once("close", () => upstream.destroy());
    request.pipe(upstream);
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(() => fail(response, 502, "substrate-client-error"));
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS);
  };
  process.stdin.once("end", shutdown).once("error", shutdown).resume();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  await chmod(socketPath, 0o600);
  process.stdout.write(SUBSTRATE_CLIENT_READY);
}
