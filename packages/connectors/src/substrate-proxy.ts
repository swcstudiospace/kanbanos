/**
 * Main's Substrate MCP proxy (specs/phoenix-supervision.md §7): HTTP over a Unix-domain socket.
 * Every call is authenticated (per-session secret AND recorded peer process), then 7410 is attested
 * and the bearer is written on that same connection. Nothing is sent to an unproven responder.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import {
  Agent,
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Socket } from "node:net";
import type { PeerPidLookup, ProcessStartTime } from "./peer-credentials.js";
import {
  assertLoopbackHttpUrl,
  expectedEndpointOf,
  forbidsReuse,
  headerValue,
  substrateHttpRoundTrip,
  SUBSTRATE_CHALLENGE_HEADER,
  SUBSTRATE_SERVICE_HEADER,
  SUBSTRATE_SERVICE_ID,
  verifyAttestation,
} from "./substrate-attestation.js";

export const SUBSTRATE_ATTESTATION_TIMEOUT_MS = 3_000;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const PATH_PREFIX = "/substrate-mcp/";
/** Never forwarded upstream; `authorization` carries the proxy secret and is replaced by the bearer. */
const DROPPED_REQUEST_HEADERS = new Set([
  "authorization",
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const DROPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** What one attached session's proxy id authorizes. Held only in Main memory. */
export interface SubstrateProxyGrant {
  readonly secret: string;
  readonly peer: { readonly pid: number; readonly startTime: string };
  readonly token: string;
  readonly fingerprint: string;
}

export interface SubstrateProxyOptions {
  readonly lookup: (proxyId: string) => SubstrateProxyGrant | undefined;
  readonly peerPid: PeerPidLookup;
  readonly processStartTime: ProcessStartTime;
  readonly upstreamUrl: string;
  readonly attestationTimeoutMs?: number;
  /** Attestation failed before the bearer was written: the session must leave `attached`. */
  readonly onAttestationFailure: (proxyId: string, kind: "offline" | "server-unverified") => void;
  /** An attested server answered 401. */
  readonly onCredentialRejected: (proxyId: string) => void;
}

export interface SubstrateProxy {
  readonly socketPath: string;
  /** Drops the session's open transports; call after its grant is withdrawn. */
  revoke(proxyId: string): void;
  close(): Promise<void>;
}

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

function fail(response: ServerResponse, status: number, error: string): void {
  if (response.headersSent || response.destroyed) {
    response.destroy();
    return;
  }
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify({ error }));
}

async function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function createSubstrateProxy(
  options: SubstrateProxyOptions,
): Promise<SubstrateProxy> {
  const upstream = assertLoopbackHttpUrl(options.upstreamUrl);
  const attestationTimeoutMs = options.attestationTimeoutMs ?? SUBSTRATE_ATTESTATION_TIMEOUT_MS;
  const active = new Map<string, Set<ServerResponse>>();
  const peerPids = new WeakMap<Socket, number | undefined>();

  async function isRecordedPeer(socket: Socket, grant: SubstrateProxyGrant): Promise<boolean> {
    if (!peerPids.has(socket)) peerPids.set(socket, options.peerPid(socket));
    if (peerPids.get(socket) !== grant.peer.pid) return false;
    return (await options.processStartTime(grant.peer.pid)) === grant.peer.startTime;
  }

  /** Challenge on a fresh single-socket agent; a string names why the responder is not proven. */
  async function attest(
    grant: SubstrateProxyGrant,
    agent: Agent,
  ): Promise<Socket | "offline" | "server-unverified"> {
    const nonce = randomBytes(32).toString("base64url");
    try {
      const challenge = await substrateHttpRoundTrip(
        agent,
        upstream,
        { method: "GET", headers: { [SUBSTRATE_CHALLENGE_HEADER]: nonce } },
        attestationTimeoutMs,
      );
      if (
        challenge.socket !== undefined &&
        !challenge.socket.destroyed &&
        !forbidsReuse(challenge.headers) &&
        headerValue(challenge.headers, SUBSTRATE_SERVICE_HEADER).toLowerCase() ===
          SUBSTRATE_SERVICE_ID &&
        verifyAttestation(
          challenge.headers,
          nonce,
          expectedEndpointOf(upstream),
          grant.fingerprint,
        )
      ) {
        return challenge.socket;
      }
      return "server-unverified";
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ECONNREFUSED"
        ? "offline"
        : "server-unverified";
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = request.url ?? "";
    const proxyId = path.startsWith(PATH_PREFIX) ? path.slice(PATH_PREFIX.length) : "";
    const grant = options.lookup(proxyId);
    // Both caller factors are checked before any attestation, forward or token use.
    if (
      grant === undefined ||
      !timingSafeEqual(
        digest(request.headers.authorization ?? ""),
        digest(`Bearer ${grant.secret}`),
      ) ||
      !(await isRecordedPeer(request.socket, grant))
    ) {
      fail(response, 401, "substrate-proxy-unauthorized");
      return;
    }
    const body = await readBody(request);
    if (body === undefined) {
      fail(response, 413, "substrate-request-too-large");
      return;
    }

    const responses = active.get(proxyId) ?? new Set<ServerResponse>();
    active.set(proxyId, responses.add(response));
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    response.once("close", () => {
      agent.destroy();
      responses.delete(response);
      if (responses.size === 0 && active.get(proxyId) === responses) active.delete(proxyId);
    });

    // Answer before notifying: leaving `attached` destroys the session's open responses.
    const reject = (status: number, error: string, notify: () => void): void => {
      responses.delete(response);
      fail(response, status, error);
      notify();
    };
    const socket = await attest(grant, agent);
    // The caller gave up (or the session was revoked): the aborted challenge says nothing about 7410.
    if (response.destroyed) return;
    if (typeof socket === "string") {
      reject(503, "substrate-attestation-failed", () =>
        options.onAttestationFailure(proxyId, socket),
      );
      return;
    }
    // The session may have left `attached` while the challenge was in flight.
    if (options.lookup(proxyId)?.secret !== grant.secret) {
      fail(response, 401, "substrate-proxy-unauthorized");
      return;
    }

    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (!DROPPED_REQUEST_HEADERS.has(name)) headers[name] = value;
    }
    // Transmission boundary: before it a failure is attestation failure, after it a transport one.
    let transmitting = false;
    const attestationLost = (): void =>
      reject(503, "substrate-attestation-failed", () =>
        options.onAttestationFailure(proxyId, "server-unverified"),
      );
    const forward = httpRequest(
      {
        agent,
        hostname: upstream.hostname.replace(/^\[|\]$/g, ""),
        port: upstream.port,
        path: upstream.pathname,
        method: request.method,
      },
      (reply) => {
        if (reply.statusCode === 401) {
          reply.resume();
          reject(502, "substrate-credential-rejected", () => options.onCredentialRejected(proxyId));
          return;
        }
        const replyHeaders: OutgoingHttpHeaders = {};
        for (const [name, value] of Object.entries(reply.headers)) {
          if (!DROPPED_RESPONSE_HEADERS.has(name)) replyHeaders[name] = value;
        }
        response.writeHead(reply.statusCode ?? 502, replyHeaders);
        response.flushHeaders();
        reply.on("error", () => response.destroy());
        reply.pipe(response);
      },
    );
    forward.on("error", () => {
      if (transmitting) fail(response, 502, "substrate-transport-failed");
      else attestationLost();
    });
    response.once("close", () => forward.destroy());
    forward.on("socket", (assigned) => {
      // A different socket means 7410 closed the attested connection: never send on a re-dial.
      if (assigned !== socket || socket.destroyed) {
        forward.destroy();
        attestationLost();
        return;
      }
      transmitting = true;
      for (const [name, value] of Object.entries(headers)) {
        if (value !== undefined) forward.setHeader(name, value);
      }
      forward.setHeader("authorization", `Bearer ${grant.token}`);
      if (body.length > 0 || request.method === "POST") {
        forward.setHeader("content-length", body.length);
      }
      forward.end(body);
    });
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(() => fail(response, 502, "substrate-proxy-error"));
  });
  // Main-private (0700): the per-session client sockets live here too.
  const directory = await mkdtemp(join(tmpdir(), "kbn-sub-"));
  await chmod(directory, 0o700);
  const socketPath = join(directory, "mcp.sock");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  await chmod(socketPath, 0o600);

  return {
    socketPath,
    revoke(proxyId) {
      for (const response of active.get(proxyId) ?? []) response.destroy();
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}
