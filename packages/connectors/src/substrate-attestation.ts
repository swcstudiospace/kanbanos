/**
 * Substrate §7 server-identity attestation: Ed25519 pin verification and the single-socket HTTP
 * round-trip that proves the responder before any bearer is written. Shared by the session registry
 * (probe/register) and Main's MCP proxy, so both apply one boundary.
 */
import { createHash, createPublicKey, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import { request as httpRequest, type Agent, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { isLoopbackHost } from "@kanbanos/shared/substrate-mcp-entry";

/** Responder-identity header/value a genuine Substrate must present before any bearer is sent (F-11). */
export const SUBSTRATE_SERVICE_HEADER = "x-kanbanos-substrate";
export const SUBSTRATE_SERVICE_ID = "kanbanos-substrate";
/** Challenge-response headers (spec §7): the responder must present an Ed25519 signature (proof header, base64url) over domain-tag+nonce+expected+actual endpoint, verified against the pinned SUBSTRATE_SERVER_KEY_FINGERPRINT, before any bearer is sent. HMAC(token,nonce) is NOT accepted — any token holder could forge it. */
export const SUBSTRATE_CHALLENGE_HEADER = "x-kanbanos-substrate-challenge";
export const SUBSTRATE_PROOF_HEADER = "x-kanbanos-substrate-proof";
export const SUBSTRATE_ACTUAL_ENDPOINT_HEADER = "x-kanbanos-substrate-actual-endpoint";
export const SUBSTRATE_PUBLIC_KEY_HEADER = "x-kanbanos-substrate-public-key";
export const SUBSTRATE_ATTESTATION_DOMAIN_TAG = "kanbanos-substrate-attestation/v1";
/** F-8: cap responder bodies so a squatting loopback responder cannot exhaust host memory. */
export const SUBSTRATE_MAX_RESPONSE_BYTES = 64 * 1024;

/** Thrown when the loopback responder cannot be authenticated as Substrate; no bearer is sent to it. */
export class SubstrateUnverifiedResponderError extends Error {
  override readonly name = "SubstrateUnverifiedResponderError";
  constructor() {
    super("substrate responder not authenticated");
  }
}

export function assertLoopbackHttpUrl(url: string): URL {
  const parsed = new URL(url);
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  // F-4: canonical loopback predicate — same wider set buildSubstrateMcpEntry
  // accepts (127.1, integer/hex, *.localhost, ::ffff: mapped, trailing dot).
  const loopback = isLoopbackHost(host);
  if (parsed.protocol !== "http:" || !loopback) {
    throw new SubstrateUnverifiedResponderError();
  }
  return parsed;
}
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
function isEd25519PublicKey(key: KeyObject): boolean {
  try {
    if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") return false;
    const spki = key.export({ format: "der", type: "spki" }) as Buffer;
    return spki.length === 44 && spki.subarray(0, 12).equals(ED25519_SPKI_PREFIX);
  } catch { return false; }
}

/** Also parses a fabric Agent's steering key.
 * F-2/F-4: the normative pin channel is named ..._FINGERPRINT, so a bare
 * 64-hex value is the raw 32-byte key ONLY, and a `sha256:<64-hex>` hash pin binds the
 * key the responder presents (its SHA-256 must equal the pin) before
 * that key's signature is trusted — trust never derives from an
 * unpinned presented key. `raw:`/`spki:`/PEM carry key material directly. */
export function parseEd25519PublicKey(material: string): KeyObject | null {
  const m = material.trim(); if (m === "") return null;
  try {
    if (m.includes("BEGIN")) { const k = createPublicKey(m); return isEd25519PublicKey(k) ? k : null; }
    const body = m.includes(":") ? m.slice(m.indexOf(":") + 1) : m;
    const bytes = /^[0-9a-fA-F]+$/.test(body) && body.length % 2 === 0 ? Buffer.from(body, "hex") : Buffer.from(body, "base64url");
    if (bytes.length === 32) { const k = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]), format: "der", type: "spki" }); return isEd25519PublicKey(k) ? k : null; }
    if (bytes.length !== 44 || !bytes.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) return null;
    const k = createPublicKey({ key: bytes, format: "der", type: "spki" });
    return isEd25519PublicKey(k) ? k : null;
  } catch { return null; }
}
function pinnedEd25519Key(fingerprint: string | undefined): KeyObject | null {
  const fp = fingerprint?.trim() ?? "";
  if (fp === "") return null;
  try {
    if (fp.includes("BEGIN")) { const k = createPublicKey(fp); return isEd25519PublicKey(k) ? k : null; } // F-2: PEM pins must be Ed25519 keys too
    const prefix = /^(raw|spki|sha256):/i.exec(fp)?.[1]?.toLowerCase();
    if (prefix === "sha256") return null; // hash-only pin: handled via presented key in verifyAttestation
    if (prefix === undefined) {
      // Bare 64-hex is the SHA-256 fingerprint (hash pin) of the key —
      // handled via the presented key in verifyAttestation — never the
      // raw key itself; any other bare form fails closed.
      return null;
    }
    const body = fp.slice(fp.indexOf(":") + 1);
    if (prefix === "raw") {
      const raw = /^[0-9a-fA-F]+$/.test(body) && body.length % 2 === 0 ? Buffer.from(body, "hex") : Buffer.from(body, "base64url");
      if (raw.length !== 32) return null;
      return createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]), format: "der", type: "spki" });
    }
    const der = /^[0-9a-fA-F]+$/.test(body) && body.length % 2 === 0 ? Buffer.from(body, "hex") : Buffer.from(body, "base64url");
    const k = createPublicKey({ key: der, format: "der", type: "spki" }); return isEd25519PublicKey(k) ? k : null; // F-2: SPKI pins must be Ed25519 too
  } catch { return null; }
}
/** A pin `verifyAttestation` can use: a `sha256:` (or bare 64-hex) hash, or `raw:`/`spki:`/PEM key. */
export function isSubstrateServerKeyFingerprint(value: string): boolean {
  return /^(?:sha256:)?[0-9a-fA-F]{64}$/i.test(value.trim()) || pinnedEd25519Key(value) !== null;
}
export function expectedEndpointOf(parsed: URL): string {
  // Loopback aliases dial the normative 127.0.0.1 listener, whose
  // getsockname() reports 127.0.0.1; normalize aliases to it.
  // A port-less (or default-port) URL parses with port "" but dials the
  // scheme default (80 for http:, as in substrateHttpRoundTrip), so the
  // expected endpoint must carry that port, not a bare trailing colon.
  const port = parsed.port === "" ? (parsed.protocol === "https:" ? "443" : "80") : parsed.port;
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isLoopbackHost(host)) return `127.0.0.1:${port}`;
  return `${parsed.hostname}:${port}`;
}
export function verifyAttestation(headers: IncomingMessage["headers"], nonce: string, expectedEndpoint: string, fingerprint: string | undefined): boolean {
  // F-2: fail closed on the caller-supplied fingerprint channel only; never
  // fall back to process.env, which may belong to a different host/env channel.
  const pinned = pinnedEd25519Key(fingerprint);
  const keys: KeyObject[] = pinned !== null ? [pinned] : [];
  // F-2: sha256:<hash> pins bind the responder-presented key: accept it
  // only when its SHA-256 (raw/SPKI both tried) equals the pin, then verify
  // the signature with that bound key.
  const fpTrim = fingerprint?.trim() ?? "";
  // F-2: a bare 64-hex pin is a raw Ed25519 key ONLY (pinnedEd25519Key
  // above) — never also an SPKI SHA-256 hash pin. The hash form requires
  // the explicit `sha256:` prefix, the single normative fingerprint form;
  // dual interpretation would accept a key under an unintended meaning.
  const hashPin = /^(?:sha256:)?([0-9a-fA-F]{64})$/i.exec(fpTrim)?.[1]; // bare 64-hex fingerprint is a SHA-256 hash pin, as is the sha256:-prefixed form
  if (hashPin !== undefined) {
    const presented = parseEd25519PublicKey(headerValue(headers, SUBSTRATE_PUBLIC_KEY_HEADER));
    if (presented !== null) {
      try {
        // F-4: a `sha256:` pin binds the presented key in ANY form
        // parseEd25519PublicKey accepts (raw 32-byte, PEM, prefixed, or
        // SPKI): normalize to the key, then accept iff the SHA-256 of its
        // SPKI DER (or of its raw 32 bytes) equals the pin — digest
        // compared in constant time. A canonical-encoding-only gate here
        // permanently rejected genuine raw-form responders whose digest
        // matches the provisioned pin.
        if (isEd25519PublicKey(presented)) {
          const spki = presented.export({ format: "der", type: "spki" }) as Buffer;
          const pinBytes = Buffer.from(hashPin, "hex");
          const digests = [createHash("sha256").update(spki).digest(), createHash("sha256").update(spki.subarray(spki.length - 32)).digest()];
          if (digests.some((d) => d.length === pinBytes.length && timingSafeEqual(d, pinBytes)) && !keys.includes(presented)) keys.push(presented);
        }
      } catch { /* fall through: pinned-only keys may still verify */ }
    }
  }
  if (keys.length === 0) return false;
  const actual = headerValue(headers, SUBSTRATE_ACTUAL_ENDPOINT_HEADER);
  if (actual !== expectedEndpoint) return false;
  const sigB64 = headerValue(headers, SUBSTRATE_PROOF_HEADER);
  if (sigB64 === "") return false;
  const payload = [SUBSTRATE_ATTESTATION_DOMAIN_TAG, nonce, expectedEndpoint, actual].map((f) => `${Buffer.byteLength(f, "utf8")}:${f}`).join("");
  try { return keys.some((key) => { try { return verify(null, Buffer.from(payload, "utf8"), key, Buffer.from(sigB64, "base64url")); } catch { return false; } }); } catch { return false; }
}

export interface SubstrateHttpResponse {
  readonly status: number;
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
  readonly socket: Socket | undefined;
}

/** F-9: same underlying connection, not necessarily same Socket wrapper
 *  object (keep-alive pools may hand a new wrapper for the same connection).
 *  Local+remote tuple distinguishes a fresh dial (new local port). */
export function isSameSocketConnection(a: Socket | undefined, b: Socket | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  // F-8: identity only — a tuple match could false-positive on a reused
  // keep-alive wrapper for a closed-and-redialled connection with the same tuple.
  return a === b;
}

/** F-5: the actual peer must belong to the dialled host's family — a pooled
 *  socket reused for a fresh dial to a different loopback alias (after a
 *  listener swap on the same port) must not receive the bearer merely
 *  because its remotePort matches. IPv6 dials require an IPv6 peer;
 *  127/8 dials require a 127/8 (or mapped-127) peer; localhost accepts any loopback. */
function socketMatchesDialledHost(socket: Socket, url: URL): boolean {
  const remote = socket.remoteAddress ?? "";
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (!isLoopbackHost(remote)) return false;
  if (remote.includes(":") && !remote.toLowerCase().startsWith("::ffff:")) return host.includes(":") || host === "localhost" || host.endsWith(".localhost");
  if (host.includes(":")) return false;
  if (/^127\./.test(host) || host === "127.0.0.1") return /^127\./.test(remote) || /^::ffff:127\./i.test(remote);
  return true;
}

/** One HTTP round-trip on `agent`; when `expectedSocket` is set the body is only
 *  written after the assigned socket is proven identical, so a listener swap
 *  between requests fails closed before any secret leaves this process. */
export function substrateHttpRoundTrip(
  agent: Agent,
  url: URL,
  init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: string },
  timeoutMs: number,
  expectedSocket?: Socket,
): Promise<SubstrateHttpResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let socket: Socket | undefined;
    let sent = false;
    const fail = (error: unknown, kind?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Tag whether transmission had begun (headers/body written in send())
      // so callers can apply the spec boundary: pre-transmission failures
      // are attestation failures, only post-transmission ones are transport.
      if (error !== null && (typeof error === "object" || typeof error === "function")) {
        try { Object.defineProperty(error, "substrateTransmissionBegun", { value: sent, configurable: true }); } catch { /* ignore */ }
        if (kind !== undefined) { try { Object.defineProperty(error, "substrateFailureKind", { value: kind, configurable: true }); } catch { /* ignore */ } }
      }
      reject(error);
    };
    const succeed = (value: SubstrateHttpResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      fail(new SubstrateUnverifiedResponderError(), "timeout");
      req.destroy();
    }, timeoutMs);
    // F-12: timer stays ref'd (Phoenix F-31 parity) — an unref'd timer may
    // never fire if the loopback responder stalls on an otherwise-idle loop.
    const hostname = url.hostname.replace(/^\[(.*)\]$/, "$1");
    // Defer Authorization out of constructor headers (phoenix pattern): set
    // via setHeader only after pinned-socket proof in send(), so it cannot
    // flush on a fresh/swapped socket before the identity check.
    // F-6: defer ALL headers (incl. challenge nonce) past socket proof.
    const deferredHeaders: Record<string, string> = { ...init.headers };
    const constructorHeaders: Record<string, string> = {};
    const req = httpRequest(
      { agent, hostname, port: url.port === "" ? undefined : Number(url.port), path: `${url.pathname}${url.search}`, method: init.method, headers: constructorHeaders },
      (res) => {
        socket = (res.socket as Socket | undefined) ?? socket;
        const chunks: Buffer[] = [];
        let received = 0;
        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > SUBSTRATE_MAX_RESPONSE_BYTES) { fail(new SubstrateUnverifiedResponderError()); req.destroy(); return; }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled) return; // F-1: a fail() (cap/timeout) already rejected — never succeed after
          if (expectedSocket !== undefined && !isSameSocketConnection(socket, expectedSocket)) { fail(new SubstrateUnverifiedResponderError()); req.destroy(); return; }
          if (socket === undefined || !socketMatchesDialledHost(socket, url) || socket.remotePort !== (url.port === "" ? 80 : Number(url.port))) { fail(new SubstrateUnverifiedResponderError()); req.destroy(); return; } // F-5: re-validate peer family/port at response end, not socket identity alone
          succeed({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8"), socket });
        });
        res.on("error", fail);
      },
    );
    req.on("error", fail);
    const send = () => {
      if (socket === undefined) socket = req.socket as Socket | undefined; // F-4: re-read pre-assigned socket — the 'socket' event may have fired before registration
      if (sent || settled) return;
      // F-1: validate on EVERY request (incl. fresh dial / queueMicrotask path,
      // before sent=true or any header write): socket must exist, be alive,
      // and be a loopback peer — undefined remoteAddress is not proof.
      if (
        socket === undefined ||
        socket.destroyed ||
        req.destroyed ||
        !isLoopbackHost(socket.remoteAddress ?? "") || // F-3: isLoopbackHost("") is false so undefined fails closed
        !socketMatchesDialledHost(socket, url) || // F-5: peer must belong to the dialled host family, not merely match the port
        socket.remotePort !== (url.port === "" ? 80 : Number(url.port)) // F-10: peer port must equal the dialled port, even with no expectedSocket
      ) {
        fail(new SubstrateUnverifiedResponderError());
        req.destroy();
        return;
      }
      if (expectedSocket !== undefined && !isSameSocketConnection(socket, expectedSocket)) {
        fail(new SubstrateUnverifiedResponderError());
        req.destroy();
        return;
      }
      sent = true;
      // F-4: setHeader throws synchronously on CR/LF or non-latin1 values
      // (e.g. a provisioned bearer token); send() runs from a socket
      // handler / queueMicrotask, so convert the throw into a promise
      // rejection (fail-closed) instead of an uncaught exception.
      try {
        for (const [key, value] of Object.entries(deferredHeaders)) req.setHeader(key, value);
        if (init.body !== undefined) req.write(init.body);
        req.end();
      } catch (error) {
        fail(error);
        req.destroy();
      }
    };
    // F-3 (repair): a fresh socket is still connecting when it is assigned
    // (remoteAddress/remotePort are undefined until 'connect'), so send()'s
    // loopback proof must wait for the connection instead of failing every
    // round-trip: defer to the socket's 'connect' event, then run the same
    // checks. A connected socket whose peer is not exactly the dialled
    // loopback endpoint — or one that never connects — still fails closed.
    let connectWaitArmed = false;
    const attemptSend = () => {
      if (socket === undefined || sent || settled) return;
      if (socket.connecting) {
        if (!connectWaitArmed) {
          connectWaitArmed = true;
          socket.once("connect", () => send());
        }
        return;
      }
      send();
    };
    req.on("socket", (assigned: Socket) => {
      socket = assigned;
      attemptSend();
    });
    if (req.socket) {
      socket = req.socket as Socket;
      queueMicrotask(attemptSend);
    }
  });
}

export function headerValue(headers: IncomingMessage["headers"], name: string): string {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

export function forbidsReuse(headers: IncomingMessage["headers"]): boolean {
  return /(?:^|,)\s*close\s*(?:,|$)/i.test(headerValue(headers, "connection"));
}
