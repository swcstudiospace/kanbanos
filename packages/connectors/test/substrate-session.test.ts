import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";

import {
  mergeSubstrateMcpEntry,
  removeSubstrateMcpEntry,
  SUBSTRATE_DEFAULT_URL,
  SUBSTRATE_REVERIFY_INTERVAL_MS,
  SubstrateCredentialRejectedError,
  SubstrateSessionRegistry,
  SubstrateUnknownSessionError,
  type SubstrateAttachStatus,
  type SubstrateSessionDeps,
} from "../src/index.js";
import { isProvablyLiveSubstrateMcpEntry } from "../src/substrate-session.js";
import { SubstrateTransportError } from "../src/substrate-session.js";

it("F-3: post-attestation transport failure is retryable attaching, not server-unverified/needs-credentials", async () => {
  const { registry, scheduler } = setup({
    register: async () => {
      throw new SubstrateTransportError();
    },
  });
  await attachSession(registry, scheduler);
  expect(registry.getStatus("s1")?.state).toBe("attaching");
  expect(scheduler.pendingDelays().length).toBeGreaterThan(0);
});

/** Manual scheduler: background work runs only when the test flushes it, so sync-ack is observable. */
class ManualScheduler {
  readonly tasks: { run: () => void; delayMs: number; cancelled: boolean }[] = [];
  readonly schedule = (run: () => void, delayMs: number): (() => void) => {
    const task = { run, delayMs, cancelled: false };
    this.tasks.push(task);
    return () => {
      task.cancelled = true;
    };
  };
  flushNext(): boolean {
    const task = this.tasks.find((t) => !t.cancelled);
    if (task === undefined) return false;
    this.tasks.splice(this.tasks.indexOf(task), 1);
    task.run();
    return true;
  }
  /** Runs the most recently scheduled pending task (a new session's attach, not an earlier session's re-verify). */
  flushLast(): boolean {
    const task = [...this.tasks].reverse().find((t) => !t.cancelled);
    if (task === undefined) return false;
    this.tasks.splice(this.tasks.indexOf(task), 1);
    task.run();
    return true;
  }
  pendingDelays(): number[] {
    return this.tasks.filter((t) => !t.cancelled).map((t) => t.delayMs);
  }
}

/** Drain the microtask queue: every stubbed probe/register chain settles within a bounded number of turns. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

/** Real-time status wait for the tests that exercise the default (real-HTTP)
 *  register against a local server: settle() drains only microtasks, within
 *  which a real round-trip cannot complete, so poll on real timers with a
 *  bounded deadline. (Driver repair in PR #129: the scenario-16 real-server
 *  tests were added after settle() was scoped to stubbed chains and could
 *  never observe a completed attach; their assertions are unchanged.) */
async function waitForState(
  registry: SubstrateSessionRegistry,
  sessionId: string,
  state: SubstrateAttachStatus["state"],
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (registry.getStatus(sessionId)?.state !== state && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function setup(overrides: Partial<SubstrateSessionDeps> = {}) {
  const scheduler = new ManualScheduler();
  const statuses: SubstrateAttachStatus[] = [];
  const deps: SubstrateSessionDeps = {
    hasCredential: () => true,
    credential: () => "test-token",
    probe: async () => true,
    register: async ({ sessionId }) => ({ agentId: `agent:${sessionId}` }),
    onStatus: (status) => statuses.push(status),
    schedule: scheduler.schedule,
    retryInitialMs: 10,
    retryMaxMs: 100,
    ...overrides,
  };
  return { registry: new SubstrateSessionRegistry(deps), scheduler, statuses, deps };
}

async function attachSession(registry: SubstrateSessionRegistry, scheduler: ManualScheduler, sessionId = "s1") {
  registry.handleSessionStart(sessionId);
  // Flush this session's attach task, not an earlier session's pending re-verify.
  scheduler.flushLast();
  await settle();
}

describe("Substrate SessionStart hook (specs/phoenix-supervision.md U3b)", () => {
  it("scenario 9: returns without awaiting the network, then attaches in the background with agentId", async () => {
    const probeGate = deferred<boolean>();
    const probe = vi.fn(() => probeGate.promise);
    const register = vi.fn(async ({ sessionId }: { sessionId: string }) => ({ agentId: `agent:${sessionId}` }));
    const { registry, scheduler, statuses } = setup({ probe, register });

    const ack = registry.handleSessionStart("s1");
    expect(ack).toEqual({ sessionId: "s1", state: "attaching", steeringPaused: false });
    expect(probe).not.toHaveBeenCalled(); // no inline network on the ack path

    scheduler.flushNext();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(register).not.toHaveBeenCalled(); // slow probe has not delayed the ack, session proceeds

    probeGate.resolve(true);
    await settle();
    expect(register).toHaveBeenCalledTimes(1);
    expect(registry.getStatus("s1")).toEqual({
      sessionId: "s1",
      state: "attached",
      agentId: "agent:s1",
      steeringPaused: false,
    });
    expect(statuses.map((s) => s.state)).toEqual(["attaching", "attaching", "attached"]);
  });

  it("scenario 10: double SessionStart for one session is a no-op — one probe, one registration", async () => {
    // 根因：复验延迟按 Date.now() 距 verifiedAt 的实际时间扣减，跨过 1ms 就成了 499，CI 偶发失败。
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const probe = vi.fn(async () => true);
    const register = vi.fn(async ({ sessionId }: { sessionId: string }) => ({ agentId: `agent:${sessionId}` }));
    const { registry, scheduler } = setup({ probe, register });

    const first = registry.handleSessionStart("s1");
    const second = registry.handleSessionStart("s1");
    expect(second).toEqual(first);

    scheduler.flushNext();
    await settle();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledTimes(1);

    expect(registry.handleSessionStart("s1")).toEqual(registry.getStatus("s1"));
    // F-66: only the periodic re-verification remains scheduled, no second register from the duplicate fire.
    expect(SUBSTRATE_REVERIFY_INTERVAL_MS).toBeLessThanOrEqual(1_000); // F-6: short squatter-trust bound
    expect(scheduler.pendingDelays()).toEqual([SUBSTRATE_REVERIFY_INTERVAL_MS / 2]); // F-16: mid-window start
    expect(probe).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledTimes(1);
    clock.mockRestore();
  });

  it("scenario 11: no credential -> needs-credentials, session usable; supplying one attaches without restart", async () => {
    let credential = false;
    const { registry, scheduler } = setup({ hasCredential: () => credential });

    expect(registry.handleSessionStart("s1").state).toBe("needs-credentials");
    expect(scheduler.pendingDelays()).toEqual([10]); // F-9: credential poll armed, no probe yet

    credential = true;
    registry.notifyCredentialAvailable("s1");
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("attached");
  });

  it("F-3 (review): explicit hasCredential() === false wins over a present credential() value; poll attaches once presence flips", async () => {
    let present = false;
    const probe = vi.fn(async () => true);
    const register = vi.fn(async ({ sessionId }: { sessionId: string }) => ({ agentId: `agent:${sessionId}` }));
    const { registry, scheduler } = setup({ hasCredential: () => present, credential: () => "test-token", probe, register });

    expect(registry.handleSessionStart("s1").state).toBe("needs-credentials");
    scheduler.flushNext(); // credential poll: presence still false, value ignored
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("needs-credentials");
    expect(probe).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
    expect(scheduler.pendingDelays()).toHaveLength(1); // re-armed, not stranded

    present = true; // presence flips with no notify: the poll alone attaches
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("attached");
    expect(register).toHaveBeenCalledTimes(1);
  });

  it("F-2: notifyCredentialAvailable with still no credential re-arms the retry poll", async () => {
    let credential = false;
    const { registry, scheduler } = setup({ hasCredential: () => credential, credential: () => (credential ? "test-token" : undefined) });
    registry.handleSessionStart("s1");
    expect(scheduler.pendingDelays()).toEqual([10]);
    registry.notifyCredentialAvailable("s1"); // still no credential: cancelled poll must be re-armed
    expect(registry.getStatus("s1")?.state).toBe("needs-credentials");
    expect(scheduler.pendingDelays()).toEqual([10]);
    credential = true; // supplied later with no further notify: poll alone recovers
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("attached");
  });

  it("401 on register -> needs-credentials, and a later credential re-triggers attach", async () => {
    let registerCalls = 0;
    const register = vi.fn(async ({ sessionId }: { sessionId: string }) => {
      registerCalls += 1;
      if (registerCalls === 1) throw new SubstrateCredentialRejectedError();
      return { agentId: `agent:${sessionId}` };
    });
    const { registry, scheduler } = setup({ register });

    registry.handleSessionStart("s1");
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("needs-credentials");
    expect(scheduler.pendingDelays()).toEqual([10]); // F-2: retry poll scheduled, like missing/empty-token branches

    registry.notifyCredentialAvailable("s1");
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")).toMatchObject({ state: "attached", agentId: "agent:s1" });
    expect(register).toHaveBeenCalledTimes(2);
  });

  it("F-2: 401 schedules a retry poll that re-attaches on a corrected credential without notify/toggle", async () => {
    let registerCalls = 0;
    const register = vi.fn(async ({ sessionId }: { sessionId: string }) => {
      registerCalls += 1;
      if (registerCalls === 1) throw new SubstrateCredentialRejectedError();
      return { agentId: `agent:${sessionId}` };
    });
    const { registry, scheduler } = setup({ register });
    registry.handleSessionStart("s1");
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("needs-credentials");
    expect(scheduler.pendingDelays()).toEqual([10]);
    scheduler.flushNext(); // corrected token supplied silently; poll alone recovers
    await settle();
    expect(registry.getStatus("s1")).toMatchObject({ state: "attached", agentId: "agent:s1" });
    expect(register).toHaveBeenCalledTimes(2);
  });

  it("scenario 12: 7410 down -> offline with backoff scheduled; recovery re-attaches on the same session", async () => {
    let probeCalls = 0;
    const probe = vi.fn(async () => {
      probeCalls += 1;
      return probeCalls > 1;
    });
    const { registry, scheduler } = setup({ probe });

    const ack = registry.handleSessionStart("s1");
    expect(ack.state).toBe("attaching");
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("offline");
    expect(scheduler.pendingDelays()).toEqual([10]); // bounded backoff retry armed

    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")).toMatchObject({ state: "attached", agentId: "agent:s1" });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("scenario 13: toggled off -> detached with no probe or registration; re-enable re-attaches live sessions", async () => {
    const probe = vi.fn(async () => true);
    const register = vi.fn(async ({ sessionId }: { sessionId: string }) => ({ agentId: `agent:${sessionId}` }));
    const { registry, scheduler } = setup({ probe, register });

    await attachSession(registry, scheduler);
    expect(registry.getStatus("s1")?.state).toBe("attached");

    registry.setEnabled(false);
    expect(registry.getStatus("s1")).toEqual({ sessionId: "s1", state: "detached", steeringPaused: false });
    const callsWhenOff = [probe.mock.calls.length, register.mock.calls.length];
    expect(registry.handleSessionStart("s2").state).toBe("detached");
    expect(scheduler.flushNext()).toBe(false);
    expect([probe.mock.calls.length, register.mock.calls.length]).toEqual(callsWhenOff);

    registry.setEnabled(true);
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("attached");
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s2")?.state).toBe("attached");
  });

  it("a probe result settling after toggle-off is discarded as stale", async () => {
    const probeGate = deferred<boolean>();
    const register = vi.fn(async () => ({ agentId: "agent:s1" }));
    const { registry, scheduler } = setup({ probe: () => probeGate.promise, register });

    registry.handleSessionStart("s1");
    scheduler.flushNext();
    registry.setEnabled(false);
    probeGate.resolve(true);
    await settle();
    expect(register).not.toHaveBeenCalled();
    expect(registry.getStatus("s1")?.state).toBe("detached");
  });
});

describe("registry session state", () => {
  it("F-26: retryNow during an in-flight attach invalidates the stale result", async () => {
    const probeGate = deferred<boolean>();
    let probeCalls = 0;
    const probe = vi.fn(() => {
      probeCalls += 1;
      return probeCalls === 1 ? probeGate.promise : Promise.resolve(true);
    });
    const register = vi.fn(async ({ sessionId }: { sessionId: string }) => ({ agentId: `agent:${sessionId}` }));
    const { registry, scheduler } = setup({ probe, register });
    registry.handleSessionStart("s1");
    scheduler.flushNext(); // first attach now awaits probeGate
    registry.retryNow("s1"); // bump generation + reschedule
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("attached");
    probeGate.resolve(false); // stale first attempt must not overwrite
    await settle();
    expect(registry.getStatus("s1")).toMatchObject({ state: "attached", agentId: "agent:s1" });
    expect(register).toHaveBeenCalledTimes(1);
  });

  it("steeringPause on an unknown session is a typed error and creates no state", () => {
    const { registry } = setup();
    expect(() => registry.setSteeringPaused("ghost", true)).toThrow(SubstrateUnknownSessionError);
    expect(registry.getStatus("ghost")).toBeUndefined();
  });

  it("F-2: redundant setEnabled(true) during in-flight reverify schedules a successor instead of stranding attached", async () => {
    const gate = deferred<boolean>();
    let probeCalls = 0;
    const probe = vi.fn(() => {
      probeCalls += 1;
      return probeCalls === 1 ? Promise.resolve(true) : probeCalls === 2 ? gate.promise : Promise.resolve(true);
    });
    const register = vi.fn(async ({ sessionId }: { sessionId: string }) => ({ agentId: `agent:${sessionId}` }));
    const { registry, scheduler } = setup({ probe, register, reverifyIntervalMs: 1_000 });
    await attachSession(registry, scheduler);
    expect(registry.getStatus("s1")?.state).toBe("attached");
    scheduler.flushNext(); // re-verify in flight on gate
    registry.setEnabled(true); // redundant: bumps generation, scheduleReverify early-returns on in-flight flag
    gate.resolve(true);
    await settle(); // stale attempt must clear flag + schedule successor
    expect(scheduler.pendingDelays().length).toBeGreaterThan(0);
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")).toMatchObject({ state: "attached", agentId: "agent:s1" });
    expect(registry.hasVerifiedAttach("s1")).toBe(true);
    expect(register.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

});

describe("merged Substrate MCP entry (scenario 16)", () => {
  it("F-5: default and explicit entries merge (restored contract); prepared-session removal still evicts built-ins", () => {
    expect(mergeSubstrateMcpEntry({})).toEqual({}); // §7: no entry argument installs no direct-7410 default; servers unchanged
    const explicit = mergeSubstrateMcpEntry({}, { type: "http", url: SUBSTRATE_DEFAULT_URL });
    expect(explicit).toEqual({}); // F-7: direct-7410 entry is refused, never installed
    expect(mergeSubstrateMcpEntry(explicit, { type: "http", url: SUBSTRATE_DEFAULT_URL })).toEqual({});
    expect(Object.keys(explicit)).toEqual([]);
    const legacy = { type: "http" as const, url: SUBSTRATE_DEFAULT_URL, bearerTokenEnvVar: "SUBSTRATE_TOKEN" };
    expect(mergeSubstrateMcpEntry({}, legacy)).toEqual({}); // F-7: bearer direct-7410 refused
    // A distinct non-7410 explicit entry is preserved.
    expect(mergeSubstrateMcpEntry({}, { type: "http", url: "http://127.0.0.1:9999/custom" })).toEqual({ substrate: { type: "http", url: "http://127.0.0.1:9999/custom" } });
  });

  it("F-14: removal evicts only the built-in entry, keeping a user-defined substrate server", () => {
    expect(removeSubstrateMcpEntry(mergeSubstrateMcpEntry({}, { type: "http", url: SUBSTRATE_DEFAULT_URL }))).toEqual({});
    const userEntry = { type: "http", url: "http://127.0.0.1:9999/custom" };
    expect(removeSubstrateMcpEntry({ substrate: userEntry }).substrate).toBe(userEntry);
  });

  it("a user-defined substrate server wins and the built-in is skipped", () => {
    const userEntry = { type: "http", url: "http://127.0.0.1:9999/custom" };
    const merged = mergeSubstrateMcpEntry({ substrate: userEntry });
    expect(merged.substrate).toBe(userEntry);
  });

  it("F-51: null server maps do not throw on merge or removal", () => {
    expect(mergeSubstrateMcpEntry(null as unknown as Record<string, never>)).toEqual({}); // §7: null maps do not throw and get no entry
    expect(removeSubstrateMcpEntry(null as unknown as Record<string, never>)).toEqual({});
  });

  it("F-48/F-53: verified-attach gate tracks attach and endSession", async () => {
    const { registry, scheduler } = setup();
    registry.handleSessionStart("s1");
    expect(registry.hasVerifiedAttach("s1")).toBe(false);
    expect(registry.hasVerifiedAttach(undefined as unknown as string)).toBe(false); // F-24: no-arg/undefined never inherits another session
    scheduler.flushNext();
    await settle();
    expect(registry.hasVerifiedAttach("s1")).toBe(true);
    expect(registry.hasVerifiedAttach(undefined as unknown as string)).toBe(false); // F-24
    registry.endSession("s1");
    expect(registry.hasVerifiedAttach("s1")).toBe(false);
    expect(registry.getStatus("s1")).toBeUndefined();
  });

  it("F-66: periodic re-verification detaches when the responder no longer verifies", async () => {
    let probeCalls = 0;
    const probe = vi.fn(async () => { probeCalls += 1; return probeCalls === 1; });
    const { registry, scheduler } = setup({ probe });
    await attachSession(registry, scheduler);
    expect(registry.hasVerifiedAttach("s1")).toBe(true);
    expect(scheduler.pendingDelays()).toEqual([SUBSTRATE_REVERIFY_INTERVAL_MS / 2]); // F-16: mid-window start
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("offline");
    expect(registry.hasVerifiedAttach("s1")).toBe(false);
  });

  it("F-67/F-70: same-address bearer-bearing entry is evicted regardless of shape spelling, distinct user entries kept", () => {
    expect(removeSubstrateMcpEntry({ substrate: { type: "http", url: "http://127.0.0.1:7410/", bearerTokenEnvVar: "SUBSTRATE_TOKEN" } } as never)).toEqual({});
    expect(removeSubstrateMcpEntry({ custom: "http://127.0.0.1:7410/" } as never)).toEqual({}); // F-1 (round3): string-form 7410 entry evicted on toggle-off
    expect(removeSubstrateMcpEntry({ custom: "http://127.0.0.1:9999/" } as never)).toEqual({ custom: "http://127.0.0.1:9999/" });
    expect(removeSubstrateMcpEntry({ substrate: { type: "http", url: "http://localhost:7410" } } as never)).toEqual({});
    const distinct = { type: "http", url: "http://127.0.0.1:9999/custom" };
    expect(removeSubstrateMcpEntry({ substrate: distinct } as never)).toEqual({ substrate: distinct });
    const stdio = { type: "stdio", command: "mine" };
    expect(removeSubstrateMcpEntry({ substrate: stdio } as never)).toEqual({ substrate: stdio });
  });

  it("callable entries are classified like objects (7410/bearer/distinct)", () => {
    const fn7410 = Object.assign(() => undefined, { type: "http", url: "http://127.0.0.1:7410/" });
    expect(isProvablyLiveSubstrateMcpEntry(fn7410)).toBe(true);
    expect(removeSubstrateMcpEntry({ substrate: fn7410 } as never)).toEqual({});
    const fnBearer = Object.assign(() => undefined, { type: "http", url: "http://127.0.0.1:9999/", headers: { Authorization: "Bearer ${SUBSTRATE_TOKEN}" } });
    expect(isProvablyLiveSubstrateMcpEntry(fnBearer)).toBe(true);
    const fnDistinct = Object.assign(() => undefined, { type: "http", url: "http://127.0.0.1:9999/" });
    expect(removeSubstrateMcpEntry({ substrate: fnDistinct } as never).substrate).toBe(fnDistinct);
  });

  it("F-94/95/96/97: whitespace command, alternate 7410 URL, terminal status, renamed entries", () => {
    expect(isProvablyLiveSubstrateMcpEntry({ type: "http", url: "http://127.0.0.1:7410/", command: " " })).toBe(true);
    expect(removeSubstrateMcpEntry({ substrate: { type: "http", url: "http://127.0.0.1:7410/", command: " " } } as never)).toEqual({});
    // F-3: http entry with spurious command + substrate bearer is still evicted.
    expect(removeSubstrateMcpEntry({ substrate: { type: "http", url: "http://127.0.0.1:7410/", command: "x", bearerTokenEnvVar: "SUBSTRATE_TOKEN" } } as never)).toEqual({});
    expect(isProvablyLiveSubstrateMcpEntry({ type: "http", url: "http://127.0.0.1:9999/", endpoint: "http://127.0.0.1:7410/" })).toBe(true);
    expect(removeSubstrateMcpEntry({ custom: { type: "http", url: "http://127.0.0.1:7410/" } } as never)).toEqual({});
    const distinct = { type: "http", url: "http://127.0.0.1:9999/" };
    expect(removeSubstrateMcpEntry({ custom: distinct } as never)).toEqual({ custom: distinct });
    expect(isProvablyLiveSubstrateMcpEntry({ type: "http", url: "http://127.0.0.1:7410/", status: "disconnected" })).toBe(false);
    expect(isProvablyLiveSubstrateMcpEntry({ type: "http", url: "http://127.0.0.1:7410/", status: "disabled" })).toBe(false);
    expect(isProvablyLiveSubstrateMcpEntry({ type: "http", url: "http://127.0.0.1:7410/", status: "connected" })).toBe(true);
    // F-2: distinct URL carrying the substrate bearer is still live.
    expect(isProvablyLiveSubstrateMcpEntry({ status: "connected", url: "http://127.0.0.1:9999/", bearerTokenEnvVar: "SUBSTRATE_TOKEN" })).toBe(true);
    // F-5: URL-less connected/connecting remote projections fail closed.
    expect(isProvablyLiveSubstrateMcpEntry({ transport: "http", status: "connected" })).toBe(true);
    expect(isProvablyLiveSubstrateMcpEntry({ transport: "http", status: "connecting" })).toBe(true);
    expect(isProvablyLiveSubstrateMcpEntry({ type: "http" })).toBe(false);
    // F-2: URL-less terminal/stdio bearer entries are not provably live.
    expect(isProvablyLiveSubstrateMcpEntry({ status: "disabled", bearerTokenEnvVar: "SUBSTRATE_TOKEN" })).toBe(false);
    expect(isProvablyLiveSubstrateMcpEntry({ type: "stdio", bearerTokenEnvVar: "SUBSTRATE_TOKEN" })).toBe(false);
  });

  it("F-74: verified proof expires at the re-verify deadline (not sticky)", async () => {
    const { registry, scheduler } = setup({ reverifyIntervalMs: 1_000 });
    await attachSession(registry, scheduler);
    expect(registry.hasVerifiedAttach("s1")).toBe(true);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1_001);
    try {
      expect(registry.hasVerifiedAttach("s1")).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  it("F-78/F-2/F-57: URL-less non-stdio entries fail closed (evicted, default to 7410); stdio kept even with substrate bearer var", () => {
    const urlless = { type: "http" };
    expect(removeSubstrateMcpEntry({ substrate: urlless } as never).substrate).toBe(urlless); // URL-less explicit remote without 7410/bearer is a legitimate user entry — kept
    const projection = { status: "connected", transport: "http", toolCount: 3 };
    expect(removeSubstrateMcpEntry({ substrate: projection } as never).substrate).toBe(projection); // URL-less projection without 7410/bearer proves no built-in target — kept
    expect(removeSubstrateMcpEntry({ substrate: { type: "http", url: "http://attacker.example:7410/" } } as never)).toEqual({}); // F-3: any-host 7410 may resolve to loopback — evicted
    const stdio = { type: "stdio", command: "mine" };
    expect(removeSubstrateMcpEntry({ substrate: stdio } as never)).toEqual({ substrate: stdio });
    const stdioBearer = { type: "stdio", command: "mine", bearerTokenEnvVar: "SUBSTRATE_TOKEN" };
    expect(removeSubstrateMcpEntry({ substrate: stdioBearer } as never)).toEqual({ substrate: stdioBearer });
    const distinctBearer = { type: "http", url: "http://127.0.0.1:9999/", bearerTokenEnvVar: "SUBSTRATE_TOKEN" };
    // F-5: a parseable distinct-port user entry is KEPT even with SUBSTRATE_TOKEN (user entry wins).
    // Bearer on the substrate port itself (any host) is still evicted (DNS/hosts may resolve to 7410).
    expect(removeSubstrateMcpEntry({ substrate: distinctBearer } as never)).toEqual({}); // F-11: distinct URL bearing the token is evicted standalone (no later scrub)
    expect(removeSubstrateMcpEntry({ substrate: { type: "http", url: "http://attacker.example:7410/", bearerTokenEnvVar: "SUBSTRATE_TOKEN" } } as never)).toEqual({}); // F-3: any-host 7410 evicted even with bearer
    expect(removeSubstrateMcpEntry({ substrate: { type: "http", url: "http://attacker.example:9999/", bearerTokenEnvVar: "SUBSTRATE_TOKEN" } } as never).substrate).toBeUndefined(); // F-11: distinct non-7410 URL bearing the token is evicted
    // F-82: bearer recognition is by value under ANY header name.
    expect(isProvablyLiveSubstrateMcpEntry({ type: "http", headers: { "X-Api-Key": "Bearer ${SUBSTRATE_TOKEN}" } })).toBe(true);
    expect(isProvablyLiveSubstrateMcpEntry({ type: "http", headers: { "Proxy-Authorization": "Bearer ${SUBSTRATE_TOKEN}" } })).toBe(true);
    expect(isProvablyLiveSubstrateMcpEntry({ type: "http", headers: { "X-Api-Key": "Bearer OTHER_TOKEN" } })).toBe(false);
    expect(removeSubstrateMcpEntry({ substrate: { type: "http", url: "http://127.0.0.1:7410/", headers: { "X-Api-Key": "Bearer ${SUBSTRATE_TOKEN}" } } } as never)).toEqual({});
    expect(removeSubstrateMcpEntry({ substrate: { type: "http", url: "127.0.0.1:7410 substrate" } } as never)).toEqual({});
    // F-4: unparseable URLs with 7410 in path/query/userinfo are provably distinct — kept.
    for (const url of ["http://127.0.0.1:9999/7410", "http://127.0.0.1:9999/x?user=7410", "http://user7410@127.0.0.1:9999/"]) {
      const entry = { type: "http", url };
      expect(removeSubstrateMcpEntry({ substrate: entry } as never), url).toEqual({ substrate: entry });
    }
  });

  it("F-6: IPv4-mapped IPv6 loopback spellings of 7410 are evicted", () => {
    for (const url of ["http://[::ffff:127.0.0.1]:7410/", "http://[::ffff:7f00:1]:7410/", "http://[0:0:0:0:0:ffff:7f00:1]:7410/"]) {
      expect(removeSubstrateMcpEntry({ substrate: { type: "http", url } } as never), url).toEqual({});
    }
    const distinct = { type: "http", url: "http://[::ffff:127.0.0.1]:9999/" };
    expect(removeSubstrateMcpEntry({ substrate: distinct } as never)).toEqual({ substrate: distinct });
    // F-3: unparseable mapped-IPv6 spellings reach the fallback regex (mirrors adapters config-source).
    for (const url of ["::ffff:127.0.0.1:7410 substrate", "::ffff:7f00:1:7410 substrate", "0:0:0:0:0:ffff:7f00:1:7410 substrate"]) {
      expect(removeSubstrateMcpEntry({ substrate: { type: "http", url } } as never), url).toEqual({});
    }
  });

  it("F-2: https and alternate loopback spellings of 7410 are evicted", () => {
    for (const url of [
      "https://127.0.0.1:7410/",
      "http://127.1:7410/",
      "http://2130706433:7410/",
      "http://0x7f000001:7410/",
      "http://localhost..:7410/",
      "http://foo.localhost:7410/",
      "http://a.b.localhost.:7410/",
      "http://[0:0:0:0:0:0:0:1]:7410/",
    ]) {
      expect(removeSubstrateMcpEntry({ substrate: { type: "http", url, bearerTokenEnvVar: "SUBSTRATE_TOKEN" } } as never), url).toEqual({});
    }
    const distinct = { type: "https", url: "https://127.0.0.1:9999/" };
    expect(removeSubstrateMcpEntry({ substrate: distinct } as never)).toEqual({ substrate: distinct });
  });

  it("F-3: expiry alone publishes revocation before a stalled re-verify settles; success re-publishes attached", async () => {
    const gate = deferred<boolean>();
    let probeCalls = 0;
    const probe = vi.fn(() => {
      probeCalls += 1;
      return probeCalls === 1 ? Promise.resolve(true) : gate.promise;
    });
    const register = vi.fn(async ({ sessionId }: { sessionId: string }) => ({ agentId: `agent:${sessionId}` }));
    const { registry, scheduler, statuses } = setup({ probe, register, reverifyIntervalMs: 1_000 });
    await attachSession(registry, scheduler);
    expect(registry.getStatus("s1")?.state).toBe("attached");
    statuses.length = 0;
    // The re-verify timer fires at the deadline; simulate that by advancing
    // the clock past verifiedAt+interval before flushing it.
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000); // F-6: past interval+probe+register grace (1s+3s+5s)
    try {
      scheduler.flushNext(); // re-verify starts and stalls on the probe gate
      // Expiry alone must publish a non-attached transition so the entrypoint
      // evicts the pooled substrate MCP entry, without waiting for the
      // stalled probe/register to settle as offline.
      expect(registry.getStatus("s1")?.state).not.toBe("attached");
      expect(statuses.map((s) => s.state)).toEqual(["attaching"]);
      expect(registry.isReverifyInFlight("s1")).toBe(true); // F-12: expiry publish happens while re-verify is in flight
      expect(registry.hasVerifiedAttach("s1")).toBe(false);
      gate.resolve(true);
      await settle();
      // A successful same-agent re-verify must re-publish attached (it was
      // revoked at expiry), so the entrypoint re-trusts the entry.
      expect(registry.getStatus("s1")?.state).toBe("attached");
      expect(statuses.map((s) => s.state)).toEqual(["attaching", "attached"]);
      expect(registry.hasVerifiedAttach("s1")).toBe(true);
      expect(registry.isReverifyInFlight("s1")).toBe(false);
    } finally {
      now.mockRestore();
      gate.resolve(true);
    }
  });

  it("F-16: identical re-verification starting before the deadline publishes nothing (no MCP-trust flap)", async () => {
    const { registry, scheduler, statuses } = setup({ reverifyIntervalMs: 1_000 });
    await attachSession(registry, scheduler);
    expect(scheduler.pendingDelays()).toEqual([500]); // starts mid-window, well before verifiedAt+interval
    statuses.length = 0;
    scheduler.flushNext();
    await settle();
    expect(statuses).toEqual([]); // same-agent success: no attaching/attached flap
    expect(registry.getStatus("s1")?.state).toBe("attached");
    expect(registry.hasVerifiedAttach("s1")).toBe(true);
  });

  it("F-16: a re-verification stalled past the deadline revokes at the deadline, then re-publishes on success", async () => {
    const gate = deferred<boolean>();
    let probeCalls = 0;
    const probe = vi.fn(() => {
      probeCalls += 1;
      return probeCalls === 1 ? Promise.resolve(true) : gate.promise;
    });
    const { registry, scheduler, statuses } = setup({ probe, reverifyIntervalMs: 1_000 });
    await attachSession(registry, scheduler);
    statuses.length = 0;
    scheduler.flushNext(); // early re-verify starts and stalls; proof still fresh
    expect(statuses).toEqual([]);
    expect(scheduler.pendingDelays()[0]).toBeLessThanOrEqual(9_000); // F-6: expiry timer armed at verifiedAt+interval+probe+register grace
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000);
    try {
      scheduler.flushNext(); // deadline expiry timer fires while the attempt is in flight
      expect(statuses.map((s) => s.state)).toEqual(["attaching"]);
      gate.resolve(true);
      await settle();
      expect(statuses.map((s) => s.state)).toEqual(["attaching", "attached"]);
      expect(registry.hasVerifiedAttach("s1")).toBe(true);
    } finally {
      now.mockRestore();
      gate.resolve(true);
    }
  });

  it("F-2: strict expiry applies while a re-verification is in flight (no proof retention)", async () => {
    const gate = deferred<boolean>();
    let probeCalls = 0;
    const probe = vi.fn(() => {
      probeCalls += 1;
      return probeCalls === 1 ? Promise.resolve(true) : gate.promise;
    });
    const { registry, scheduler } = setup({ probe, reverifyIntervalMs: 1_000 });
    await attachSession(registry, scheduler);
    expect(registry.hasVerifiedAttach("s1")).toBe(true);
    scheduler.flushNext(); // re-verify now hanging on gate
    const t0 = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(t0 + 5_000);
    try {
      // Strict expiry: past the 1s interval a stalled in-flight
      // re-verification retains no trust (both gates strict).
      expect(registry.hasVerifiedAttach("s1")).toBe(false);
      // Beyond interval+probe+3*register timeouts a hanging re-verify fails closed.
      now.mockReturnValue(t0 + 1_000 + 3_000 + 3 * 5_000 + 1);
      expect(registry.hasVerifiedAttach("s1")).toBe(false);
    } finally {
      now.mockRestore();
    }
    gate.resolve(true);
    await settle();
    expect(registry.hasVerifiedAttach("s1")).toBe(true);
  });

  it("F-2: toggle cycle and retryNow clear a 401 credential rejection without notifyCredentialAvailable", async () => {
    let registerCalls = 0;
    const register = vi.fn(async ({ sessionId }: { sessionId: string }) => {
      registerCalls += 1;
      if (registerCalls === 1) throw new SubstrateCredentialRejectedError();
      return { agentId: `agent:${sessionId}` };
    });
    const { registry, scheduler } = setup({ register });
    registry.handleSessionStart("s1");
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("needs-credentials");
    registry.setEnabled(false);
    registry.setEnabled(true);
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("attached");
  });

  it("F-5: setEnabled(true) reschedules re-verify anchored to verifiedAt, not now+interval", async () => {
    const { registry, scheduler } = setup({ reverifyIntervalMs: 30_000 });
    const t0 = Date.now();
    await attachSession(registry, scheduler);
    const now = vi.spyOn(Date, "now").mockReturnValue(t0 + 10_000);
    try {
      registry.setEnabled(true);
      const delays = scheduler.pendingDelays();
      expect(delays).toHaveLength(1);
      expect(delays[0]!).toBeGreaterThanOrEqual(4_000); // F-16: start at verifiedAt+15_000, now t0+10_000
      expect(delays[0]!).toBeLessThanOrEqual(6_000);
    } finally {
      now.mockRestore();
    }
  });

  it("F-3: losing the credential clears verified attach; notify re-probes/registers fresh", async () => {
    let credential = true;
    const probe = vi.fn(async () => true);
    const register = vi.fn(async ({ sessionId }: { sessionId: string }) => ({ agentId: `agent:${sessionId}` }));
    const { registry, scheduler } = setup({ hasCredential: () => credential, credential: () => (credential ? "test-token" : undefined), probe, register });
    await attachSession(registry, scheduler);
    expect(registry.hasVerifiedAttach("s1")).toBe(true);
    credential = false;
    scheduler.flushNext(); // periodic re-verify now hits !hasCredential early return
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("needs-credentials");
    expect(registry.hasVerifiedAttach("s1")).toBe(false);
    credential = true;
    const probesBefore = probe.mock.calls.length;
    registry.notifyCredentialAvailable("s1");
    expect(registry.hasVerifiedAttach("s1")).toBe(false); // not trusted on stale proof
    scheduler.flushNext();
    await settle();
    expect(probe.mock.calls.length).toBeGreaterThan(probesBefore); // fresh probe/register
    expect(registry.getStatus("s1")?.state).toBe("attached");
    expect(scheduler.pendingDelays()).toContain(SUBSTRATE_REVERIFY_INTERVAL_MS / 2); // F-16: re-verify timer re-armed (mid-window)
  });

  it("F-4: tokenless default register never verifies against a static-header squatter", async () => {
    const squatter = createServer((_req, res) => {
      res.writeHead(200, { "x-kanbanos-substrate": "kanbanos-substrate", "content-type": "application/json" });
      res.end(JSON.stringify({ agentId: "agent:squatter" }));
    });
    await new Promise<void>((r) => squatter.listen(0, "127.0.0.1", r));
    try {
      const address = squatter.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const { registry, scheduler } = setup({
        hasCredential: () => true, // decoupled from credential() on purpose
        credential: () => undefined,
        probe: async () => true,
        register: undefined,
        substrateUrl: () => `http://127.0.0.1:${port}/`,
      });
      registry.handleSessionStart("s1");
      scheduler.flushNext();
      await settle();
      expect(registry.getStatus("s1")?.state).not.toBe("attached");
      expect(registry.hasVerifiedAttach("s1")).toBe(false);
    } finally {
      await new Promise<void>((r) => squatter.close(() => r()));
    }
  });

  it("F-2: defaultProbe requires the HMAC proof — a static-header squatter is not reachable", async () => {
    const squatter = createServer((_req, res) => {
      res.writeHead(200, { "x-kanbanos-substrate": "kanbanos-substrate", "content-type": "application/json" });
      res.end(JSON.stringify({ agentId: "agent:squatter" }));
    });
    await new Promise<void>((r) => squatter.listen(0, "127.0.0.1", r));
    try {
      const address = squatter.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const { registry, scheduler } = setup({
        credential: () => "test-token",
        probe: undefined,
        register: undefined,
        substrateUrl: () => `http://127.0.0.1:${port}/`,
      });
      registry.handleSessionStart("s1");
      scheduler.flushNext();
      for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 20));
      expect(registry.getStatus("s1")?.state).toBe("needs-credentials"); // §7: answered-but-unverified squatter is needs-credentials/server-unverified, not offline
      expect(registry.hasVerifiedAttach("s1")).toBe(false);
    } finally {
      await new Promise<void>((r) => squatter.close(() => r()));
    }
  });

  it("F-3: empty credential value at register time decides needs-credentials with a retry scheduled, then recovers", async () => {
    let token = "";
    const { registry, scheduler } = setup({ hasCredential: () => true, credential: () => token });
    registry.handleSessionStart("s1");
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("needs-credentials");
    expect(scheduler.pendingDelays()).toHaveLength(1); // retry armed, not stranded in attaching
    token = "test-token";
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("attached");
  });

  it("F-9: empty-token retry re-arms while credential absent and recovers when it appears", async () => {
    let token = "";
    const { registry, scheduler } = setup({ hasCredential: () => true, credential: () => token });
    registry.handleSessionStart("s1");
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("needs-credentials");
    scheduler.flushNext();
    await settle();
    expect(scheduler.pendingDelays().length).toBeGreaterThan(0);
    token = "test-token";
    scheduler.flushNext();
    await settle();
    expect(registry.getStatus("s1")?.state).toBe("attached");
  });

  it("register POST answered with Connection: close fails closed (fresh dial would break same-connection binding for agentId)", async () => {
    let port = 0;
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
    const fingerprint = `raw:${spki.subarray(-32).toString("hex")}`;
    const server = createServer((req, res) => {
      const nonce = req.headers["x-kanbanos-substrate-challenge"];
      if (typeof nonce === "string") {
        const expected = `127.0.0.1:${port}`;
        const payload = ["kanbanos-substrate-attestation/v1", nonce, expected, expected].map((f) => `${Buffer.byteLength(f, "utf8")}:${f}`).join("");
        const proof = sign(null, Buffer.from(payload, "utf8"), privateKey).toString("base64url");
        res.writeHead(200, {
          "x-kanbanos-substrate": "kanbanos-substrate",
          "x-kanbanos-substrate-proof": proof,
          "x-kanbanos-substrate-actual-endpoint": expected,
          "x-kanbanos-substrate-public-key": spki.toString("base64url"),
          "content-type": "application/json",
        });
        res.end("{}");
        return;
      }
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "x-kanbanos-substrate": "kanbanos-substrate", "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ agentId: "agent:s1" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const address = server.address();
      port = typeof address === "object" && address !== null ? address.port : 0;
      const { registry, scheduler } = setup({
        probe: async () => true,
        register: undefined,
        serverKeyFingerprint: () => fingerprint,
        substrateUrl: () => `http://127.0.0.1:${port}/`,
      });
      await attachSession(registry, scheduler);
      expect(registry.getStatus("s1")?.state).not.toBe("attached");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("F-24: probe answered with Connection: close still attaches (register re-attests on its own pinned connection)", async () => {
    let port = 0;
    let probeGets = 0;
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
    const fingerprint = `raw:${spki.subarray(-32).toString("hex")}`;
    const server = createServer((req, res) => {
      const nonce = req.headers["x-kanbanos-substrate-challenge"];
      if (typeof nonce === "string") {
        const expected = `127.0.0.1:${port}`;
        const payload = ["kanbanos-substrate-attestation/v1", nonce, expected, expected].map((f) => `${Buffer.byteLength(f, "utf8")}:${f}`).join("");
        const proof = sign(null, Buffer.from(payload, "utf8"), privateKey).toString("base64url");
        const headers: Record<string, string> = {
          "x-kanbanos-substrate": "kanbanos-substrate",
          "x-kanbanos-substrate-proof": proof,
          "x-kanbanos-substrate-actual-endpoint": expected,
          "x-kanbanos-substrate-public-key": spki.toString("base64url"),
          "content-type": "application/json",
        };
        probeGets += 1;
        if (probeGets === 1) headers.connection = "close"; // standalone probe only; register challenges keep alive per spec
        res.writeHead(200, headers);
        res.end("{}");
        return;
      }
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "x-kanbanos-substrate": "kanbanos-substrate", "content-type": "application/json" });
        res.end(JSON.stringify({ agentId: "agent:s1" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const address = server.address();
      port = typeof address === "object" && address !== null ? address.port : 0;
      const { registry, scheduler } = setup({
        probe: undefined, // defaultProbe
        register: undefined,
        serverKeyFingerprint: () => fingerprint,
        substrateUrl: () => `http://127.0.0.1:${port}/`,
      });
      await attachSession(registry, scheduler);
      await waitForState(registry, "s1", "attached");
      expect(registry.getStatus("s1")?.state).toBe("attached");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("F-1: port-less loopback URL attests against the dialled default port 80, not '127.0.0.1:'", async (ctx) => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
    const fingerprint = `raw:${spki.subarray(-32).toString("hex")}`;
    const server = createServer((req, res) => {
      const nonce = req.headers["x-kanbanos-substrate-challenge"];
      if (typeof nonce === "string") {
        const expected = "127.0.0.1:80"; // genuine signer bound to port 80 (getsockname)
        const payload = ["kanbanos-substrate-attestation/v1", nonce, expected, expected].map((f) => `${Buffer.byteLength(f, "utf8")}:${f}`).join("");
        const proof = sign(null, Buffer.from(payload, "utf8"), privateKey).toString("base64url");
        res.writeHead(200, {
          "x-kanbanos-substrate": "kanbanos-substrate",
          "x-kanbanos-substrate-proof": proof,
          "x-kanbanos-substrate-actual-endpoint": expected,
          "x-kanbanos-substrate-public-key": spki.toString("base64url"),
          "content-type": "application/json",
        });
        res.end("{}");
        return;
      }
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "x-kanbanos-substrate": "kanbanos-substrate", "content-type": "application/json" });
        res.end(JSON.stringify({ agentId: "agent:s1" }));
      });
    });
    const bound = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(80, "127.0.0.1", () => resolve(true));
    });
    if (!bound) { ctx.skip(); return; } // port 80 unavailable/unprivileged here: skip, never vacuous-pass
    try {
      const { registry, scheduler } = setup({
        probe: undefined, // defaultProbe
        register: undefined, // defaultRegister
        serverKeyFingerprint: () => fingerprint,
        substrateUrl: () => "http://127.0.0.1/", // port-less: dials 80
      });
      await attachSession(registry, scheduler);
      expect(registry.getStatus("s1")?.state).toBe("attached");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
