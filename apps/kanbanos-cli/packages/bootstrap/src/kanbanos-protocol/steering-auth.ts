import { createHash, timingSafeEqual } from "node:crypto";
import type { SteeringRequest, SubstrateAttachStatus } from "@kanbanos/connectors";

/** F-10: atomic one-pass snapshot (see SubstrateSessionRegistry.steeringSenderSnapshot). */
export interface SteeringSenderSnapshot {
  readonly targetFound: boolean;
  readonly targetAttached: boolean;
  readonly targetPaused: boolean;
  readonly targetAgentId: string | undefined;
  readonly targetVerified: boolean;
  readonly ambiguousSender: boolean;
  readonly senderSessionId: string | undefined;
  readonly senderVerified: boolean;
  readonly steeringToken: string | undefined;
}

/** Minimal registry surface the production steering verifier needs (statuses + per-attach tokens). */
export interface SteeringSenderRegistry {
  listStatuses(): readonly SubstrateAttachStatus[];
  steeringTokenFor(sessionId: string): string | undefined;
  /** F-5/F-6: freshness gate — required; a registry that cannot report it fails closed below. */
  hasVerifiedAttach(sessionId: string): boolean;
  /** F-10: preferred atomic read; when present the verifier uses this single pass instead of separate list/token/freshness reads (no TOCTOU window, no duplicated ambiguity logic). */
  steeringSenderSnapshot?(fromAgentId: string, targetSessionId: string): SteeringSenderSnapshot;
}

/** Fixed-length digest compare: leaks neither token length nor content via timing. */
function tokenMatches(actual: string | undefined, expected: string | undefined): boolean {
  if (actual === undefined || actual === "" || expected === undefined || expected === "") return false;
  return timingSafeEqual(
    createHash("sha256").update(actual).digest(),
    createHash("sha256").update(expected).digest(),
  );
}

/**
 * Production `verifySteeringSender` (extracted from kanbanos-protocol-entrypoint.ts so the
 * security decision is directly testable): fail closed unless the claimed sender is a unique
 * attached local session presenting that session's per-attach steering token (constant-time).
 * A sender with no local attached record is never eligible: an invented
 * external `fromAgentId` carries no credential to check, so accepting it
 * token-less would let anyone able to call `substrate/steering` forge
 * external attribution and inject instructions into the target session.
 * Omitting the token for a known local sender also fails.
 */
export function verifyProductionSteeringSender(
  registry: SteeringSenderRegistry | undefined,
  request: SteeringRequest,
): boolean {
  if (registry === undefined) {
    return false;
  }
  // F-10: preferred path — one atomic registry pass (target freshness, sender
  // uniqueness/freshness and token read together, no TOCTOU, ambiguity rule
  // owned by the registry rather than duplicated here).
  if (typeof registry.steeringSenderSnapshot === "function") {
    const snap = registry.steeringSenderSnapshot(request.fromAgentId, request.targetSessionId);
    if (!snap.targetFound || !snap.targetAttached || snap.targetPaused) return false;
    if (snap.targetAgentId !== undefined && snap.targetAgentId === request.fromAgentId) return false;
    if (snap.ambiguousSender || snap.senderSessionId === undefined) return false;
    if (!snap.targetVerified || !snap.senderVerified) return false;
    if (request.fromAgentToken === undefined || request.fromAgentToken === "") return false;
    return tokenMatches(request.fromAgentToken, snap.steeringToken);
  }
  const statuses = registry.listStatuses();
  const target = statuses.find((status) => status.sessionId === request.targetSessionId);
  if (target?.agentId !== undefined && target.agentId === request.fromAgentId) return false;
  if (target === undefined || target.state !== "attached" || target.steeringPaused) return false;
  const senders = statuses.filter(
    (status) =>
      status.state === "attached" &&
      status.agentId === request.fromAgentId &&
      status.sessionId !== request.targetSessionId,
  );
  if (senders.length > 1) return false;
  if (senders.length === 0) {
    // No local attached record for the claimed sender: there is no sender
    // credential to verify against, so fail closed regardless of any token
    // presented (or omitted). Never accept invented external attribution.
    return false;
  }
  if (request.fromAgentToken === undefined || request.fromAgentToken === "") return false;
  // F-5: expired HMAC proof (target or sender) fails closed even while state is still `attached`.
  if (typeof registry.hasVerifiedAttach !== "function" || !registry.hasVerifiedAttach(request.targetSessionId) || !registry.hasVerifiedAttach(senders[0]!.sessionId)) return false;
  return tokenMatches(request.fromAgentToken, registry.steeringTokenFor(senders[0]!.sessionId));
}

export function createProductionVerifySteeringSender(
  getRegistry: () => SteeringSenderRegistry | undefined,
): (request: SteeringRequest) => boolean {
  return (request) => verifyProductionSteeringSender(getRegistry(), request);
}
