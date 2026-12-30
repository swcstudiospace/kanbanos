import { describe, expect, it } from "vitest";
import { GuardRefusedError, IllegalTransitionError } from "#continuum/errors";
import type { MachineSnapshot } from "#continuum/kernel";
import {
  BRIDGE_LINK_EVENTS,
  BRIDGE_LINK_FAILURE_STATES,
  BRIDGE_LINK_STATES,
  bridgeKillSwitchContextFromEnv,
  bridgeLinkMachine,
} from "#continuum/bridge-link";
import type { BridgeLinkData, BridgeLinkState } from "#continuum/bridge-link";

type Snap = MachineSnapshot<BridgeLinkState, BridgeLinkData>;
const absent: Snap = { state: "absent", data: {} };
const NO_KILL_SWITCH = { killSwitchEngaged: false } as const;

describe("bridge link machine — token lifecycle (specs/muse-bridge.md)", () => {
  it("absent → supplied → validating → valid, recording the verification time", () => {
    let snap = bridgeLinkMachine.transition(absent, "supply_token", NO_KILL_SWITCH).snapshot;
    snap = bridgeLinkMachine.transition(snap, "begin_validation", NO_KILL_SWITCH).snapshot;
    const outcome = bridgeLinkMachine.transition(snap, "validation_valid", {
      ...NO_KILL_SWITCH,
      verifiedAt: 1_700_000_000_000,
    });
    expect(outcome.to).toBe("valid");
    expect(outcome.snapshot.data.verifiedAt).toBe(1_700_000_000_000);
  });

  it("each validation failure lands in its named state", () => {
    const validating: Snap = { state: "validating", data: {} };
    expect(
      bridgeLinkMachine.transition(validating, "validation_token_rejected", NO_KILL_SWITCH).to,
    ).toBe("token_rejected");
    expect(
      bridgeLinkMachine.transition(validating, "validation_unreachable", NO_KILL_SWITCH).to,
    ).toBe("unreachable");
    expect(bridgeLinkMachine.transition(validating, "validation_timeout", NO_KILL_SWITCH).to).toBe(
      "timeout",
    );
    expect(
      bridgeLinkMachine.transition(validating, "validation_unexpected_response", NO_KILL_SWITCH).to,
    ).toBe("unexpected_response");
    expect([...BRIDGE_LINK_FAILURE_STATES].sort()).toEqual(
      ["timeout", "token_rejected", "unexpected_response", "unreachable"].sort(),
    );
  });

  it("recovery paths: rejected token can be replaced or cleared; transient failures re-validate", () => {
    const rejected: Snap = { state: "token_rejected", data: {} };
    expect(bridgeLinkMachine.transition(rejected, "supply_token", NO_KILL_SWITCH).to).toBe(
      "supplied",
    );
    expect(bridgeLinkMachine.transition(rejected, "clear_token", NO_KILL_SWITCH).to).toBe("absent");
    for (const state of ["unreachable", "timeout", "unexpected_response"] as const) {
      expect(
        bridgeLinkMachine.transition({ state, data: {} }, "retry_validation", NO_KILL_SWITCH).to,
      ).toBe("validating");
    }
    expect(
      bridgeLinkMachine.transition(
        { state: "unexpected_response", data: {} },
        "supply_token",
        NO_KILL_SWITCH,
      ).to,
    ).toBe("supplied");
  });

  it("a later verification that rejects clears the saved token back to absent", () => {
    let snap: Snap = { state: "valid", data: { verifiedAt: 1 } };
    snap = bridgeLinkMachine.transition(snap, "reverify", NO_KILL_SWITCH).snapshot;
    expect(snap.state).toBe("validating");
    snap = bridgeLinkMachine.transition(snap, "validation_valid", {
      ...NO_KILL_SWITCH,
      verifiedAt: 2,
    }).snapshot;
    expect(snap.data.verifiedAt).toBe(2);
    expect(bridgeLinkMachine.transition(snap, "token_cleared", NO_KILL_SWITCH).to).toBe("absent");
  });
});

describe("bridge link machine — listener lifecycle (standby.py)", () => {
  const valid: Snap = { state: "valid", data: {} };

  it("valid → unbound → greeted → live on hello + sync", () => {
    let snap = bridgeLinkMachine.transition(valid, "listener_bind", NO_KILL_SWITCH).snapshot;
    snap = bridgeLinkMachine.transition(snap, "hello_accepted", NO_KILL_SWITCH).snapshot;
    expect(snap.state).toBe("greeted");
    snap = bridgeLinkMachine.transition(snap, "sync_received", NO_KILL_SWITCH).snapshot;
    expect(snap.state).toBe("live");
  });

  it("workflow exercise: drop and redial — live → dropped → redialling → greeted → live", () => {
    let snap: Snap = { state: "live", data: {} };
    snap = bridgeLinkMachine.transition(snap, "link_dropped", NO_KILL_SWITCH).snapshot;
    snap = bridgeLinkMachine.transition(snap, "redial", NO_KILL_SWITCH).snapshot;
    snap = bridgeLinkMachine.transition(snap, "hello_accepted", NO_KILL_SWITCH).snapshot;
    snap = bridgeLinkMachine.transition(snap, "sync_received", NO_KILL_SWITCH).snapshot;
    expect(snap.state).toBe("live");
  });

  it("the kill switch is a global refuse guard on hello, from unbound and from redialling", () => {
    for (const state of ["unbound", "redialling"] as const) {
      const snap: Snap = { state, data: {} };
      expect(() =>
        bridgeLinkMachine.transition(snap, "hello_accepted", { killSwitchEngaged: true }),
      ).toThrow(GuardRefusedError);
      expect(() =>
        bridgeLinkMachine.transition(snap, "hello_accepted", { killSwitchEngaged: true }),
      ).toThrow(/kill switch/i);
      // A refused transition changes nothing.
      expect(snap.state).toBe(state);
    }
  });

  it("defaults to not-engaged on hello when the kill switch is omitted/unknown/{} (env default)", () => {
    for (const state of ["unbound", "redialling"] as const) {
      const snap: Snap = { state, data: {} };
      expect(bridgeLinkMachine.transition(snap, "hello_accepted", {}).to).toBe("greeted");
      expect(bridgeKillSwitchContextFromEnv({}).killSwitchEngaged).toBe(false);
      expect(bridgeKillSwitchContextFromEnv(undefined).killSwitchEngaged).toBe(false);
      expect(bridgeKillSwitchContextFromEnv({ BRIDGE_KILL_SWITCH: "1" }).killSwitchEngaged).toBe(
        true,
      );
      expect(bridgeKillSwitchContextFromEnv({ BRIDGE_KILL_SWITCH: "true" }).killSwitchEngaged).toBe(
        true,
      );
      expect(bridgeKillSwitchContextFromEnv({ BRIDGE_KILL_SWITCH: "0" }).killSwitchEngaged).toBe(
        false,
      );
    }
  });

  it("refuses every unlisted state×event pair (full sweep, kill switch off)", () => {
    for (const state of BRIDGE_LINK_STATES) {
      for (const event of BRIDGE_LINK_EVENTS) {
        const snapshot: Snap = { state, data: {} };
        if (bridgeLinkMachine.isListed(state, event)) {
          expect(() => bridgeLinkMachine.transition(snapshot, event, NO_KILL_SWITCH)).not.toThrow(
            IllegalTransitionError,
          );
        } else {
          expect(() => bridgeLinkMachine.transition(snapshot, event, NO_KILL_SWITCH)).toThrow(
            IllegalTransitionError,
          );
        }
      }
    }
  });

  it("the machine has no terminal state — the link is a standing cycle", () => {
    expect(bridgeLinkMachine.terminal).toEqual([]);
  });
});
