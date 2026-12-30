import { describe, expect, it } from "vitest";
import { IllegalTransitionError } from "#continuum/errors";
import type { MachineSnapshot } from "#continuum/kernel";
import {
  SESSION_LIFECYCLE_EVENTS,
  SESSION_LIFECYCLE_PROPERTIES,
  SESSION_LIFECYCLE_STATES,
  SESSION_LIFECYCLE_V4_VOCABULARY,
  sessionLifecycleMachine,
} from "#continuum/session-lifecycle";
import type { SessionLifecycleData, SessionLifecycleState } from "#continuum/session-lifecycle";

type Snap = MachineSnapshot<SessionLifecycleState, SessionLifecycleData>;
const draft: Snap = { state: "draft", data: {} };

describe("session lifecycle machine", () => {
  it("refuses every unlisted state×event pair (full sweep)", () => {
    for (const state of SESSION_LIFECYCLE_STATES) {
      for (const event of SESSION_LIFECYCLE_EVENTS) {
        const snapshot: Snap = { state, data: {} };
        if (sessionLifecycleMachine.isListed(state, event)) {
          expect(() => sessionLifecycleMachine.transition(snapshot, event, null)).not.toThrow(
            IllegalTransitionError,
          );
        } else {
          expect(() => sessionLifecycleMachine.transition(snapshot, event, null)).toThrow(
            IllegalTransitionError,
          );
        }
      }
    }
  });

  it("the happy path: draft → prewarming → running → completed_success", () => {
    let snap = sessionLifecycleMachine.transition(draft, "first_input", null).snapshot;
    expect(snap.state).toBe("prewarming");
    snap = sessionLifecycleMachine.transition(snap, "warmed", null).snapshot;
    expect(snap.state).toBe("running");
    snap = sessionLifecycleMachine.transition(snap, "succeed", null).snapshot;
    expect(snap.state).toBe("completed_success");
  });

  it("interruption and failure land in their terminal states from both live states", () => {
    const prewarming = sessionLifecycleMachine.transition(draft, "first_input", null).snapshot;
    const running = sessionLifecycleMachine.transition(prewarming, "warmed", null).snapshot;
    for (const live of [prewarming, running]) {
      expect(sessionLifecycleMachine.transition(live, "interrupt", null).to).toBe(
        "completed_interrupted",
      );
      expect(sessionLifecycleMachine.transition(live, "fail", null).to).toBe("error");
    }
  });

  it("a draft cannot succeed, fail, or warm directly — first input is the only way out", () => {
    expect(sessionLifecycleMachine.legalEvents("draft")).toEqual(["first_input"]);
  });

  it("draft's ephemerality is a stated machine property; every other state persists", () => {
    expect(SESSION_LIFECYCLE_PROPERTIES.draft).toEqual({
      persisted: false,
      memoryOnly: true,
      survivesCliRestart: false,
    });
    for (const state of SESSION_LIFECYCLE_STATES) {
      if (state === "draft") continue;
      expect(SESSION_LIFECYCLE_PROPERTIES[state].persisted).toBe(true);
      expect(SESSION_LIFECYCLE_PROPERTIES[state].memoryOnly).toBe(false);
      expect(SESSION_LIFECYCLE_PROPERTIES[state].survivesCliRestart).toBe(true);
    }
  });

  it("the v4 vocabulary map covers every state with the schema's exact names", () => {
    expect(Object.values(SESSION_LIFECYCLE_V4_VOCABULARY).sort()).toEqual(
      [
        "completedInterrupted",
        "completedSuccess",
        "draft",
        "error",
        "prewarming",
        "running",
      ].sort(),
    );
    expect(SESSION_LIFECYCLE_V4_VOCABULARY.completed_success).toBe("completedSuccess");
    expect(SESSION_LIFECYCLE_V4_VOCABULARY.completed_interrupted).toBe("completedInterrupted");
  });
});
