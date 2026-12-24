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
  // No atomic snapshot (test doubles / older embeddings): fall back to the
  // status-list + freshness + token reads, still fail-closed on every check
  // (F-26: refusing outright silently dropped all legitimate steering).
  const statuses = registry.listStatuses();
  const target = statuses.find((s) => s.sessionId === request.targetSessionId);
  if (target === undefined || target.state !== "attached" || target.steeringPaused) return false;
  if (target.agentId !== undefined && target.agentId === request.fromAgentId) return false;
  if (registry.hasVerifiedAttach(request.targetSessionId) !== true) return false;
  const senders = statuses.filter((s) => s.sessionId !== request.targetSessionId && s.state === "attached" && s.agentId === request.fromAgentId);
  if (senders.length !== 1) return false;
  const sender = senders[0]!;
  if (registry.hasVerifiedAttach(sender.sessionId) !== true) return false;
  if (request.fromAgentToken === undefined || request.fromAgentToken === "") return false;
  return tokenMatches(request.fromAgentToken, registry.steeringTokenFor(sender.sessionId));
}

export function createProductionVerifySteeringSender(
  getRegistry: () => SteeringSenderRegistry | undefined,
): (request: SteeringRequest) => boolean {
  return (request) => verifyProductionSteeringSender(getRegistry(), request);
}
