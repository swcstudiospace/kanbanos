import { SubstrateSessionRegistry } from "@kanbanos/connectors";
import { describe, expect, it } from "vitest";
import { verifyProductionSteeringSender } from "../src/kanbanos-protocol/steering-auth.js";

const tasks: { run: () => void; cancelled: boolean }[] = [];
const schedule = (run: () => void) => {
  const t = { run, cancelled: false };
  tasks.push(t);
  return () => { t.cancelled = true; };
};
async function settle() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
async function flushAttach(registry: SubstrateSessionRegistry, id: string) {
  registry.handleSessionStart(id);
  for (const t of tasks.splice(0)) if (!t.cancelled) t.run();
  await settle();
}

describe("production verifySteeringSender (F-1/F-7)", () => {
  it("rejects invented external senders, accepts only the unique local sender's token", async () => {
    const registry = new SubstrateSessionRegistry({
      hasCredential: () => true,
      credential: () => "test-token",
      probe: async () => true,
      register: async ({ sessionId }) => ({ agentId: `agent:${sessionId}` }),
      schedule: schedule as never,
    });
    await flushAttach(registry, "s1");
    await flushAttach(registry, "s2");
    const token = registry.steeringTokenFor("s2");
    const base = { targetSessionId: "s1", message: "hi" } as const;
    // F-1: invented external agentId + arbitrary token must fail closed.
    expect(verifyProductionSteeringSender(registry, { ...base, requestId: "r1", fromAgentId: "agent:evil", fromAgentToken: "any" })).toBe(false);
    expect(verifyProductionSteeringSender(registry, { ...base, requestId: "r2", fromAgentId: "agent:evil" })).toBe(false); // external token-less sender has no credential to verify: fail closed
    // Claim an external id instead of a local session id, no token:
    expect(verifyProductionSteeringSender(registry, { ...base, requestId: "r3", fromAgentId: "agent:s2" })).toBe(false);
    // Local sender with wrong / correct token (constant-time):
    expect(verifyProductionSteeringSender(registry, { ...base, requestId: "r4", fromAgentId: "agent:s2", fromAgentToken: "wrong" })).toBe(false);
    expect(verifyProductionSteeringSender(registry, { ...base, requestId: "r5", fromAgentId: "agent:s2", fromAgentToken: token })).toBe(true);
    // Self-steering and missing registry fail closed:
    expect(verifyProductionSteeringSender(registry, { ...base, requestId: "r6", fromAgentId: "agent:s1", fromAgentToken: token })).toBe(false);
    expect(verifyProductionSteeringSender(undefined, { ...base, requestId: "r7", fromAgentId: "agent:s2", fromAgentToken: token })).toBe(false);
    // End-to-end through the registry intake with the production verifier wired in:
    const wired = new SubstrateSessionRegistry({
      hasCredential: () => true, credential: () => "test-token", probe: async () => true,
      register: async ({ sessionId }) => ({ agentId: `agent:${sessionId}` }),
      schedule: schedule as never,
      verifySteeringSender: (r) => verifyProductionSteeringSender(wired, r),
    });
    await flushAttach(wired, "s1"); await flushAttach(wired, "s2");
    expect(wired.receiveSteering({ ...base, requestId: "rx", fromAgentId: "agent:evil", fromAgentToken: "any" })).toMatchObject({ status: "dropped", reason: "unauthenticated" });
    expect(wired.receiveSteering({ ...base, requestId: "rext", fromAgentId: "agent:external" })).toMatchObject({ status: "dropped", reason: "unauthenticated" }); // external token-less: no sender credential, fail closed
    expect(wired.receiveSteering({ ...base, requestId: "ry", fromAgentId: "agent:s2", fromAgentToken: wired.steeringTokenFor("s2") })).toMatchObject({ status: "accepted" });
  });

  it("snapshot path rejects empty/missing fromAgentToken (parity with fallback path)", () => {
    const snapshotRegistry = (steeringToken: string | undefined) => ({
      listStatuses: () => [],
      steeringTokenFor: () => undefined,
      hasVerifiedAttach: () => true,
      steeringSenderSnapshot: () => ({
        targetFound: true,
        targetAttached: true,
        targetPaused: false,
        targetAgentId: "agent:s1",
        targetVerified: true,
        ambiguousSender: false,
        senderSessionId: "s2",
        senderVerified: true,
        steeringToken,
        // F-65: real registries always supply generations — the mock must
        // too, or the incarnation re-check (second snapshot pass) is skipped.
        senderGeneration: 1,
        targetGeneration: 1,
      }),
    });
    const base = { targetSessionId: "s1", fromAgentId: "agent:s2", message: "hi" } as const;
    // Missing/empty token rejected even when the snapshot token is also empty/undefined.
    expect(verifyProductionSteeringSender(snapshotRegistry(undefined), { ...base, requestId: "e1" })).toBe(false);
    expect(verifyProductionSteeringSender(snapshotRegistry(undefined), { ...base, requestId: "e2", fromAgentToken: "" })).toBe(false);
    expect(verifyProductionSteeringSender(snapshotRegistry(""), { ...base, requestId: "e3", fromAgentToken: "" })).toBe(false);
    expect(verifyProductionSteeringSender(snapshotRegistry("real-token"), { ...base, requestId: "e4", fromAgentToken: "" })).toBe(false);
    // Control: the correct non-empty token still verifies via the snapshot path.
    expect(verifyProductionSteeringSender(snapshotRegistry("real-token"), { ...base, requestId: "e5", fromAgentToken: "real-token" })).toBe(true);
  });

  it("F-65: incarnation re-check rejects when generations change between snapshot passes", () => {
    const base = { targetSessionId: "s1", fromAgentId: "agent:s2", fromAgentToken: "real-token", requestId: "g1", message: "hi" } as const;
    const snapFor = (senderGeneration: number, targetGeneration: number) => ({
      targetFound: true, targetAttached: true, targetPaused: false, targetAgentId: "agent:s1",
      targetVerified: true, ambiguousSender: false, senderSessionId: "s2", senderVerified: true,
      steeringToken: "real-token", senderGeneration, targetGeneration,
    });
    const registryWith = (snaps: ReturnType<typeof snapFor>[]) => {
      let calls = 0;
      return {
        listStatuses: () => [], steeringTokenFor: () => undefined, hasVerifiedAttach: () => true,
        steeringSenderSnapshot: () => snaps[Math.min(calls++, snaps.length - 1)]!,
      };
    };
    // Same generations on both passes: verifies.
    expect(verifyProductionSteeringSender(registryWith([snapFor(1, 1), snapFor(1, 1)]), base)).toBe(true);
    // Sender incarnation changed between passes (session reused): reject.
    expect(verifyProductionSteeringSender(registryWith([snapFor(1, 1), snapFor(2, 1)]), base)).toBe(false);
    // Target incarnation changed between passes: reject.
    expect(verifyProductionSteeringSender(registryWith([snapFor(1, 1), snapFor(1, 2)]), base)).toBe(false);
  });

  it("fails closed without steeringSenderSnapshot even when hasVerifiedAttach retains proof", () => {
    const legacyRegistry = {
      listStatuses: () => [
        { sessionId: "s1", state: "attached" as const, steeringPaused: false, agentId: "agent:s1" },
        { sessionId: "s2", state: "attached" as const, steeringPaused: false, agentId: "agent:s2" },
      ],
      steeringTokenFor: () => "real-token",
      hasVerifiedAttach: () => true, // in-flight-retained proof must not authenticate
    };
    expect(verifyProductionSteeringSender(legacyRegistry, { targetSessionId: "s1", fromAgentId: "agent:s2", fromAgentToken: "real-token", requestId: "e6", message: "hi" })).toBe(false);
  });
});
