import { describe, expect, it } from "vitest";
import { GuardRefusedError, IllegalTransitionError } from "#continuum/errors";
import type { MachineSnapshot } from "#continuum/kernel";
import {
  DISPATCH_CONTINUUM_ALIGNMENT,
  DISPATCH_LIFECYCLE_EVENTS,
  DISPATCH_LIFECYCLE_STATES,
  SESSION_CONTROL_ALIGNMENT,
  dispatchLifecycleMachine,
} from "#continuum/dispatch-lifecycle";
import type { DispatchLifecycleData, DispatchLifecycleState } from "#continuum/dispatch-lifecycle";

type Snap = MachineSnapshot<DispatchLifecycleState, DispatchLifecycleData>;
const queued: Snap = { state: "queued", data: { stage: "queued" } };
const NO_CTX = {} as const;

const eventCtx = {
  claim: NO_CTX,
  start: NO_CTX,
  hitl_required: NO_CTX,
  hitl_answered: NO_CTX,
  complete: { outcome: "COMPLETED" },
  cancel: NO_CTX,
  release: NO_CTX,
} as const;

function drive(snapshot: Snap, ...events: (keyof typeof eventCtx)[]): Snap {
  let current = snapshot;
  for (const event of events) {
    current = dispatchLifecycleMachine.transition(current, event, eventCtx[event]).snapshot;
  }
  return current;
}

describe("dispatch lifecycle machine (Session Provider vocabulary)", () => {
  it("refuses every unlisted state×event pair (full sweep)", () => {
    for (const state of DISPATCH_LIFECYCLE_STATES) {
      for (const event of DISPATCH_LIFECYCLE_EVENTS) {
        const snapshot: Snap = { state, data: {} };
        if (dispatchLifecycleMachine.isListed(state, event)) {
          expect(() => dispatchLifecycleMachine.transition(snapshot, event, NO_CTX)).not.toThrow(
            IllegalTransitionError,
          );
        } else {
          expect(() => dispatchLifecycleMachine.transition(snapshot, event, NO_CTX)).toThrow(
            IllegalTransitionError,
          );
        }
      }
    }
  });

  it("workflow exercise: claim → run → HITL round trip → complete, stage and outcome riding in data", () => {
    let snap = drive(queued, "claim");
    expect(snap.data.stage).toBe("claimed");
    snap = drive(snap, "start");
    expect(snap.data.stage).toBe("running");
    snap = drive(snap, "hitl_required");
    expect(snap.state).toBe("waiting_hitl");
    expect(snap.data.stage).toBe("hitl");
    snap = drive(snap, "hitl_answered");
    expect(snap.state).toBe("running");
    expect(snap.data.stage).toBe("hitl-answered");
    snap = drive(snap, "complete");
    expect(snap.state).toBe("completed");
    expect(snap.data.stage).toBe("done");
    expect(snap.data.outcome).toBe("COMPLETED");
  });

  it("release returns a dispatch to queued from claimed, running, and waiting_hitl", () => {
    for (const path of [
      ["claim"],
      ["claim", "start"],
      ["claim", "start", "hitl_required"],
    ] as const) {
      const snap = drive(queued, ...path);
      const released = dispatchLifecycleMachine.transition(snap, "release", NO_CTX);
      expect(released.to).toBe("queued");
      expect(released.snapshot.data.stage).toBe("queued");
    }
  });

  it("complete without an outcome is refused (terminal completed always carries outcome)", () => {
    const running = drive(queued, "claim", "start");
    expect(() => dispatchLifecycleMachine.transition(running, "complete", NO_CTX)).toThrow(
      GuardRefusedError,
    );
    expect(
      dispatchLifecycleMachine.transition(running, "complete", { outcome: "FAILED" }).snapshot.data
        .outcome,
    ).toBe("FAILED");
  });

  it("cancel terminates from any held state, including queued; a queued dispatch cannot be started", () => {
    expect(dispatchLifecycleMachine.transition(drive(queued, "claim"), "cancel", NO_CTX).to).toBe(
      "cancelled",
    );
    expect(dispatchLifecycleMachine.transition(queued, "cancel", NO_CTX).to).toBe("cancelled");
    expect(dispatchLifecycleMachine.transition(queued, "cancel", NO_CTX).snapshot.data.stage).toBe(
      "cancelled",
    );
    expect(() => dispatchLifecycleMachine.transition(queued, "start", NO_CTX)).toThrow(
      IllegalTransitionError,
    );
  });

  it("the continuum alignment covers every state on the recorded terms", () => {
    expect(DISPATCH_CONTINUUM_ALIGNMENT).toEqual({
      queued: "proposed",
      claimed: "proposed",
      running: "active",
      waiting_hitl: "gated",
      completed: "landed",
      cancelled: "held",
    });
  });

  it("the §3.4 session-control alignment rides the same terms", () => {
    expect(SESSION_CONTROL_ALIGNMENT["needs_attention"]).toBe("gated");
    expect(SESSION_CONTROL_ALIGNMENT["running"]).toBe("active");
    for (const settled of ["completed", "interrupted", "failed"]) {
      expect(SESSION_CONTROL_ALIGNMENT[settled]).toBe("landed");
    }
    expect(SESSION_CONTROL_ALIGNMENT["accepted"]).toBe("proposed");
    expect(SESSION_CONTROL_ALIGNMENT["queued"]).toBe("proposed");
  });
});
