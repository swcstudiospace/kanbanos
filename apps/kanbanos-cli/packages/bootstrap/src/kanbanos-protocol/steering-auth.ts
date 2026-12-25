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
  readonly senderGeneration?: number | undefined;
  readonly targetGeneration?: number | undefined;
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
  // F-8: always hash and compare both sides (empty/missing coerced to "") so emptiness is not leaked by an early return skipping the hashing work; the non-empty requirement is applied to the compare result.
  const matched = timingSafeEqual(
    createHash("sha256").update(actual ?? "").digest(),
    createHash("sha256").update(expected ?? "").digest(),
  );
  return matched && actual !== undefined && actual !== "" && expected !== undefined && expected !== "";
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
    // F-66: the snapshot contract itself guarantees senderVerified implies a
    // present token — require it explicitly here instead of relying on
    // tokenMatches' downstream empty check.
    if (!snap.targetVerified || !snap.senderVerified) return false;
    // F-10: no separate hasVerifiedAttach reads — wall-clock freshness
    // re-reads between snapshot and token compare reintroduce the TOCTOU
    // (expiry between calls) the atomic snapshot eliminated and make the
    // boundary verdict clock-dependent. Freshness is decided inside the
    // single synchronous snapshot pass; the optional second pass below only
    // re-validates that same atomic verdict (generations + verified flags).
    let trustedToken = snap.steeringToken;
    // Fail closed when generations are absent: a snapshot impl omitting
    // them would otherwise skip the re-check and authenticate on a single
    // pass that can race session reuse.
    if (snap.senderGeneration === undefined || snap.targetGeneration === undefined) return false;
    // F-17: incarnation re-check — a second snapshot must name the same
    // sender/target generations and still verify, or the session was reused.
    {
      const again = registry.steeringSenderSnapshot(request.fromAgentId, request.targetSessionId);
      if (again.senderGeneration !== snap.senderGeneration || again.targetGeneration !== snap.targetGeneration || again.senderSessionId !== snap.senderSessionId || !tokenMatches(again.steeringToken, snap.steeringToken) || (request.fromAgentToken !== undefined && request.fromAgentToken !== "" && (!tokenMatches(request.fromAgentToken, snap.steeringToken) || !tokenMatches(request.fromAgentToken, again.steeringToken))) || again.targetAgentId !== snap.targetAgentId) return false; // F-10: second pass re-validates the REQUEST token against both snapshots, not registry-vs-registry only
      if (!again.targetFound || !again.targetAttached || again.targetPaused || again.ambiguousSender || !again.targetVerified || !again.senderVerified) return false;
      if (again.targetAgentId !== undefined && again.targetAgentId === request.fromAgentId) return false;
      if (again.senderSessionId === undefined || again.steeringToken === undefined || again.steeringToken === "") return false;
      trustedToken = again.steeringToken;
    }
    if (trustedToken === undefined || trustedToken === "") return false;
    if (request.fromAgentToken === undefined || request.fromAgentToken === "") return false;
    return tokenMatches(request.fromAgentToken, trustedToken);
  }
  // F-1: no atomic snapshot => fail closed. Separate listStatuses /
  // hasVerifiedAttach / steeringTokenFor reads would reintroduce the TOCTOU
  // window (freshness/token changing between reads) the snapshot path
  // exists to remove, so a registry without steeringSenderSnapshot never
  // authenticates — even for a unique verified sender presenting its token.
  return false;
}

export function createProductionVerifySteeringSender(
  getRegistry: () => SteeringSenderRegistry | undefined,
): (request: SteeringRequest) => boolean {
  return (request) => verifyProductionSteeringSender(getRegistry(), request);
}
