import { timingSafeEqual } from "node:crypto";
import type { SteeringRequest, SubstrateAttachStatus } from "@kanbanos/connectors";

/** Minimal registry surface the production steering verifier needs (statuses + per-attach tokens). */
export interface SteeringSenderRegistry {
  listStatuses(): readonly SubstrateAttachStatus[];
  steeringTokenFor(sessionId: string): string | undefined;
  /** F-5: freshness gate when the registry can report it — a sender/target whose HMAC proof passed the re-verify deadline must fail closed. */
  hasVerifiedAttach?(sessionId: string): boolean;
}

/**
 * Production `verifySteeringSender` (extracted from kanbanos-protocol-entrypoint.ts so the
 * security decision is directly testable): fail closed unless the claimed sender is a unique
 * attached local session presenting that session's per-attach steering token (constant-time).
 * An invented external agentId with any non-empty token is NOT authenticated — there is no
 * local record whose secret could be checked, so unknown senders are rejected.
 */
export function verifyProductionSteeringSender(
  registry: SteeringSenderRegistry | undefined,
  request: SteeringRequest,
): boolean {
  if (registry === undefined || request.fromAgentToken === undefined || request.fromAgentToken === "") {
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
  if (senders.length !== 1) return false;
  // F-5: expired HMAC proof (target or sender) fails closed even while state is still `attached`.
  if (registry.hasVerifiedAttach !== undefined && (!registry.hasVerifiedAttach(request.targetSessionId) || !registry.hasVerifiedAttach(senders[0]!.sessionId))) return false;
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
