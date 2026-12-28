/**
 * Main's Live Session Steering consumer (specs/phoenix-supervision.md §6 and "Steering consumer
 * contract"): the only place a request is verified, allowlisted, deduplicated and handed to a session.
 *
 * Intake verifies and holds a request in memory; the session's CLI takes it at its next turn
 * boundary. The id hash is persisted at that hand-over, before anything is shown or injected.
 */
import { verify } from "node:crypto";
import type {
  KanbanOSSteeringApplication,
  KanbanOSSteeringDropReason,
  KanbanOSSteeringReceiveResult,
  KanbanOSSteeringRequest,
  KanbanOSSteeringSender,
} from "@kanbanos/shared/kanbanos-protocol-toolkit";
import { parseEd25519PublicKey } from "./substrate-attestation.js";
import type { FetchFabricAgents } from "./substrate-fabric.js";
import {
  encodeSteeringFields,
  steeringIdHash,
  type SteeringIdStore,
} from "./substrate-steering-store.js";

export const STEERING_DOMAIN_TAG = "kanbanos-substrate-steering/v1";
export const STEERING_MAX_PENDING = 16;
const CLOCK_SKEW_MS = 60_000;
/** The signer's 5-minute bound plus the skew allowance. */
const MAX_FUTURE_MS = 6 * 60_000;

/** The bytes a sender signs. */
export function steeringSigningPayload(request: Omit<KanbanOSSteeringRequest, "signature">): Buffer {
  return Buffer.from(
    encodeSteeringFields([
      STEERING_DOMAIN_TAG,
      request.requestId,
      request.targetSessionId,
      request.fromAgentId,
      request.message,
      request.expiresAt,
    ]),
    "utf8",
  );
}

interface PendingSteering extends KanbanOSSteeringApplication {
  readonly expiresAtMs: number;
}

/** Per-session steering state, discarded with the session. */
export interface SteeringState {
  /** Default empty: every sender is refused until the user adds it. */
  readonly trustedSenders: Set<string>;
  pending: PendingSteering[];
  /** Handed out by the last drain; only these may be released. */
  applying: Set<string>;
  paused: boolean;
  /** Bumped on each pause, so a request that arrived before it never applies after it. */
  pauseEpoch: number;
}

export function createSteeringState(): SteeringState {
  return {
    trustedSenders: new Set(),
    pending: [],
    applying: new Set(),
    paused: false,
    pauseEpoch: 0,
  };
}

/** The registry's view of a session, read live. */
export interface SteeringTarget {
  readonly sessionId: string;
  readonly state: string;
  readonly agentId: string | undefined;
  /** Changes whenever the session leaves `attached`. */
  readonly generation: number;
  readonly grant: { readonly token: string; readonly fingerprint: string } | undefined;
  readonly steering: SteeringState;
}

export type SubstrateSteeringErrorCode = "unknown-sender" | "fabric-unavailable";

export class SubstrateSteeringError extends Error {
  override readonly name = "SubstrateSteeringError";
  constructor(readonly code: SubstrateSteeringErrorCode) {
    super(code);
  }
}

export interface SteeringGateOptions {
  readonly url: string;
  readonly lookup: (sessionId: string) => SteeringTarget | undefined;
  /** Absent: nothing can be persisted, so nothing is applied. */
  readonly store: SteeringIdStore | undefined;
  readonly fetchAgents: FetchFabricAgents;
  readonly warn: (message: string, error?: unknown) => void;
  readonly now?: () => number;
}

export interface SteeringGate {
  receive(request: KanbanOSSteeringRequest): Promise<KanbanOSSteeringReceiveResult>;
  drain(sessionId: string, visible: boolean): Promise<KanbanOSSteeringApplication[]>;
  release(sessionId: string, requestIds: readonly string[]): Promise<void>;
  senders(target: SteeringTarget): Promise<KanbanOSSteeringSender[]>;
  setTrusted(target: SteeringTarget, agentId: string, trusted: boolean): Promise<void>;
  /** Discards held requests; nothing is queued across a pause or a detach. */
  drop(
    target: SteeringTarget,
    reason: KanbanOSSteeringDropReason,
    matches?: (fromAgentId: string) => boolean,
  ): void;
}

export function createSteeringGate(options: SteeringGateOptions): SteeringGate {
  const now = options.now ?? Date.now;
  // Intake and drain run one at a time: duplicate checks stay atomic and a flood cannot fan out.
  let queue: Promise<unknown> = Promise.resolve();
  function serialized<T>(operation: () => Promise<T>): Promise<T> {
    const run = queue.then(operation);
    queue = run.catch(() => {});
    return run;
  }

  /** Records a drop without the message or the sender-chosen ids. */
  function record(sessionId: string, requestId: string, reason: KanbanOSSteeringDropReason): void {
    options.warn(
      `[substrate] steering dropped: ${reason} (${steeringIdHash(sessionId, requestId).slice(0, 12)})`,
    );
  }

  function expired(expiresAtMs: number): boolean {
    return expiresAtMs < now() - CLOCK_SKEW_MS;
  }

  function fabricAgents(target: SteeringTarget) {
    const { grant } = target;
    if (grant === undefined) throw new SubstrateSteeringError("fabric-unavailable");
    return options.fetchAgents({
      url: options.url,
      token: grant.token,
      fingerprint: grant.fingerprint,
    });
  }

  /** Every other registered Agent; a session never steers itself. */
  async function registry(target: SteeringTarget) {
    try {
      const agents = await fabricAgents(target);
      return agents.filter((agent) => agent.agentId !== target.agentId);
    } catch (error) {
      options.warn("[substrate] agent registry unavailable", error);
      throw new SubstrateSteeringError("fabric-unavailable");
    }
  }

  async function verified(
    target: SteeringTarget,
    request: KanbanOSSteeringRequest,
    expiresAtMs: number,
  ): Promise<boolean> {
    if (!Number.isFinite(expiresAtMs) || expired(expiresAtMs)) return false;
    if (expiresAtMs > now() + MAX_FUTURE_MS) return false;
    try {
      // Fetched per request: a deregistered or rotated key stops verifying at once.
      const matches = (await fabricAgents(target)).filter(
        (agent) => agent.agentId === request.fromAgentId,
      );
      const key = matches.length === 1 ? parseEd25519PublicKey(matches[0]!.publicKey) : null;
      return (
        key !== null &&
        verify(
          null,
          steeringSigningPayload(request),
          key,
          Buffer.from(request.signature, "base64url"),
        )
      );
    } catch (error) {
      options.warn("[substrate] steering sender verification unavailable", error);
      return false;
    }
  }

  async function intake(
    request: KanbanOSSteeringRequest,
    arrival: { readonly pauseEpoch: number; readonly generation: number },
    target: SteeringTarget,
  ): Promise<KanbanOSSteeringDropReason | undefined> {
    const { steering } = target;
    const blocked = (): KanbanOSSteeringDropReason | undefined => {
      if (options.lookup(target.sessionId) !== target) return "unknown-session";
      if (target.state !== "attached" || target.generation !== arrival.generation) {
        return "detached";
      }
      if (steering.paused || steering.pauseEpoch !== arrival.pauseEpoch) return "paused";
      return undefined;
    };
    const before = blocked();
    if (before) return before;
    if (request.fromAgentId === target.agentId) return "self";
    const expiresAtMs = Date.parse(request.expiresAt);
    const signed = await verified(target, request, expiresAtMs);
    const after = blocked();
    if (after) return after;
    if (!signed) return "unverified-sender";
    if (!steering.trustedSenders.has(request.fromAgentId)) return "untrusted-sender";
    if (steering.pending.some((held) => held.requestId === request.requestId)) return "duplicate";
    if (options.store === undefined) return "persist-failed";
    let known: "free" | "duplicate" | "full";
    try {
      known = await options.store.check(target.sessionId, request.requestId);
    } catch (error) {
      options.warn("[substrate] steering id store unreadable", error);
      return "persist-failed";
    }
    if (known === "duplicate") return "duplicate";
    if (known === "full") return "idempotency-full";
    const late = blocked();
    if (late) return late;
    if (steering.pending.length >= STEERING_MAX_PENDING) return "queue-full";
    const { requestId, fromAgentId, message } = request;
    steering.pending.push({ requestId, fromAgentId, message, expiresAtMs });
    return undefined;
  }

  return {
    receive(request) {
      // Captured on arrival: a pause or detach while this waits its turn still drops it.
      const target = options.lookup(request.targetSessionId);
      const arrival = target && {
        pauseEpoch: target.steering.paused ? -1 : target.steering.pauseEpoch,
        generation: target.generation,
      };
      return serialized(async () => {
        const reason =
          target && arrival ? await intake(request, arrival, target) : "unknown-session";
        const { requestId } = request;
        if (reason === undefined) return { status: "accepted", requestId };
        record(request.targetSessionId, requestId, reason);
        return { status: "dropped", requestId, reason };
      });
    },

    drain(sessionId, visible) {
      return serialized(async () => {
        const target = options.lookup(sessionId);
        if (target === undefined) return [];
        const { steering, generation } = target;
        const { pauseEpoch } = steering;
        const held = steering.pending;
        steering.pending = [];
        steering.applying = new Set();
        const stale = (): boolean =>
          options.lookup(sessionId) !== target ||
          target.state !== "attached" ||
          target.generation !== generation ||
          steering.paused ||
          steering.pauseEpoch !== pauseEpoch;
        const applications: KanbanOSSteeringApplication[] = [];
        for (const { expiresAtMs, ...application } of held) {
          const drop = (reason: KanbanOSSteeringDropReason) =>
            record(sessionId, application.requestId, reason);
          // Checked before the persist, so a runtime that cannot show it consumes no slot.
          if (!visible) drop("visibility-unavailable");
          else if (stale()) drop(steering.paused ? "paused" : "detached");
          else if (!steering.trustedSenders.has(application.fromAgentId)) drop("untrusted-sender");
          else if (expired(expiresAtMs)) drop("unverified-sender");
          else {
            try {
              const reserved = await options.store!.reserve(
                sessionId,
                application.requestId,
                expiresAtMs + CLOCK_SKEW_MS,
              );
              if (reserved === "reserved") applications.push(application);
              else drop(reserved === "full" ? "idempotency-full" : reserved);
            } catch (error) {
              options.warn("[substrate] steering id could not be persisted", error);
              drop("persist-failed");
            }
          }
        }
        // A pause, detach or removal that landed during a write wins.
        const survivors = applications.filter(
          (application) => !stale() && steering.trustedSenders.has(application.fromAgentId),
        );
        const withdrawn = applications.filter((application) => !survivors.includes(application));
        if (withdrawn.length > 0) {
          const ids = withdrawn.map((application) => application.requestId);
          for (const id of ids) record(sessionId, id, steering.paused ? "paused" : "detached");
          await options
            .store!.release(sessionId, ids)
            .catch((error: unknown) => options.warn("[substrate] steering release failed", error));
        }
        steering.applying = new Set(survivors.map((application) => application.requestId));
        return survivors;
      });
    },

    release(sessionId, requestIds) {
      return serialized(async () => {
        const applying = options.lookup(sessionId)?.steering.applying;
        // Only ids just handed out: releasing anything else would reopen it to replay.
        const ids = requestIds.filter((id) => applying?.delete(id));
        if (ids.length === 0) return;
        for (const id of ids) record(sessionId, id, "visibility-unavailable");
        await options.store!.release(sessionId, ids);
      });
    },

    async senders(target) {
      const agents = await registry(target);
      const trusted = target.steering.trustedSenders;
      const listed: KanbanOSSteeringSender[] = agents.map((agent) => ({
        agentId: agent.agentId,
        ...(agent.name ? { name: agent.name } : {}),
        trusted: trusted.has(agent.agentId),
      }));
      // A deregistered sender stays listed so the user can still remove it.
      for (const agentId of trusted) {
        if (!listed.some((sender) => sender.agentId === agentId)) {
          listed.push({ agentId, trusted: true });
        }
      }
      return listed;
    },

    async setTrusted(target, agentId, trusted) {
      if (!trusted) {
        target.steering.trustedSenders.delete(agentId);
        this.drop(target, "untrusted-sender", (from) => from === agentId);
        return;
      }
      const agents = await registry(target);
      if (options.lookup(target.sessionId) !== target) {
        throw new SubstrateSteeringError("fabric-unavailable");
      }
      if (!agents.some((agent) => agent.agentId === agentId)) {
        throw new SubstrateSteeringError("unknown-sender");
      }
      target.steering.trustedSenders.add(agentId);
    },

    drop(target, reason, matches = () => true) {
      const { steering } = target;
      steering.pending = steering.pending.filter((held) => {
        if (!matches(held.fromAgentId)) return true;
        record(target.sessionId, held.requestId, reason);
        return false;
      });
    },
  };
}
