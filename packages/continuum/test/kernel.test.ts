import { describe, expect, it } from "vitest";
import { ContinuumError, GuardRefusedError, IllegalTransitionError } from "#continuum/errors";
import { defineMachine } from "#continuum/kernel";
import type { MachineSnapshot } from "#continuum/kernel";

type State = "idle" | "running" | "done";
type Event = "start" | "finish" | "reset";
interface Data {
  readonly origin?: State;
  readonly attempts: number;
}
type Ctx = { readonly actor: string };
type Snap = MachineSnapshot<State, Data>;

const machine = defineMachine<State, Event, Data, Ctx>({
  states: ["idle", "running", "done"],
  events: ["start", "finish", "reset"],
  terminal: ["done"],
  transitions: [
    {
      from: "idle",
      event: "start",
      to: "running",
      action: "begin",
      guard: (_snapshot, ctx) => (ctx.actor === "" ? "an actor is required" : true),
      updateData: (snapshot) => ({ ...snapshot.data, attempts: snapshot.data.attempts + 1 }),
    },
    { from: "running", event: "finish", to: "done" },
    {
      from: "running",
      event: "reset",
      resolveTo: (snapshot) => snapshot.data.origin ?? "idle",
    },
  ],
  enterActions: { running: ["enter:running"], done: ["enter:done"] },
  exitActions: { idle: ["exit:idle"], running: ["exit:running"] },
});

const idle: Snap = { state: "idle", data: { attempts: 0 } };

describe("fsm kernel", () => {
  it("transitions per the table and returns the new snapshot without mutating the old one", () => {
    const outcome = machine.transition(idle, "start", { actor: "ove" });
    expect(outcome.from).toBe("idle");
    expect(outcome.to).toBe("running");
    expect(outcome.snapshot).toEqual({ state: "running", data: { attempts: 1 } });
    expect(idle).toEqual({ state: "idle", data: { attempts: 0 } });
  });

  it("emits ordered action tags: exit of source, transition action, entry of target", () => {
    const outcome = machine.transition(idle, "start", { actor: "ove" });
    expect(outcome.actions).toEqual(["exit:idle", "begin", "enter:running"]);
  });

  it("refuses an unlisted (state, event) pair with IllegalTransitionError and changes nothing", () => {
    expect(() => machine.transition(idle, "finish", { actor: "ove" })).toThrow(
      IllegalTransitionError,
    );
    expect(idle.state).toBe("idle");
    expect(machine.isListed("idle", "finish")).toBe(false);
    expect(machine.legalEvents("idle")).toEqual(["start"]);
    expect(machine.legalEvents("done")).toEqual([]);
  });

  it("does not resolve untrusted runtime values through the prototype chain", () => {
    expect(() => machine.transition(idle, "constructor" as never, { actor: "ove" })).toThrow(
      IllegalTransitionError,
    );
    expect(() =>
      machine.transition({ state: "__proto__" as never, data: { attempts: 0 } }, "start", {
        actor: "ove",
      }),
    ).toThrow(IllegalTransitionError);
  });

  it("treats inherited Object.prototype members as no enter/exit actions for states named toString/constructor", () => {
    const odd = defineMachine<string, string, Data, Ctx>({
      states: ["toString", "constructor"],
      events: ["go"],
      transitions: [{ from: "toString", event: "go", to: "constructor", action: "go" }],
    });
    expect(
      odd.transition({ state: "toString", data: { attempts: 0 } }, "go", { actor: "ove" })
        .actions,
    ).toEqual(["go"]);
    const explicit = defineMachine<string, string, Data, Ctx>({
      states: ["toString", "constructor"],
      events: ["go"],
      transitions: [{ from: "toString", event: "go", to: "constructor" }],
      enterActions: { constructor: ["enter:constructor"] },
      exitActions: { toString: ["exit:toString"] },
    });
    expect(
      explicit.transition({ state: "toString", data: { attempts: 0 } }, "go", { actor: "ove" })
        .actions,
    ).toEqual(["exit:toString", "enter:constructor"]);
  });

  it("a guard returning a reason string refuses with GuardRefusedError carrying the reason", () => {
    try {
      machine.transition(idle, "start", { actor: "" });
      expect.unreachable("expected GuardRefusedError");
    } catch (error) {
      expect(error).toBeInstanceOf(GuardRefusedError);
      expect(error).toMatchObject({ code: "guard_refused", reason: "an actor is required" });
    }
  });

  it("a guard-thrown ContinuumError propagates unchanged", () => {
    const throwing = defineMachine<State, Event, Data, Ctx>({
      states: ["idle", "running", "done"],
      events: ["start", "finish", "reset"],
      transitions: [
        {
          from: "idle",
          event: "start",
          to: "running",
          guard: () => {
            throw new ContinuumError("evidence_required", "specific refusal");
          },
        },
      ],
    });
    expect(() => throwing.transition(idle, "start", { actor: "ove" })).toThrowError(
      expect.objectContaining({ code: "evidence_required" }),
    );
  });

  it("resolveTo computes the target from the carried data", () => {
    const running: Snap = { state: "running", data: { attempts: 1, origin: "idle" } };
    expect(machine.transition(running, "reset", { actor: "ove" }).to).toBe("idle");
  });

  it("rejects invalid definitions at defineMachine time", () => {
    const base = {
      states: ["idle", "running", "done"] as const,
      events: ["start", "finish", "reset"] as const,
      terminal: ["done"] as const,
    };
    // duplicate (from, event)
    expect(() =>
      defineMachine({
        ...base,
        transitions: [
          { from: "idle", event: "start", to: "running" },
          { from: "idle", event: "start", to: "done" },
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: "invalid_definition" }));
    // transition out of a terminal state
    expect(() =>
      defineMachine({
        ...base,
        transitions: [{ from: "done", event: "reset", to: "idle" }],
      }),
    ).toThrowError(expect.objectContaining({ code: "invalid_definition" }));
    // both to and resolveTo
    expect(() =>
      defineMachine({
        ...base,
        transitions: [{ from: "idle", event: "start", to: "running", resolveTo: () => "running" }],
      }),
    ).toThrowError(expect.objectContaining({ code: "invalid_definition" }));
    // target outside the state list
    expect(() =>
      defineMachine({
        ...base,
        transitions: [{ from: "idle", event: "start", to: "nowhere" as never }],
      }),
    ).toThrowError(expect.objectContaining({ code: "invalid_definition" }));
  });
});
