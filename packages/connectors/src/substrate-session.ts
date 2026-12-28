/**
 * Substrate session attach registry + SessionStart hook (specs/phoenix-supervision.md §U3b), for
 * assemblies without Electron Main. Steering is consumed by Main only (`substrate-steering.ts`).
 *
 * Event order: SessionStart (sync ack, no inline network) -> background probe -> background register ->
 * `attached`. Single owner: this registry owns per-session attach state and steering pause flags.
 * Idempotency key: `sessionId`. Stale-result rule: a generation counter per session invalidates
 * probe/register results that settle after a toggle-off, dispose, or newer attach attempt. All
 * transport is injectable; the defaults talk only to the loopback Substrate URL and never surface the
 * credential value anywhere.
 */
import { randomBytes } from "node:crypto";
import { Agent, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import {
  assertLoopbackHttpUrl,
  expectedEndpointOf,
  forbidsReuse,
  headerValue,
  isSameSocketConnection,
  substrateHttpRoundTrip,
  SUBSTRATE_CHALLENGE_HEADER,
  SUBSTRATE_PROOF_HEADER,
  SUBSTRATE_SERVICE_HEADER,
  SUBSTRATE_SERVICE_ID,
  SubstrateUnverifiedResponderError,
  verifyAttestation,
  type SubstrateHttpResponse,
} from "./substrate-attestation.js";
import {
  decideSubstrateAttachState,
  type SubstrateAttachState,
  type SubstrateMcpEntry,
} from "./substrate-attach.js";
// Canonical substrate discrimination: @kanbanos/shared/substrate-mcp-entry (single source for connectors and adapters).
import {
  isBuiltInSubstrateMcpEntry as canonicalIsBuiltInSubstrateMcpEntry,
  isProvablyLiveSubstrateMcpEntry as canonicalIsProvablyLiveSubstrateMcpEntry,
} from "@kanbanos/shared/substrate-mcp-entry";

export {
  SUBSTRATE_ACTUAL_ENDPOINT_HEADER,
  SUBSTRATE_ATTESTATION_DOMAIN_TAG,
  SUBSTRATE_CHALLENGE_HEADER,
  SUBSTRATE_MAX_RESPONSE_BYTES,
  SUBSTRATE_PROOF_HEADER,
  SUBSTRATE_PUBLIC_KEY_HEADER,
  SUBSTRATE_SERVICE_HEADER,
  SUBSTRATE_SERVICE_ID,
  SubstrateUnverifiedResponderError,
} from "./substrate-attestation.js";

export const SUBSTRATE_DEFAULT_URL = "http://127.0.0.1:7410/";
export const SUBSTRATE_SERVER_KEY_FINGERPRINT_ENV_VAR = "SUBSTRATE_SERVER_KEY_FINGERPRINT";
export const SUBSTRATE_TOKEN_ENV_VAR = "SUBSTRATE_TOKEN";
export const SUBSTRATE_MCP_SERVER_NAME = "substrate";
export const SUBSTRATE_PROBE_TIMEOUT_MS = 3_000;
export const SUBSTRATE_REGISTER_TIMEOUT_MS = 5_000;
/**
 * F-66/F-3: attached sessions are periodically re-probed/re-registered (HMAC
 * proof) so a squatter that later takes 7410 is detected and the entry evicted
 * instead of trusted forever on a one-time proof. The auto-merged MCP entry
 * carries no bearer and a prepared session is not rechecked per MCP call, so
 * the verified-trust window (also the `#isFreshlyVerified` expiry, since
 * prepare re-reads the live verified-attach getter on every snapshot read /
 * (re)connect) must stay short: 1s bounds how long an already-prepared
 * session can reach a squatter that took 7410 after the genuine Substrate
 * exited, instead of the previous full 30s (then 5s). The enforced bound
 * is exactly the interval: `#isFreshlyVerified` is strict expiry with NO
 * in-flight retention. Re-verification starts mid-window (F-16), and a
 * separate expiry timer at the deadline publishes the non-attached
 * transition if that attempt has not settled by then, so an already-pooled
 * MCP entry is evicted at expiry even if the re-verification stalls (a
 * successful re-verify after expiry re-publishes `attached`), while a
 * routine identical re-verify that settles before the deadline publishes
 * nothing and causes no MCP-trust flap. The
 * auto-merged entry deliberately carries no bearer (F-31), so no per-call
 * credential exists; this bound plus the expiry publish is the mitigation,
 * and prepare re-reads this freshness gate on every snapshot read/(re)connect.
 */
export const SUBSTRATE_REVERIFY_INTERVAL_MS = 1_000;
const DEFAULT_RETRY_INITIAL_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 30_000;

export interface SubstrateAttachStatus {
  readonly sessionId: string;
  readonly state: SubstrateAttachState;
  /** Present iff `attached`: the id Substrate assigned this session's registration. */
  readonly agentId?: string;
  /** Present iff `needs-credentials` (spec §5). */
  readonly subreason?: "missing" | "credentials-rejected" | "server-unverified";
  readonly steeringPaused: boolean;
}

/** Thrown by default register when Substrate rejects the credential (HTTP 401). Carries no secret. */
export class SubstrateCredentialRejectedError extends Error {
  override readonly name = "SubstrateCredentialRejectedError";
  constructor() {
    super("substrate credential rejected");
  }
}

/** F-3: post-attestation POST transport/status failure (timeout/reset or non-401 non-2xx after preSend succeeded on the pinned socket). Transient/retryable — NOT server-unverified (spec §7 boundary: failures after transmission begins are transport failures). Carries no secret. */
export class SubstrateTransportError extends Error {
  override readonly name = "SubstrateTransportError";
  constructor() {
    super("substrate register transport failure");
  }
}

/** Typed error for `substrate/steeringPause` on a session this registry does not own. No state is created. */
export class SubstrateUnknownSessionError extends Error {
  override readonly name = "SubstrateUnknownSessionError";
  readonly reason = "unknown-session" as const;
  constructor(readonly sessionId: string) {
    super(`unknown substrate session: ${sessionId}`);
  }
}

/** Legacy probes return a bare reachable boolean; rich results thread the attestation outcome (F-5) so an answering-but-unverified responder is not collapsed to offline. */
export type SubstrateProbeResult = boolean | { readonly reachable: boolean; readonly unverified?: boolean };
export type SubstrateProbe = (url: string, timeoutMs: number, token?: string, serverKeyFingerprint?: string) => Promise<SubstrateProbeResult>;
export type SubstrateRegister = (args: {
  readonly sessionId: string;
  readonly url: string;
  readonly token: string | undefined;
  readonly timeoutMs: number;
  readonly serverKeyFingerprint?: string;
}) => Promise<{ readonly agentId: string }>;

/** Returns a cancel function. */
export type SubstrateScheduler = (run: () => void, delayMs: number) => () => void;

export interface SubstrateSessionDeps {
  /** Combined with `setEnabled`: attach runs only while both the toggle and this allow it. Default: always. */
  readonly enabled?: () => boolean;
  /** Presence only; the value is read separately via `credential` at register time. Default: env presence. */
  readonly hasCredential?: () => boolean;
  /** Bearer value for the register call only; never stored in status/results. Default: `SUBSTRATE_TOKEN` env. */
  readonly credential?: () => string | undefined;
  /** Loopback URL resolver; `undefined` falls back to {@link SUBSTRATE_DEFAULT_URL}. */
  readonly substrateUrl?: () => string | undefined;
  readonly probe?: SubstrateProbe;
  readonly register?: SubstrateRegister;
  /** Called on every status transition (the `substrate/attachStatus` publish point). Errors are swallowed. */
  readonly onStatus?: (status: SubstrateAttachStatus) => void;
  readonly schedule?: SubstrateScheduler;
  /** F-66 re-verification interval for attached sessions; default SUBSTRATE_REVERIFY_INTERVAL_MS. */
  readonly reverifyIntervalMs?: number;
  readonly retryInitialMs?: number;
  readonly retryMaxMs?: number;
  /** Pinned Ed25519 server key (raw 32B hex/base64url or SPKI/PEM). Default: SUBSTRATE_SERVER_KEY_FINGERPRINT env. Absent = fail closed (server-unverified). */
  readonly serverKeyFingerprint?: () => string | undefined;
}

interface SessionRecord {
  sessionId: string;
  reachable: boolean | undefined;
  registered: boolean;
  agentId: string | undefined;
  credentialRejected: boolean;
  /** F-5: last completed attempt reached an answering responder whose Ed25519 attestation failed/was absent (§7 server-unverified) — overlays the base decision to needs-credentials, distinct from credentialRejected. */
  serverUnverified: boolean;
  steeringPaused: boolean;
  failures: number;
  generation: number;
  cancelScheduled: (() => void) | undefined;
  state: SubstrateAttachState;
  /** F-74: wall-clock of the last successful HMAC-verified register; proof expires at the re-verify deadline. */
  verifiedAt: number | undefined;
  /** F-4: a re-verification of an attached session is in flight. Scheduling dedup only — freshness is strict wall-clock expiry with no in-flight retention. */
  reverifyInFlight: boolean;
  /** F-2: generation that owns `reverifyInFlight`; a stale attempt only clears/reschedules when it still owns the flag. */
  reverifyGeneration: number | undefined;
  /** F-16: cancel for the in-flight attempt's deadline expiry timer (separate from the schedule slot). */
  cancelExpiry: (() => void) | undefined;
}

const defaultSchedule: SubstrateScheduler = (run, delayMs) => {
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
};

export const probeSubstrate: SubstrateProbe = async (url, timeoutMs, token, serverKeyFingerprint) => {
  // F-3/F-24: probe on the same pinned single-socket transport as register
  // (no fetch), but no bearer ever follows on this socket — register
  // re-attests on its own pinned connection before sending secrets — so a
  // `Connection: close` probe response (permitted after a standalone probe)
  // must not fail the probe; only non-2xx / failed attestation does.
  let agent: Agent | undefined;
  try {
    const parsed = assertLoopbackHttpUrl(url);
    if (token === undefined || token === "") return false;
    agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const nonce = randomBytes(32).toString("base64url");
    const response = await substrateHttpRoundTrip(
      agent,
      parsed,
      { method: "GET", headers: { [SUBSTRATE_CHALLENGE_HEADER]: nonce } },
      timeoutMs,
    );
    // F-7: only 2xx or 401 (pre-registration) may pass the probe, and only with
    // valid attestation — accepting 404/500 with replayed headers would conflate
    // attestation-pass with reachability and misclassify the register outcome.
    const attested =
      headerValue(response.headers, SUBSTRATE_SERVICE_HEADER).toLowerCase() === SUBSTRATE_SERVICE_ID &&
      verifyAttestation(response.headers, nonce, expectedEndpointOf(parsed), serverKeyFingerprint);
    if (!attested) return { reachable: false, unverified: true }; // F-5: a responder answered but attestation failed/absent (no pin, bad/missing signature or endpoint) — §7 server-unverified, not unreachable/offline. Unreachable/refused/timed-out before any response still throws to the catch below (reachable=false, unverified unset).
    return (response.status >= 200 && response.status < 300) || response.status === 401;
  } catch (error) {
    // Absent fingerprint is server-unverified regardless of reachability;
    // offline is only for refused/timed-out with a fingerprint provisioned.
    // Other round-trip failures (oversized, socket mismatch) keep the
    // unverified distinction instead of collapsing to bare offline.
    const kind = (error as { substrateFailureKind?: unknown } | null)?.substrateFailureKind;
    if (!serverKeyFingerprint?.trim()) return { reachable: false, unverified: true };
    if (error instanceof SubstrateUnverifiedResponderError && kind !== "timeout") return { reachable: false, unverified: true };
    return false;
  } finally {
    agent?.destroy();
  }
};

/**
 * Default register: POST `{sessionId}` to the Substrate loopback URL with the bearer header.
 * DEVIATION: no register route is defined in the pinned spec/checkouts, so this transport is an
 * injectable seam — hosts with the real Substrate contract pass `deps.register`.
 *
 * F-1: challenge, bearer POST and re-challenge run over ONE pinned keep-alive
 * connection (private single-socket agent). The responder is HMAC-verified on
 * that connection before the bearer/steering token is written, the write is
 * aborted before sending if the socket changed, a `condition: close`
 * challenge fails closed, and the re-challenge reuses the same socket — so a
 * squatter binding 7410 between fetches never receives the secrets.
 */
export const registerSubstrateAgent: SubstrateRegister = async ({ sessionId, url, token, timeoutMs, serverKeyFingerprint }) => {
  const parsed = assertLoopbackHttpUrl(url);
  if (token === undefined || token === "") throw new SubstrateUnverifiedResponderError();
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const verifyResponder = async (expectedSocket?: Socket): Promise<SubstrateHttpResponse & { readonly nonce: string }> => {
      const nonce = randomBytes(32).toString("base64url");
      const challenge = await substrateHttpRoundTrip(
        agent,
        parsed,
        { method: "GET", headers: { [SUBSTRATE_CHALLENGE_HEADER]: nonce } },
        timeoutMs,
        expectedSocket,
      ).catch(() => undefined);
      if (challenge === undefined) throw new SubstrateUnverifiedResponderError();
      if (
        headerValue(challenge.headers, SUBSTRATE_SERVICE_HEADER).toLowerCase() !== SUBSTRATE_SERVICE_ID ||
        !verifyAttestation(challenge.headers, nonce, expectedEndpointOf(parsed), serverKeyFingerprint)
      ) {
        throw new SubstrateUnverifiedResponderError();
      }
      return { ...challenge, nonce };
    };
    const challenge = await verifyResponder();
    if (forbidsReuse(challenge.headers) || challenge.socket === undefined) {
      throw new SubstrateUnverifiedResponderError();
    }
    // F-5: re-attest on the pinned socket BEFORE any secret is sent; the
    // post-POST check alone cannot protect already-delivered credentials.
    const preSend = await verifyResponder(challenge.socket);
    if (forbidsReuse(preSend.headers) || preSend.socket === undefined || !isSameSocketConnection(preSend.socket, challenge.socket)) throw new SubstrateUnverifiedResponderError();
    let postFailure: unknown;
    const response = await substrateHttpRoundTrip(
      agent,
      parsed,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ sessionId }),
      },
      timeoutMs,
      preSend.socket,
    ).catch((error: unknown) => { postFailure = error; return undefined; });
    if (response === undefined) {
      // Pre-transmission failure (send()-detected pinned-socket mismatch
      // before any header/body was written) is an attestation failure;
      // only post-transmission failures are transient transport failures.
      const transmissionBegun = (postFailure as { substrateTransmissionBegun?: unknown } | null)?.substrateTransmissionBegun === true;
      if (!transmissionBegun) throw new SubstrateUnverifiedResponderError();
      throw new SubstrateTransportError();
    }
    if (response.status === 401) throw new SubstrateCredentialRejectedError();
    if (response.status < 200 || response.status >= 300) throw new SubstrateTransportError(); // F-3: non-401 non-2xx from the attested responder is transport/status failure (retryable attaching), not attestation failure
    if (headerValue(response.headers, SUBSTRATE_SERVICE_HEADER).toLowerCase() !== SUBSTRATE_SERVICE_ID) {
      throw new SubstrateUnverifiedResponderError();
    }
    let body: unknown;
    try {
      body = JSON.parse(response.body) as unknown;
    } catch {
      body = undefined;
    }
    const agentId =
      typeof body === "object" && body !== null && "agentId" in body && typeof body.agentId === "string" && body.agentId !== ""
        ? body.agentId
        : undefined;
    if (agentId === undefined) throw new SubstrateUnverifiedResponderError();
    // Same-connection binding: agentId is trusted only if post-POST
    // re-attestation runs on the response's own socket. A destroyed /
    // Connection: close socket fails closed below — a fresh dial could be a
    // racing squatter swap, binding this agentId to a different responder.
    if (response.socket === undefined || !isSameSocketConnection(response.socket, challenge.socket)) throw new SubstrateUnverifiedResponderError();
    if (response.socket.destroyed || forbidsReuse(response.headers)) throw new SubstrateUnverifiedResponderError(); // destroyed/close: a fresh dial would bind agentId from this socket to identity proof from a different connection (racing squatter swap accepted)
    { const post = await verifyResponder(response.socket); if (!isSameSocketConnection(post.socket, response.socket)) throw new SubstrateUnverifiedResponderError(); }
    return { agentId };
  } finally {
    agent.destroy();
  }
};

export class SubstrateSessionRegistry {
  readonly #deps: SubstrateSessionDeps;
  readonly #probe: SubstrateProbe;
  readonly #register: SubstrateRegister;
  readonly #schedule: SubstrateScheduler;
  readonly #sessions = new Map<string, SessionRecord>();
  #toggleEnabled = true;

  constructor(deps: SubstrateSessionDeps = {}) {
    this.#deps = deps;
    this.#probe = deps.probe ?? probeSubstrate;
    this.#register = deps.register ?? registerSubstrateAgent;
    this.#schedule = deps.schedule ?? defaultSchedule;
  }

  /**
   * SessionStart hook handler: synchronous ack only (local bookkeeping, ≤50 ms budget).
   * The probe/register sequence is scheduled as a background task; nothing here awaits the network
   * and nothing throws into session start. A repeat fire for a known sessionId is a no-op returning
   * the current status — no second probe, no second registration.
   */
  handleSessionStart(sessionId: string): SubstrateAttachStatus {
    if (sessionId === "") {
      return { sessionId, state: "detached", steeringPaused: false };
    }
    const existing = this.#sessions.get(sessionId);
    if (existing !== undefined) return this.#statusOf(existing);

    const record: SessionRecord = {
      sessionId,
      reachable: undefined,
      registered: false,
      agentId: undefined,
      credentialRejected: false,
      serverUnverified: false,
      steeringPaused: false,
      failures: 0,
      generation: 0,
      cancelScheduled: undefined,
      state: "attaching",
      verifiedAt: undefined,
      reverifyInFlight: false,
      reverifyGeneration: undefined,
      cancelExpiry: undefined,
    };
    this.#sessions.set(sessionId, record);
    record.state = this.#decide(record);
    this.#publish(record);
    if (record.state === "attaching") this.#scheduleAttach(record, 0);
    // F-9: poll for a credential supplied later while substrate stays enabled.
    else if (record.state === "needs-credentials") this.#scheduleRetry(record);
    return this.#statusOf(record);
  }

  /** The hook surface a runtime SessionStart registration consumes: `{event, handle({sessionId})}`. */
  sessionStartHook(): {
    readonly event: "SessionStart";
    readonly handle: (input: { readonly sessionId: string }) => SubstrateAttachStatus;
  } {
    return {
      event: "SessionStart",
      handle: (input) => this.handleSessionStart(input.sessionId),
    };
  }

  getStatus(sessionId: string): SubstrateAttachStatus | undefined {
    const record = this.#sessions.get(sessionId);
    return record === undefined ? undefined : this.#statusOf(record);
  }

  /** Every live session's status, in registration order — the registry is the enumeration source. */
  listStatuses(): SubstrateAttachStatus[] {
    return [...this.#sessions.values()].map((record) => this.#statusOf(record));
  }

  /** Substrate toggle. Off: every session `detached`, scheduled work cancelled, in-flight results
   *  invalidated by generation. On: background attach re-runs for every live session. */
  setEnabled(enabled: boolean): void {
    this.#toggleEnabled = enabled;
    for (const record of this.#sessions.values()) {
      record.generation += 1;
      record.cancelScheduled?.();
      record.cancelScheduled = undefined;
      // F-2: cycling the toggle is a recovery path — a prior 401 must not
      // strand the session in needs-credentials after a correct token arrives.
      record.credentialRejected = false;
      if (!enabled) {
        record.registered = false;
        record.agentId = undefined;
        record.verifiedAt = undefined;
        this.#clearReverifyInFlight(record);
        record.reachable = undefined;
        record.state = "detached";
        this.#publish(record);
      } else {
        record.failures = 0; // F-43: re-enable resets backoff so the needs-credentials poll / first retry is not delayed up to max by a stale failure count.
        // F-42: a manual re-enable must not strand an offline session (reachable===false retained).
        if (record.reachable === false) record.reachable = undefined;
        const previousState = record.state;
        record.state = this.#decide(record);
        // F-3: republishing an unchanged attached status drives spurious entrypoint
        // refreshes/races; publish only on an actual transition.
        if (record.state !== previousState) this.#publish(record);
        if (record.state === "attaching") this.#scheduleAttach(record, 0);
        else if (record.state === "attached") {
          this.#scheduleReverify(record);
        }
        // F-9: re-enable into needs-credentials must keep polling for a credential.
        else if (record.state === "needs-credentials") this.#scheduleRetry(record);
      }
    }
  }

  /** `substrate/steeringPause`. Unknown session -> typed error, no state created. Reflected in the next status. */
  setSteeringPaused(sessionId: string, paused: boolean): SubstrateAttachStatus {
    const record = this.#sessions.get(sessionId);
    if (record === undefined) throw new SubstrateUnknownSessionError(sessionId);
    record.steeringPaused = paused;
    record.state = this.#decide(record);
    this.#publish(record);
    return this.#statusOf(record);
  }

  /** A credential became available: clear any 401 rejection and re-run attach without a restart.
   *  Without `sessionId`, retries every session currently `needs-credentials`. */
  notifyCredentialAvailable(sessionId?: string): void {
    const targets =
      sessionId === undefined
        ? [...this.#sessions.values()].filter((r) => r.state === "needs-credentials")
        : [this.#sessions.get(sessionId)].filter((r) => r !== undefined);
    for (const record of targets) {
      if (record.state === "attached") continue;
      record.generation += 1; // F-26: invalidate any in-flight attach before rescheduling
      record.cancelScheduled?.();
      record.cancelScheduled = undefined;
      record.credentialRejected = false;
      record.failures = 0;
      record.reachable = undefined; // F-42: don't strand offline sessions on re-trigger
      record.state = this.#decide(record);
      this.#publish(record);
      if (record.state === "attaching") this.#scheduleAttach(record, 0);
      // F-3: a retained registered record deciding `attached` must re-verify on schedule,
      // not publish stale verifiedAt as fresh trust with no expiry timer (setEnabled parity).
      else if (record.state === "attached") this.#scheduleAttach(record, this.#reverifyDelayMs(record));
      // F-2: still no credential — the scheduled retry just cancelled must be
      // re-armed (handleSessionStart/setEnabled parity), or a credential
      // supplied later is never discovered.
      else if (record.state === "needs-credentials") this.#scheduleRetry(record);
    }
  }

  /** Manual re-trigger of the background sequence (e.g. bounded-backoff recovery point). No-op when attached. */
  retryNow(sessionId: string): SubstrateAttachStatus | undefined {
    const record = this.#sessions.get(sessionId);
    if (record === undefined) return undefined;
    if (record.state !== "attached") {
      record.generation += 1; // F-26: invalidate in-flight #runAttach, not only the timer
      record.cancelScheduled?.();
      record.credentialRejected = false; // F-2: manual retry after supplying a corrected credential
      record.reachable = undefined; // F-42: manual retry must schedule even from offline
      record.state = this.#decide(record);
      this.#publish(record);
      if (record.state === "attaching") this.#scheduleAttach(record, 0);
      else if (record.state === "attached") this.#scheduleAttach(record, this.#reverifyDelayMs(record)); // F-3: see notifyCredentialAvailable
    }
    return this.#statusOf(record);
  }

  /**
   * F-48: whether registration has verified the Substrate responder (HMAC proof in the
   * default register path) for this session — or, without a sessionId, for any session.
   * The auto-merged MCP entry must only be trusted after this gate passes; a bare toggle-on
   * must not let a loopback squatter on 7410 pose as the MCP server.
   */
  hasVerifiedAttach(sessionId: string): boolean {
    // F-24: per-session only — no no-arg overload. A missing/empty id never
    // inherits another session's verified attach (fail closed).
    if (sessionId === undefined || sessionId === "") return false;
    const record = this.#sessions.get(sessionId);
    return record !== undefined && this.#isStrictlyFreshlyVerified(record);
  }

  /** Strict freshness for the hasVerifiedAttach/MCP trust gate: interval expiry with NO in-flight retention — a stalled
   *  re-verify loses trust at the deadline, and `#runAttach` publishes the
   *  revocation at that point so the pooled entry is evicted. */
  #isStrictlyFreshlyVerified(record: SessionRecord): boolean {
    if (record.state !== "attached" || !record.registered || record.verifiedAt === undefined) return false;
    const interval = this.#deps.reverifyIntervalMs ?? SUBSTRATE_REVERIFY_INTERVAL_MS;
    if (!(interval > 0)) return false;
    const age = Date.now() - record.verifiedAt;
    // F-6: an in-flight re-verify gets probe+register timeouts of grace past
    // the interval — otherwise a routine probe (3s) + register (5s) starting
    // mid-window (500ms) can never settle before the 1s deadline and trust
    // flap/evict-reattach churns every cycle under real timers. No grace
    // when not in flight: expiry stays strict at verifiedAt+interval.
    return age >= 0 && age < interval;
  }

  /** F-5/F-16: re-verify starts mid-window, anchored to verifiedAt, not to
   *  schedule time — at `verifiedAt + interval/2`, so a routine probe/register
   *  settles well before the strict deadline and publishes nothing (no flap).
   *  A separate expiry timer armed by `#runAttach` still revokes at the exact
   *  deadline if the attempt stalls. */
  #reverifyDelayMs(record: SessionRecord): number {
    const interval = this.#deps.reverifyIntervalMs ?? SUBSTRATE_REVERIFY_INTERVAL_MS;
    if (record.verifiedAt === undefined || interval <= 0) return 0;
    const age = Date.now() - record.verifiedAt;
    if (age < 0) return 0; // F-3: future-dated proof re-verifies immediately
    const startAge = Math.floor(interval / 2); // F-16: mid-window start
    return Math.max(0, startAge - age);
  }

  /** Session end: drop the record. */
  endSession(sessionId: string): void {
    const record = this.#sessions.get(sessionId);
    if (record === undefined) return;
    record.generation += 1;
    record.cancelScheduled?.();
    record.cancelExpiry?.();
    record.cancelExpiry = undefined;
    this.#sessions.delete(sessionId);
  }

  dispose(): void {
    for (const sessionId of [...this.#sessions.keys()]) this.endSession(sessionId);
  }

  #isEnabled(): boolean {
    return this.#toggleEnabled && (this.#deps.enabled?.() ?? true);
  }

  /** F-6: a supplied credential dep is authoritative — its undefined (host env omitted the token) must not resurrect process.env. Only an absent dep falls back to process.env. */
  #credentialToken(): string | undefined {
    return this.#deps.credential !== undefined ? this.#deps.credential() : process.env[SUBSTRATE_TOKEN_ENV_VAR];
  }

  #hasCredential(record: SessionRecord): boolean {
    if (record.credentialRejected) return false;
    // 在场判定只以 hasCredential 依赖为准（见 deps 契约："Presence only; the
    // value is read separately via credential at register time"）。
    // F-3（review）：此前 F-44 让 credential() 有值时覆盖 hasCredential() === false，
    // 颠倒了契约优先级并破坏 spec 场景 11（无凭据 → needs-credentials）。
    // F-44 担心的"可用凭据被困在 needs-credentials"不会因此复现：生产接线
    // （kanbanos-protocol-entrypoint，F-43）从同一 env 通道同时派生两者，不会分叉；
    // needs-credentials 期间的重试轮询会重新读取在场判定；在场但值为空时，
    // #attachOnce 的注册时守卫仍失败关闭并重试。回归见 substrate-session.test.ts
    // 的 "F-3 (review)" 用例。
    if (this.#deps.hasCredential !== undefined) return this.#deps.hasCredential();
    const token = this.#credentialToken();
    return token !== undefined && token !== "";
  }

  #decide(record: SessionRecord): SubstrateAttachState {
    const hasCredential = this.#hasCredential(record);
    // F-5 (§7/§5 overlay over the unchanged base decision): a completed attempt whose responder answered but failed/absent attestation surfaces needs-credentials (subreason server-unverified on the amended wire; no bearer was sent), never offline — regardless of reachable. Missing credential still wins (hasCredential false above), so supply-credential remains the first next step.
    if (record.serverUnverified && hasCredential && this.#isEnabled()) return "needs-credentials";
    return decideSubstrateAttachState({
      enabled: this.#isEnabled(),
      hasCredential,
      reachable: record.reachable,
      registered: record.registered,
    });
  }

  #statusOf(record: SessionRecord): SubstrateAttachStatus {
    return {
      sessionId: record.sessionId,
      state: record.state,
      ...(record.state === "attached" && record.agentId !== undefined ? { agentId: record.agentId } : {}),
      ...(record.state === "needs-credentials" ? { subreason: this.#subreasonOf(record) } : {}),
      steeringPaused: record.steeringPaused,
    };
  }

  /** §5 overlay order: no token wins over a rejection flag or a stale attestation outcome. */
  #subreasonOf(record: SessionRecord): NonNullable<SubstrateAttachStatus["subreason"]> {
    const token = this.#credentialToken();
    if (token === undefined || token === "" || this.#deps.hasCredential?.() === false) return "missing";
    return record.credentialRejected ? "credentials-rejected" : "server-unverified";
  }

  #publish(record: SessionRecord): void {
    try {
      this.#deps.onStatus?.(this.#statusOf(record));
    } catch {
      // A status sink failure must never throw into session start or a toggle.
    }
  }

  #transition(record: SessionRecord): void {
    record.state = this.#decide(record);
    this.#publish(record);
  }

  /** F-12: whether a re-verification attempt currently owns this session (set before the expiry publish in #runAttach, cleared when the attempt settles). Lets MCP-trust refresh defer its live-entry verdict until the attempt settles instead of racing it. */
  isReverifyInFlight(sessionId: string): boolean {
    const record = this.#sessions.get(sessionId);
    return record !== undefined && record.reverifyInFlight;
  }

  #clearReverifyInFlight(record: SessionRecord): void {
    record.reverifyInFlight = false;
    record.reverifyGeneration = undefined;
  }

  /** F-2: a superseded in-flight re-verify (e.g. redundant setEnabled(true) bumped generation) must release the flag it owns and schedule a successor, or the session strands `attached` forever with no re-verification. No-op when a successor generation already owns the flag or is already scheduled. */
  #handleStaleReverify(record: SessionRecord, generation: number): void {
    if (this.#sessions.get(record.sessionId) !== record) return;
    if (record.reverifyGeneration !== generation || !record.reverifyInFlight) return;
    this.#clearReverifyInFlight(record);
    record.cancelExpiry?.(); // F-16: the stale attempt's deadline timer dies with it
    record.cancelExpiry = undefined;
    if (this.#isEnabled() && record.state === "attached") { const interval = this.#deps.reverifyIntervalMs ?? SUBSTRATE_REVERIFY_INTERVAL_MS; const expired = record.verifiedAt === undefined || Date.now() - record.verifiedAt >= interval; if (expired) this.#scheduleRetry(record); else this.#scheduleReverify(record); } // F-8: stale successor anchored to past verifiedAt would delay-0 tight-loop; back off with retry instead
  }

  /** F-3: schedule the periodic re-verify anchored to verifiedAt, unless one is already pending/in flight. */
  #scheduleReverify(record: SessionRecord): void {
    if (record.cancelScheduled !== undefined || record.reverifyInFlight) return;
    this.#scheduleAttach(record, this.#reverifyDelayMs(record));
  }

  #scheduleAttach(record: SessionRecord, delayMs: number): void {
    // F-3: never clear reverifyInFlight here — it only dedups re-verify
    // scheduling while an attempt is in flight; it does not retain freshness
    // (strict expiry in #isStrictlyFreshlyVerified, revocation publish in #runAttach).
    record.cancelScheduled?.();
    const generation = record.generation;
    record.cancelScheduled = this.#schedule(() => {
      record.cancelScheduled = undefined;
      if (record.generation !== generation || this.#sessions.get(record.sessionId) !== record) return;
      void this.#runAttach(record, generation).catch(() => undefined);
    }, delayMs);
  }

  #scheduleRetry(record: SessionRecord): void {
    const initial = this.#deps.retryInitialMs ?? DEFAULT_RETRY_INITIAL_MS;
    const max = this.#deps.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
    // F-71: saturate the failure counter at the exponent that already
    // exceeds max (bounded, never Infinity) instead of growing unboundedly.
    const capped = Math.min(record.failures, 32);
    const delay = Math.min(initial * 2 ** capped, max);
    record.failures = capped + 1;
    this.#scheduleAttach(record, delay);
  }

  async #runAttach(record: SessionRecord, generation: number): Promise<void> {
    try {
      await this.#runAttachAttempt(record, generation);
    } catch {
      // F-3: a throwing injectable enabled/credential/hasCredential getter
      // (re-read via #decide/#transition at entry) must not strand the
      // session attaching/needs-credentials with no timer — #scheduleAttach
      // swallows the rejection. Fail closed: release any re-verify this
      // generation owned and schedule a bounded retry (or a stale successor).
      try {
        if (record.generation !== generation || this.#sessions.get(record.sessionId) !== record) { this.#handleStaleReverify(record, generation); return; }
        this.#clearReverifyInFlight(record);
        record.cancelExpiry?.();
        record.cancelExpiry = undefined;
        // A getter throwing before the expiry timer was armed must not wedge an
        // expired proof attached forever: depart attached (publish non-attached
        // so MCP trust evicts) instead of only scheduling a retry that throws
        // at the same top-of-attempt site again. #transition re-reads the very
        // getters that threw, so fall back to a direct state+publish.
        if (record.state === "attached" && !this.#isStrictlyFreshlyVerified(record)) {
          record.registered = false;
          record.agentId = undefined;
          record.verifiedAt = undefined;
          record.reachable = undefined;
          try { this.#transition(record); } catch { record.state = "attaching"; this.#publish(record); }
        }
        let enabled = true;
        try { enabled = this.#isEnabled(); } catch { enabled = true; } // still throwing: retry backoff re-reads it later instead of stranding
        if (enabled) this.#scheduleRetry(record);
        else { record.state = "detached"; this.#publish(record); }
      } catch {
        try { this.#scheduleRetry(record); } catch { /* scheduling itself failed; leave state untouched */ }
      }
    }
  }

  async #runAttachAttempt(record: SessionRecord, generation: number): Promise<void> {
    const stale = () => record.generation !== generation || this.#sessions.get(record.sessionId) !== record;
    const url = this.#deps.substrateUrl?.() ?? SUBSTRATE_DEFAULT_URL;

    if (!this.#isEnabled()) {
      this.#clearReverifyInFlight(record);
      record.state = "detached";
      this.#publish(record);
      return;
    }
    // F-3: a scheduled retry (empty-token path below) may recover once the credential
    // value appears, even though credentialRejected made #hasCredential() false.
    if (record.credentialRejected) {
      const rawToken = this.#credentialToken();
      if (rawToken !== undefined && rawToken !== "") record.credentialRejected = false;
    }
    if (!this.#hasCredential(record)) {
      // F-3: clear retained verified attach so a later notify/retry cannot decide
      // `attached` (and publish trusted) on stale verifiedAt without a fresh proof.
      record.registered = false;
      record.agentId = undefined;
      record.verifiedAt = undefined;
      this.#clearReverifyInFlight(record);
      this.#transition(record); // needs-credentials; re-triggered by notifyCredentialAvailable
      // F-9: keep polling (bounded backoff) so a credential supplied while enabled
      // reattaches without toggle/restart; the empty-token retry below lands here
      // via credentialRejected and previously stranded with no reschedule.
      this.#scheduleRetry(record);
      return;
    }

    // F-85: a periodic re-verification of an attached session must not clear
    // registered/agentId/verifiedAt before the outcome is known — the entrypoint
    // refreshes MCP trust on every transition, so that churn evicted/re-added
    // the substrate entry every cycle (tool flap). While the proof is still fresh, keep serving the last verified
    // attach during probe/register and publish nothing. But expiry alone must
    // revoke: the re-verify timer fires at the deadline, so when the proof is
    // no longer strictly fresh at attempt start, publish a non-attached
    // transition BEFORE probing — the entrypoint then evicts the pooled MCP
    // entry at the deadline even if this attempt stalls against a squatter
    // (a successful re-verify re-publishes `attached` below). Only a failed
    // re-verify clears the verified attach.
    const wasAttached =
      record.state === "attached" && record.registered && record.agentId !== undefined;
    record.reverifyInFlight = wasAttached; // F-4: this generation owns the in-flight flag (scheduling dedup, no freshness retention)
    record.reverifyGeneration = wasAttached ? generation : undefined; // F-2: this generation owns the flag
    let expiryRevoked = false;
    const previousAgentId = record.agentId;
    const clearVerifiedAttach = () => {
      record.cancelExpiry?.(); // F-16: settled as failed — no deadline publish needed
      record.cancelExpiry = undefined;
      record.registered = false;
      record.agentId = undefined;
      record.verifiedAt = undefined;
      this.#clearReverifyInFlight(record);
    };
    if (!wasAttached) {
      record.reachable = undefined;
      clearVerifiedAttach();
      this.#transition(record); // attaching
    } else {
      record.reachable = true;
      // F-3: publish revocation at expiry, before the probe below can stall.
      // `>= interval` also covers the exact-boundary case the `<= interval`
      // strict gate still admits. reachable=undefined decides `attaching`.
      const interval = this.#deps.reverifyIntervalMs ?? SUBSTRATE_REVERIFY_INTERVAL_MS;
      const proofAge = record.verifiedAt === undefined ? undefined : Date.now() - record.verifiedAt;
      if (!this.#isStrictlyFreshlyVerified(record) || (proofAge !== undefined && interval > 0 && proofAge >= interval)) {
        expiryRevoked = true;
        record.verifiedAt = undefined; // F-8: clear stale proof so no gate/schedule anchors to it (previous agent kept in a local above)
        record.registered = false; // F-1: expiry revocation must not leave registered=true — decide() would republish attached (registered=>attached once reachable) instead of attaching, defeating deadline eviction
        record.reachable = undefined;
        this.#transition(record); // attaching — entrypoint evicts pooled MCP entry now
      }
    }

    // F-16: arm the deadline timer separately from the attempt-start check
    // above. The attempt started mid-window (proof still fresh, nothing
    // published); if it stalls past verifiedAt+interval this timer publishes
    // the revocation at the deadline. A success before that cancels it and
    // publishes nothing for an identical agent (no MCP-trust flap).
    if (wasAttached && !expiryRevoked && record.verifiedAt !== undefined) {
      const intervalMs = this.#deps.reverifyIntervalMs ?? SUBSTRATE_REVERIFY_INTERVAL_MS;
      if (intervalMs > 0) {
        const expiryDelayMs = Math.max(0, record.verifiedAt + intervalMs - Date.now());
        record.cancelExpiry = this.#schedule(() => {
          record.cancelExpiry = undefined;
          if (stale() || record.reverifyGeneration !== generation || record.state !== "attached") return;
          // F-4: match the attempt-start boundary — firing at exactly
          // verifiedAt+interval must publish, not return on the gate's
          // `age <= interval` admission and strand the stale entry.
          const proofAge = record.verifiedAt === undefined ? undefined : Date.now() - record.verifiedAt;
          if (this.#isStrictlyFreshlyVerified(record) && !(proofAge !== undefined && intervalMs > 0 && proofAge >= intervalMs)) return;
          expiryRevoked = true;
          record.verifiedAt = undefined; // F-8: see attempt-start expiry above
          record.registered = false; // F-1: deadline revocation clears registered too (see attempt-start expiry)
          record.reachable = undefined;
          this.#transition(record); // attaching — entrypoint evicts pooled MCP entry now
        }, expiryDelayMs);
      }
    }

    // F-4: re-read the credential value at attach time; an empty/absent token (race or
    // decoupled hasCredential/credential deps) fails closed instead of tokenless register.
    // F-2: the token also feeds the probe's HMAC responder proof (never the bearer itself).
    const registerToken = this.#credentialToken();
    const serverKeyFingerprint = this.#deps.serverKeyFingerprint?.(); // F-8: single read — probe and register attest with the same pin/token (a flipping getter must not desync them)
    // F-44: empty/absent token at register time is needs-credentials regardless
    // of the injected probe (the default probe also returns false for it,
    // which previously misclassified this as offline).
    if (registerToken === undefined || registerToken === "") {
      if (wasAttached) clearVerifiedAttach();
      record.credentialRejected = true;
      record.reachable = undefined;
      this.#transition(record);
      this.#scheduleRetry(record);
      return;
    }
    record.serverUnverified = false; // F-5: each completed attempt re-derives the attestation outcome; a stale unverified flag must not overlay a fresh attempt
    let reachable: boolean;
    let unverified = false;
    try {
      const probeResult = await this.#probe(url, SUBSTRATE_PROBE_TIMEOUT_MS, registerToken, serverKeyFingerprint);
      reachable = typeof probeResult === "boolean" ? probeResult : probeResult.reachable;
      unverified = typeof probeResult !== "boolean" && probeResult.unverified === true;
    } catch (error) {
      reachable = false;
      unverified = error instanceof SubstrateUnverifiedResponderError; // F-5: a probe that fails attestation (not merely reachability) threads server-unverified instead of offline
    }
    if (stale()) { this.#handleStaleReverify(record, generation); return; }
    record.reachable = reachable;
    if (!reachable) {
      if (wasAttached) clearVerifiedAttach(); // F-85: failed re-verify evicts only now
      record.serverUnverified = unverified;
      this.#transition(record); // offline, or needs-credentials/server-unverified when unverified (F-5)
      this.#scheduleRetry(record); // bounded-backoff re-attestation, as for offline (§7)
      return;
    }

    try {
      const { agentId } = await this.#register({
        sessionId: record.sessionId,
        url,
        token: registerToken,
        timeoutMs: SUBSTRATE_REGISTER_TIMEOUT_MS,
        ...(serverKeyFingerprint === undefined ? {} : { serverKeyFingerprint }), // F-8: same single read as the probe above
      });
      if (stale()) { this.#handleStaleReverify(record, generation); return; }
      // F-85: an identical re-registration
      // publishes nothing (no transition, no MCP-trust refresh / tool flap);
      // only a genuinely new attach (or a changed agentId) publishes.
      const sameAgent = wasAttached && agentId === previousAgentId;
      record.registered = true;
      record.verifiedAt = Date.now();
      record.agentId = agentId;
      record.cancelExpiry?.(); // F-16: settled before the deadline — cancel its timer
      record.cancelExpiry = undefined;
      record.failures = 0;
      // F-3: if expiry already revoked trust above, a same-agent success must
      // still publish `attached` so the entrypoint re-trusts/re-adds the entry.
      if (!sameAgent || expiryRevoked) this.#transition(record); // attached
      this.#clearReverifyInFlight(record); // F-3: this attempt settled; freshness is wall-clock again
      // F-66/F-2: never trust the one-time proof forever — re-probe/re-register
      // periodically, anchored to verifiedAt (not a full interval after the
      // register completed) so the next attempt starts at the deadline.
      this.#scheduleReverify(record);
    } catch (error) {
      if (stale()) { this.#handleStaleReverify(record, generation); return; }
      if (wasAttached) clearVerifiedAttach(); // F-85: failed re-verify evicts only now
      if (error instanceof SubstrateUnverifiedResponderError) {
        record.serverUnverified = true; // F-5: register's attestation failed — needs-credentials/server-unverified (§7), not offline; no bearer was sent
        record.reachable = false;
        this.#transition(record);
        this.#scheduleRetry(record);
        return;
      }
      if (error instanceof SubstrateCredentialRejectedError) {
        record.credentialRejected = true;
        record.reachable = undefined;
        this.#transition(record); // needs-credentials (no distinct state in the wire enum)
        // F-2: poll like the missing/empty-token branches so a corrected token
        // supplied without notifyCredentialAvailable/toggle re-attaches.
        this.#scheduleRetry(record);
        return;
      }
      if (error instanceof SubstrateTransportError) {
        record.serverUnverified = false; // F-3: attestation succeeded; post-transmission failure is transient (spec §7/§Timeouts: attaching, no subreason, same generation retried) — not server-unverified/needs-credentials
        record.reachable = undefined;
        this.#transition(record); // attaching
        this.#scheduleRetry(record);
        return;
      }
      record.reachable = false; // register timeout/failure is indistinguishable from unreachable
      this.#transition(record); // offline
      this.#scheduleRetry(record);
    }
  }
}

/**
 * Merge the built-in Substrate MCP entry into a session MCP config exactly once: an existing
 * `substrate` server (user-defined or previously merged) always wins, so re-assembly never
 * duplicates. The entry carries only the bearer env-var *name*, never a token value.
 */
export function mergeSubstrateMcpEntry<T extends { readonly type: string }>(
  servers: Record<string, T>,
  entry?: SubstrateMcpEntry,
): Record<string, T | SubstrateMcpEntry> {
  const safeServers =
    servers !== null && typeof servers === "object" && !Array.isArray(servers) ? servers : ({} as Record<string, T>);
  if (Object.prototype.hasOwnProperty.call(safeServers, SUBSTRATE_MCP_SERVER_NAME)) return { ...safeServers };
  // §7: with no explicit entry, install no direct-7410 default — return the
  // servers unchanged until the Main local-socket proxy lands. An explicit
  // entry is installed as given; prepared-session policy in
  // resolveEffectiveMcpConfiguration still removes/scrubs built-in 7410
  // entries before anything reaches a client.
  if (!entry) return { ...safeServers };
  // F-7: never mint a direct-7410 / SUBSTRATE_TOKEN-bearing entry — that shape is non-conforming (§7) and must be refused here, not installed for a later scrub to maybe remove.
  if (isBuiltInSubstrateMcpEntry(entry)) return { ...safeServers };
  return { [SUBSTRATE_MCP_SERVER_NAME]: entry, ...safeServers };
}

/**
 * Removal path (F-14): drop the built-in substrate entry (exact default shape) so a
 * toggle-off re-prepare evicts it from existing sessions. A user-defined same-name
 * server with a different shape is kept.
 */
/**
 * F-67/F-70 single eviction predicate, shared by removeSubstrateMcpEntry, mcp-config
 * re-prepare and the toolkit live-check. Provenance (plugin/built-in/explicit/file) is
 * irrelevant: any `substrate` entry that targets the loopback substrate address
 * (127.0.0.1/localhost/[::1]:7410, any path/spelling) or bears SUBSTRATE_TOKEN toward
 * it must be evicted on toggle-off, otherwise the MCP client presents the long-lived
 * token (or unauthenticated tools) to whatever squats 7410. Provably-distinct user
 * entries (stdio, or http to a non-7410 address) are kept. For live-status projections
 * without a URL, non-stdio transport cannot prove distinctness, so it is evictable.
 */
export function isBuiltInSubstrateMcpEntry(value: unknown, opts?: Parameters<typeof canonicalIsBuiltInSubstrateMcpEntry>[1]): boolean {
  return canonicalIsBuiltInSubstrateMcpEntry(value, opts);
}

/** F-4: fail-closed live check — URL-less connected projections count as still live. */
export function isProvablyLiveSubstrateMcpEntry(value: unknown, opts?: Parameters<typeof canonicalIsProvablyLiveSubstrateMcpEntry>[1]): boolean {
  return canonicalIsProvablyLiveSubstrateMcpEntry(value, opts);
}

export function removeSubstrateMcpEntry<T extends { readonly type: string }>(
  servers: Record<string, T>,
  opts?: Parameters<typeof canonicalIsBuiltInSubstrateMcpEntry>[1],
): Record<string, T> {
  const safeServers =
    servers !== null && typeof servers === "object" && !Array.isArray(servers) ? servers : ({} as Record<string, T>);
  // F-2/F-97: fail closed via the canonical predicate for EVERY entry name —
  // a renamed 7410/token-bearing entry must not survive toggle-off; only a
  // provably distinct target (stdio command or parseable non-7410 URL) is kept.
  const next = { ...safeServers };
  for (const name of Object.keys(next)) {
    if (isBuiltInSubstrateMcpEntry(next[name], opts)) delete next[name];
  }
  return next;
}
