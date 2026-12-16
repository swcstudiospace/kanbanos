import { describe, expect, it } from "vitest";
import { AuthError } from "#auth/errors";
import {
  AUTH_EVENTS,
  AUTH_STATES,
  IllegalTransitionError,
  TRANSITIONS,
  describe as describeState,
  transition,
} from "#auth/state-machine";
import type { AuthState } from "#auth/state-machine";

describe("auth state machine", () => {
  it("every (state, event) pair either transitions per the table or throws IllegalTransitionError", () => {
    for (const state of AUTH_STATES) {
      for (const event of AUTH_EVENTS) {
        const expected = TRANSITIONS[state][event];
        if (expected === undefined) {
          expect(() => transition(state, event)).toThrow(IllegalTransitionError);
        } else {
          expect(transition(state, event)).toBe(expected);
          expect(AUTH_STATES).toContain(expected);
        }
      }
    }
  });

  it("IllegalTransitionError is an AuthError carrying state and event", () => {
    try {
      transition("signed_out", "refresh_succeeded");
      expect.unreachable("expected transition to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(AuthError);
      expect(error).toMatchObject({
        code: "illegal_state",
        state: "signed_out",
        event: "refresh_succeeded",
      });
    }
  });

  it("does not treat inherited object keys as events", () => {
    expect(() => transition("signed_in", "constructor" as never)).toThrow(IllegalTransitionError);
    expect(() => transition("signed_in", "__proto__" as never)).toThrow(IllegalTransitionError);
  });

  it("no state is a dead end: every state has a way out and can reach signed_in", () => {
    for (const start of AUTH_STATES) {
      const outgoing = Object.values(TRANSITIONS[start]).filter((next) => next !== start);
      expect(outgoing.length, `state ${start} has no exit`).toBeGreaterThan(0);

      const seen = new Set<AuthState>([start]);
      const queue: AuthState[] = [start];
      while (queue.length > 0) {
        const current = queue.shift();
        if (current === undefined) break;
        for (const next of Object.values(TRANSITIONS[current])) {
          if (!seen.has(next)) {
            seen.add(next);
            queue.push(next);
          }
        }
      }
      expect(seen.has("signed_in"), `signed_in unreachable from ${start}`).toBe(true);
    }
  });

  it("walks the primary journeys", () => {
    let state: AuthState = "signed_out";
    for (const event of [
      "begin_sign_in",
      "sign_in_succeeded",
      "token_expiring",
      "refresh_succeeded",
    ] as const) {
      state = transition(state, event);
    }
    expect(state).toBe("signed_in");
    state = transition(transition(state, "token_expiring"), "refresh_failed_invalid_grant");
    expect(state).toBe("reauth_required");
    state = transition(transition(state, "begin_sign_in"), "sign_in_succeeded");
    expect(state).toBe("signed_in");
    expect(transition(transition(state, "network_lost"), "network_restored")).toBe("signed_in");
    expect(transition(transition(state, "rate_limited"), "rate_limit_cleared")).toBe("signed_in");
  });

  it("describes every state with a message and recovery action", () => {
    for (const state of AUTH_STATES) {
      const description = describeState(state);
      expect(description.userMessage.length).toBeGreaterThan(0);
      expect(["none", "sign_in", "retry", "wait", "check_network"]).toContain(
        description.recoveryAction,
      );
    }
    expect(describeState("reauth_required").recoveryAction).toBe("sign_in");
    expect(describeState("offline").recoveryAction).toBe("check_network");
  });
});
