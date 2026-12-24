import { timingSafeEqual } from "node:crypto";
import type { SteeringRequest, SubstrateAttachStatus } from "@kanbanos/connectors";

/** Minimal registry surface the production steering verifier needs (statuses + per-attach tokens). */
export interface SteeringSenderRegistry {
  listStatuses(): readonly SubstrateAttachStatus[];
  steeringTokenFor(sessionId: string): string | undefined;
  /** F-5/F-6: freshness gate — required; a registry that cannot report it fails closed below. */
  hasVerifiedAttach(sessionId: string): boolean;
}

/**
 * Production `verifySteeringSender` (extracted from kanbanos-protocol-entrypoint.ts so the
 * security decision is directly testable): fail closed unless the claimed sender is a unique
 * attached local session presenting that session's per-attach steering token (constant-time).
 * An external Substrate-relayed sender (no local attached record) omits the
 * token per the wire schema and is eligible when the target is freshly
 * attached (message is framed untrusted data downstream); presenting any
 * token for a non-local sender, or omitting it for a known local sender, fails.
 */
export function verifyProductionSteeringSender(
  registry: SteeringSenderRegistry | undefined,
  request: SteeringRequest,
): boolean {
  if (registry === undefined) {
    return false;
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
    // External relayed sender: token-less per schema; a token presented for a
    // non-local claimed sender is unauthenticated. Target freshness still required.
    if (typeof registry.hasVerifiedAttach !== "function" || !registry.hasVerifiedAttach(request.targetSessionId)) return false;
    return request.fromAgentToken === undefined || request.fromAgentToken === "";
  }
  if (request.fromAgentToken === undefined || request.fromAgentToken === "") return false;
  // F-5: expired HMAC proof (target or sender) fails closed even while state is still `attached`.
  if (typeof registry.hasVerifiedAttach !== "function" || !registry.hasVerifiedAttach(request.targetSessionId) || !registry.hasVerifiedAttach(senders[0]!.sessionId)) return false;
  const expected = registry.steeringTokenFor(senders[0]!.sessionId);
  if (expected === undefined || expected === "") return false;
  const actualBuf = Buffer.from(request.fromAgentToken);
  const expectedBuf = Buffer.from(expected);
  return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
}

export function createProductionVerifySteeringSender(
  getRegistry: () => SteeringSenderRegistry | undefined,
): (request: SteeringRequest) => boolean {
  return (request) => verifyProductionSteeringSender(getRegistry(), request);
}
