import { describe, expect, it } from "vitest";
import { GuardRefusedError, IllegalTransitionError } from "#continuum/errors";
import type { MachineSnapshot } from "#continuum/kernel";
import {
  LOGIN_CHAIN_EVENTS,
  LOGIN_CHAIN_SLOW_DOWN_STEP_MS,
  LOGIN_CHAIN_STATES,
  loginChainMachine,
} from "#continuum/login-chain";
import type { LoginChainData, LoginChainEvent, LoginChainState } from "#continuum/login-chain";

type Snap = MachineSnapshot<LoginChainState, LoginChainData>;
const idle: Snap = { state: "idle", data: {} };

function drive(snapshot: Snap, ...events: LoginChainEvent[]): Snap {
  let current = snapshot;
  for (const event of events) {
    current = loginChainMachine.transition(current, event, {}).snapshot;
  }
  return current;
}

describe("login chain machine — definition", () => {
  it("carries the census §3.2 states, with the five terminal states", () => {
    expect(LOGIN_CHAIN_STATES).toContain("device_code_pending");
    expect(LOGIN_CHAIN_STATES).toContain("authorization_code_pending");
    expect(LOGIN_CHAIN_STATES).toContain("following_authorization");
    expect([...loginChainMachine.terminal].sort()).toEqual(
      ["cancelled", "denied", "expired", "failed", "materialized"].sort(),
    );
  });

  it("refuses every unlisted state×event pair (full sweep)", () => {
    for (const state of LOGIN_CHAIN_STATES) {
      for (const event of LOGIN_CHAIN_EVENTS) {
        const snapshot: Snap = { state, data: {} };
        if (loginChainMachine.isListed(state, event)) {
          expect(() => loginChainMachine.transition(snapshot, event, {})).not.toThrow(
            IllegalTransitionError,
          );
        } else {
          expect(() => loginChainMachine.transition(snapshot, event, {})).toThrow(
            IllegalTransitionError,
          );
        }
      }
    }
  });

  it("a refused transition changes nothing", () => {
    const snapshot: Snap = { state: "device_code_pending", data: { intervalMs: 7000 } };
    expect(() => loginChainMachine.transition(snapshot, "credentials_submitted", {})).toThrow(
      IllegalTransitionError,
    );
    expect(snapshot.state).toBe("device_code_pending");
    expect(snapshot.data.intervalMs).toBe(7000);
  });
});

describe("login chain machine — device flow (RFC 8628)", () => {
  it("begin_device_flow records the authorization's interval as machine data", () => {
    const outcome = loginChainMachine.transition(idle, "begin_device_flow", {
      initialIntervalMs: 5000,
    });
    expect(outcome.to).toBe("device_code_pending");
    expect(outcome.snapshot.data.intervalMs).toBe(5000);
    expect(outcome.snapshot.data.flow).toBe("device_code");
  });

  it("pending stays; slow_down widens the cadence by the RFC step, in data", () => {
    let snap = loginChainMachine.transition(idle, "begin_device_flow", {
      initialIntervalMs: 5000,
    }).snapshot;
    snap = loginChainMachine.transition(snap, "poll_pending", {}).snapshot;
    expect(snap.state).toBe("device_code_pending");
    expect(snap.data.intervalMs).toBe(5000);
    snap = loginChainMachine.transition(snap, "poll_slow_down", {}).snapshot;
    expect(snap.data.intervalMs).toBe(5000 + LOGIN_CHAIN_SLOW_DOWN_STEP_MS);
    snap = loginChainMachine.transition(snap, "poll_slow_down", {
      slowDownStepMs: 5000,
    }).snapshot;
    expect(snap.data.intervalMs).toBe(5000 + 2 * LOGIN_CHAIN_SLOW_DOWN_STEP_MS);
  });

  it("each poll outcome terminates in its named state", () => {
    const pending = loginChainMachine.transition(idle, "begin_device_flow", {}).snapshot;
    expect(loginChainMachine.transition(pending, "poll_complete", {}).to).toBe("materialized");
    expect(loginChainMachine.transition(pending, "poll_denied", {}).to).toBe("denied");
    expect(loginChainMachine.transition(pending, "poll_expired", {}).to).toBe("expired");
    expect(loginChainMachine.transition(pending, "deadline_reached", {}).to).toBe("expired");
    expect(loginChainMachine.transition(pending, "abort", {}).to).toBe("cancelled");
  });

  it("workflow exercise: a poll loop against scripted outcomes ends materialized, cadence widening on slow_down", () => {
    // Mirrors pollDeviceToken's driver: sleep the machine's interval,
    // fire one event per DevicePollOutcome.
    const outcomes = ["pending", "slow_down", "pending", "slow_down", "complete"] as const;
    const slept: number[] = [];
    let snap = loginChainMachine.transition(idle, "begin_device_flow", {
      initialIntervalMs: 5000,
    }).snapshot;
    for (const outcome of outcomes) {
      slept.push(snap.data.intervalMs ?? 0);
      const event: LoginChainEvent =
        outcome === "complete"
          ? "poll_complete"
          : outcome === "slow_down"
            ? "poll_slow_down"
            : "poll_pending";
      snap = loginChainMachine.transition(snap, event, {}).snapshot;
    }
    expect(slept).toEqual([5000, 5000, 10000, 10000, 15000]);
    expect(snap.state).toBe("materialized");
  });
});

describe("login chain machine — authorization-code and follower flows", () => {
  it("the leader flow: pending → code received → validating → materialized", () => {
    const end = drive(
      idle,
      "begin_authorization_flow",
      "authorization_completed",
      "validation_succeeded",
    );
    expect(end.state).toBe("materialized");
  });

  it("the snapshot wait: connect settling is flow_completed / flow_failed", () => {
    const pending = drive(idle, "begin_authorization_flow");
    expect(loginChainMachine.transition(pending, "flow_completed", {}).to).toBe("materialized");
    expect(loginChainMachine.transition(pending, "flow_failed", {}).to).toBe("failed");
  });

  it("authorization_code_pending and following_authorization can be cancelled", () => {
    expect(drive(idle, "begin_authorization_flow", "cancel").state).toBe("cancelled");
    expect(drive(idle, "begin_following", "cancel").state).toBe("cancelled");
  });

  it("a surfaced snapshot moves the chain to following_authorization", () => {
    const end = drive(idle, "begin_authorization_flow", "snapshot_surfaced");
    expect(end.state).toBe("following_authorization");
  });

  it("workflow exercise: the follower projects a changed URL once per change and ends at materialized credentials", () => {
    // Mirrors followAuthorization's driver: fire url_projected only when
    // the pending URL changes; newer canonical credentials end the wait.
    let snap = loginChainMachine.transition(idle, "begin_following", {}).snapshot;
    const projected: string[] = [];
    for (const url of [
      "https://auth.example/1",
      "https://auth.example/1",
      "https://auth.example/2",
    ]) {
      if (url !== snap.data.projectedUrl) {
        snap = loginChainMachine.transition(snap, "url_projected", { projectedUrl: url }).snapshot;
        projected.push(url);
      }
    }
    expect(projected).toEqual(["https://auth.example/1", "https://auth.example/2"]);
    expect(snap.state).toBe("following_authorization");
    snap = loginChainMachine.transition(snap, "credentials_materialized", {}).snapshot;
    expect(snap.state).toBe("materialized");
  });

  it("the credential-entry flow validates then materializes, or fails, or cancels", () => {
    expect(
      drive(idle, "begin_credential_entry", "credentials_submitted", "validation_succeeded").state,
    ).toBe("materialized");
    expect(
      drive(idle, "begin_credential_entry", "credentials_submitted", "validation_failed").state,
    ).toBe("failed");
    expect(drive(idle, "begin_credential_entry", "cancel").state).toBe("cancelled");
  });

  it("no event leaves a terminal state", () => {
    const terminal = drive(idle, "begin_device_flow", "poll_complete");
    for (const event of LOGIN_CHAIN_EVENTS) {
      expect(() => loginChainMachine.transition(terminal, event, {})).toThrow(
        IllegalTransitionError,
      );
    }
  });

  it("GuardRefusedError is not produced by this machine's listed transitions", () => {
    // The login chain has no guards; refusal is by table absence only.
    const snap = drive(idle, "begin_following");
    expect(() => loginChainMachine.transition(snap, "poll_pending", {})).not.toThrow(
      GuardRefusedError,
    );
    expect(() => loginChainMachine.transition(snap, "poll_pending", {})).toThrow(
      IllegalTransitionError,
    );
  });
});
