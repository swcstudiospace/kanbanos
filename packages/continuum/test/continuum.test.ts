import { describe, expect, it } from "vitest";
import {
  CONTINUUM_EVENTS,
  CONTINUUM_PHASES,
  Continuum,
  describePhase,
  continuumMachine,
  replayContinuum,
} from "#continuum/continuum";
import {
  ContinuumError,
  EvidenceRequiredError,
  EvidenceUnresolvedError,
  IllegalTransitionError,
  SelfApprovalError,
} from "#continuum/errors";
import type { ContinuumEvent, ContinuumPhase } from "#continuum/continuum";

function fakeClock(): () => string {
  let tick = 0;
  return () => `2026-12-30T00:00:${String(tick++).padStart(2, "0")}.000Z`;
}

function newContinuum(): Continuum {
  return new Continuum({ clock: fakeClock() });
}

/** Identity authenticator for replay tests that do not exercise authentication itself. */
const authenticateActor = (actor: string): string => actor;

/** Drive a fresh node into the requested phase using only legal transitions. */
function nodeInPhase(continuum: Continuum, nodeId: string, phase: ContinuumPhase): void {
  continuum.addNode(nodeId, "author");
  if (phase === "proposed") {
    return;
  }
  continuum.send(nodeId, "ACTIVATE", { actor: "author" });
  if (phase === "active") {
    return;
  }
  if (phase === "gated") {
    continuum.send(nodeId, "GATE", { actor: "requester" });
    return;
  }
  if (phase === "held") {
    continuum.send(nodeId, "HOLD", { actor: "author" });
    return;
  }
  // landed: cite the node's ACTIVATE entry (authored by "author") as evidence,
  // landed by a different actor — an actor may not cite their own entry.
  const activateEntry = continuum.entries().find((entry) => entry.event === "ACTIVATE");
  if (activateEntry === undefined) {
    throw new Error("test setup: no ACTIVATE entry");
  }
  continuum.send(nodeId, "LAND", { actor: "reviewer", evidenceRef: activateEntry.id });
}

/**
 * The whole legal-transition table. For `held`, the setup holds from active,
 * so RESUME targets active. LAND is exercised with resolving evidence and
 * GATE_APPROVE with a distinct approver.
 */
const LEGAL: Readonly<
  Partial<Record<ContinuumPhase, Readonly<Partial<Record<ContinuumEvent, ContinuumPhase>>>>>
> = {
  proposed: { ACTIVATE: "active" },
  active: { GATE: "gated", LAND: "landed", HOLD: "held", BLOCK: "held" },
  gated: { GATE_APPROVE: "active", GATE_REJECT: "held", HOLD: "held", BLOCK: "held" },
  held: { RESUME: "active", REPROPOSE: "proposed" },
  landed: {},
};

function sendForTable(
  continuum: Continuum,
  nodeId: string,
  phase: ContinuumPhase,
  event: ContinuumEvent,
): void {
  const input: { actor: string; evidenceRef?: string } = {
    actor:
      phase === "gated" && (event === "GATE_APPROVE" || event === "GATE_REJECT")
        ? "approver"
        : "author",
  };
  if (event === "LAND") {
    const earlier = continuum.entries().find((entry) => entry.nodeId === nodeId);
    if (earlier !== undefined) {
      input.evidenceRef = earlier.id;
      // The earlier entry was authored by "author"; the lander must differ.
      input.actor = "reviewer";
    }
  }
  continuum.send(nodeId, event, input);
}

describe("graph phase continuum — transition table", () => {
  it("every (phase, event) pair transitions per the table or is refused with state and record unchanged", () => {
    for (const phase of CONTINUUM_PHASES) {
      for (const event of CONTINUUM_EVENTS) {
        const continuum = newContinuum();
        nodeInPhase(continuum, "node", phase);
        const entriesBefore = continuum.entries().length;
        const expected = LEGAL[phase]?.[event];
        if (expected === undefined) {
          expect(
            () => sendForTable(continuum, "node", phase, event),
            `${phase} + ${event} must be refused`,
          ).toThrow(IllegalTransitionError);
          expect(continuum.phaseOf("node")).toBe(phase);
          expect(continuum.entries().length).toBe(entriesBefore);
        } else {
          sendForTable(continuum, "node", phase, event);
          expect(continuum.phaseOf("node"), `${phase} + ${event}`).toBe(expected);
          expect(continuum.entries().length).toBe(entriesBefore + 1);
          const entry = continuum.entries()[entriesBefore];
          expect(entry).toMatchObject({ nodeId: "node", from: phase, event, to: expected });
        }
      }
    }
  });

  it("the machine lists exactly the legal events per phase", () => {
    expect(continuumMachine.legalEvents("proposed")).toEqual(["ACTIVATE"]);
    expect(continuumMachine.legalEvents("active")).toEqual(["GATE", "LAND", "HOLD", "BLOCK"]);
    expect(continuumMachine.legalEvents("gated")).toEqual([
      "HOLD",
      "BLOCK",
      "GATE_APPROVE",
      "GATE_REJECT",
    ]);
    expect(continuumMachine.legalEvents("held")).toEqual(["RESUME", "REPROPOSE"]);
    expect(continuumMachine.legalEvents("landed")).toEqual([]);
    expect(continuumMachine.terminal).toEqual(["landed"]);
  });
});

describe("LAND evidence gate", () => {
  it("refuses LAND without an evidence reference", () => {
    const continuum = newContinuum();
    nodeInPhase(continuum, "node", "active");
    expect(() => continuum.send("node", "LAND", { actor: "author" })).toThrow(
      EvidenceRequiredError,
    );
    expect(continuum.phaseOf("node")).toBe("active");
  });

  it("refuses LAND with a bare assertion string that resolves to nothing", () => {
    const continuum = newContinuum();
    nodeInPhase(continuum, "node", "active");
    expect(() =>
      continuum.send("node", "LAND", { actor: "author", evidenceRef: "it works, trust me" }),
    ).toThrow(EvidenceUnresolvedError);
    expect(continuum.phaseOf("node")).toBe("active");
  });

  it("refuses LAND citing another node's entry", () => {
    const continuum = newContinuum();
    nodeInPhase(continuum, "mine", "active");
    nodeInPhase(continuum, "theirs", "active");
    const theirEntry = continuum.entries().find((entry) => entry.nodeId === "theirs");
    if (theirEntry === undefined) {
      throw new Error("test setup: no entry for theirs");
    }
    expect(() =>
      continuum.send("mine", "LAND", { actor: "author", evidenceRef: theirEntry.id }),
    ).toThrow(EvidenceUnresolvedError);
  });

  it("accepts LAND citing an earlier entry of the same node, and records the ref", () => {
    const continuum = newContinuum();
    nodeInPhase(continuum, "node", "active");
    const activate = continuum.entries().find((entry) => entry.event === "ACTIVATE");
    if (activate === undefined) {
      throw new Error("test setup: no ACTIVATE entry");
    }
    const land = continuum.send("node", "LAND", { actor: "reviewer", evidenceRef: activate.id });
    expect(land).toMatchObject({ from: "active", to: "landed", evidenceRef: activate.id });
    expect(continuum.phaseOf("node")).toBe("landed");
  });

  it("refuses LAND citing an artefact the lander registered themselves", () => {
    const continuum = newContinuum();
    nodeInPhase(continuum, "node", "active");
    continuum.recordArtefact("node", "self-made", "author");
    expect(() =>
      continuum.send("node", "LAND", { actor: "author", evidenceRef: "self-made" }),
    ).toThrow(EvidenceUnresolvedError);
    continuum.send("node", "LAND", { actor: "reviewer", evidenceRef: "self-made" });
    expect(continuum.phaseOf("node")).toBe("landed");
  });

  it("refuses evidenceRef on non-LAND events so the record always replays", () => {
    const continuum = newContinuum();
    continuum.addNode("node", "author");
    const entriesBefore = continuum.entries().length;
    expect(() =>
      continuum.send("node", "ACTIVATE", { actor: "author", evidenceRef: "entry-1" }),
    ).toThrowError(expect.objectContaining({ code: "invalid_input" }));
    expect(continuum.phaseOf("node")).toBe("proposed");
    expect(continuum.entries().length).toBe(entriesBefore);
  });

  it("refuses LAND citing a self-registered artefact by its registration entry id", () => {
    const continuum = newContinuum();
    nodeInPhase(continuum, "node", "active");
    const registration = continuum.recordArtefact("node", "self-made", "author");
    expect(() =>
      continuum.send("node", "LAND", { actor: "author", evidenceRef: registration.id }),
    ).toThrow(EvidenceUnresolvedError);
    continuum.send("node", "LAND", { actor: "reviewer", evidenceRef: registration.id });
    expect(continuum.phaseOf("node")).toBe("landed");
  });

  it("refuses LAND citing the lander's own transition entry, and accepts it from a different actor", () => {
    const continuum = newContinuum();
    nodeInPhase(continuum, "node", "active");
    const activate = continuum.entries().find((entry) => entry.event === "ACTIVATE");
    if (activate === undefined) {
      throw new Error("test setup: no ACTIVATE entry");
    }
    // "author" performed ACTIVATE, so citing that entry is self-manufactured evidence.
    expect(() =>
      continuum.send("node", "LAND", { actor: "author", evidenceRef: activate.id }),
    ).toThrow(EvidenceUnresolvedError);
    expect(continuum.phaseOf("node")).toBe("active");
    continuum.send("node", "LAND", { actor: "reviewer", evidenceRef: activate.id });
    expect(continuum.phaseOf("node")).toBe("landed");
  });

  it("refuses non-string evidenceRef with a ContinuumError, not a raw TypeError", () => {
    const continuum = newContinuum();
    nodeInPhase(continuum, "node", "active");
    expect(() =>
      continuum.send("node", "LAND", {
        actor: "reviewer",
        evidenceRef: null as unknown as string,
      }),
    ).toThrow(EvidenceRequiredError);
    expect(() =>
      continuum.send("node", "LAND", {
        actor: "reviewer",
        evidenceRef: 42 as unknown as string,
      }),
    ).toThrow(EvidenceUnresolvedError);
    expect(continuum.phaseOf("node")).toBe("active");
    expect(continuum.resolvesEvidence("node", null as unknown as string)).toBe(false);
  });

  it("canonicalises surrounding whitespace on actors and ids before storage and comparison", () => {
    const continuum = newContinuum();
    continuum.addNode(" node ", " author ");
    expect(continuum.entries()[0]).toMatchObject({ nodeId: "node", actor: "author" });
    expect(() => continuum.addNode("node", "author")).toThrowError(
      expect.objectContaining({ code: "duplicate_node" }),
    );
    continuum.send("node", "ACTIVATE", { actor: "author" });
    continuum.send("node", "GATE", { actor: " requester " });
    expect(continuum.snapshotOf("node").data.gateRequester).toBe("requester");
    expect(() => continuum.send("node", "GATE_APPROVE", { actor: "requester " })).toThrow(
      SelfApprovalError,
    );
    const other = newContinuum();
    nodeInPhase(other, "node", "active");
    other.recordArtefact("node", " build-1 ", "ci");
    expect(() => other.send("node", "LAND", { actor: " ci ", evidenceRef: "build-1" })).toThrow(
      EvidenceUnresolvedError,
    );
    expect(continuum.hasNode(" node ")).toBe(true);
    expect(continuum.hasNode("node")).toBe(true);
    expect(continuum.resolvesEvidence(" node ", ` ${continuum.entries()[0]?.id} `)).toBe(true);
    expect(other.resolvesEvidence(" node ", " build-1 ")).toBe(true);
    const desc = describePhase("active") as unknown as { summary: string };
    desc.summary = "mutated";
    expect(describePhase("active").summary).toBe("Being worked.");
    expect(describePhase("active")).not.toBe(describePhase("active"));
  });

  it("refuses blank actor/node/artefact ids and entry-namespace artefact ids", () => {
    const continuum = newContinuum();
    expect(() => continuum.addNode("node", "")).toThrowError(
      expect.objectContaining({ code: "invalid_input" }),
    );
    continuum.addNode("node", "author");
    expect(() => continuum.recordArtefact("node", "entry-1", "ci")).toThrowError(
      expect.objectContaining({ code: "invalid_input" }),
    );
    expect(() => continuum.recordArtefact("node", "", "ci")).toThrowError(
      expect.objectContaining({ code: "invalid_input" }),
    );
    expect(() => continuum.send("node", "ACTIVATE", { actor: "  " })).toThrowError(
      expect.objectContaining({ code: "invalid_input" }),
    );
  });

  it("replay with the producing clock refuses a tampered timestamp", () => {
    const continuum = newContinuum();
    continuum.addNode("node", "author");
    const forged = continuum.entries().map((entry) => ({ ...entry }));
    (forged[0] as unknown as { timestamp: string }).timestamp = "1999-01-01T00:00:00.000Z";
    expect(() =>
      replayContinuum(forged, { clock: fakeClock(), authenticateActor }),
    ).toThrow();
  });

  it("accepts LAND citing a registered artefact id", () => {
    const continuum = newContinuum();
    nodeInPhase(continuum, "node", "active");
    continuum.recordArtefact("node", "test-run-2026-12-30-001", "ci");
    const land = continuum.send("node", "LAND", {
      actor: "author",
      evidenceRef: "test-run-2026-12-30-001",
    });
    expect(land.to).toBe("landed");
  });
});

describe("gates are never self-approved", () => {
  it("refuses GATE_APPROVE and GATE_REJECT by the gate requester", () => {
    for (const event of ["GATE_APPROVE", "GATE_REJECT"] as const) {
      const continuum = newContinuum();
      nodeInPhase(continuum, "node", "gated");
      expect(() => continuum.send("node", event, { actor: "requester" })).toThrow(
        SelfApprovalError,
      );
      expect(continuum.phaseOf("node")).toBe("gated");
      expect(continuum.snapshotOf("node").data.gateRequester).toBe("requester");
    }
  });

  it("accepts GATE_APPROVE and GATE_REJECT by a distinct approver", () => {
    const approve = newContinuum();
    nodeInPhase(approve, "node", "gated");
    approve.send("node", "GATE_APPROVE", { actor: "approver" });
    expect(approve.phaseOf("node")).toBe("active");
    expect(approve.snapshotOf("node").data.gateRequester).toBeUndefined();

    const reject = newContinuum();
    nodeInPhase(reject, "node", "gated");
    reject.send("node", "GATE_REJECT", { actor: "approver" });
    expect(reject.phaseOf("node")).toBe("held");
    expect(reject.snapshotOf("node").data.heldFrom).toBe("gated");
  });
});

describe("held: RESUME returns to the recorded origin; REPROPOSE restarts", () => {
  it("HOLD from active, then RESUME returns to active", () => {
    const continuum = newContinuum();
    nodeInPhase(continuum, "node", "active");
    continuum.send("node", "HOLD", { actor: "author" });
    expect(continuum.snapshotOf("node").data.heldFrom).toBe("active");
    continuum.send("node", "RESUME", { actor: "author" });
    expect(continuum.phaseOf("node")).toBe("active");
    expect(continuum.snapshotOf("node").data.heldFrom).toBeUndefined();
  });

  it("BLOCK from gated, then RESUME returns to gated with the gate intact", () => {
    const continuum = newContinuum();
    nodeInPhase(continuum, "node", "gated");
    continuum.send("node", "BLOCK", { actor: "author" });
    expect(continuum.snapshotOf("node").data.heldFrom).toBe("gated");
    continuum.send("node", "RESUME", { actor: "author" });
    expect(continuum.phaseOf("node")).toBe("gated");
    // The gate survived the hold: its requester still cannot self-approve.
    expect(() => continuum.send("node", "GATE_APPROVE", { actor: "requester" })).toThrow(
      SelfApprovalError,
    );
  });

  it("GATE_REJECT holds from gated, and RESUME returns to gated", () => {
    const continuum = newContinuum();
    nodeInPhase(continuum, "node", "gated");
    continuum.send("node", "GATE_REJECT", { actor: "approver" });
    expect(continuum.phaseOf("node")).toBe("held");
    continuum.send("node", "RESUME", { actor: "author" });
    expect(continuum.phaseOf("node")).toBe("gated");
  });

  it("REPROPOSE from held returns to proposed and clears the hold record", () => {
    const continuum = newContinuum();
    nodeInPhase(continuum, "node", "held");
    continuum.send("node", "REPROPOSE", { actor: "author" });
    expect(continuum.phaseOf("node")).toBe("proposed");
    expect(continuum.snapshotOf("node").data).toEqual({});
    continuum.send("node", "ACTIVATE", { actor: "author" });
    expect(continuum.phaseOf("node")).toBe("active");
  });
});

describe("landed is terminal", () => {
  it("refuses every event from landed, with state and record unchanged", () => {
    const continuum = newContinuum();
    nodeInPhase(continuum, "node", "landed");
    const entriesBefore = continuum.entries().length;
    for (const event of CONTINUUM_EVENTS) {
      expect(() => sendForTable(continuum, "node", "landed", event)).toThrow(
        IllegalTransitionError,
      );
    }
    expect(continuum.phaseOf("node")).toBe("landed");
    expect(continuum.entries().length).toBe(entriesBefore);
  });
});

describe("record and replay", () => {
  function exercisedContinuum(): Continuum {
    const continuum = newContinuum();
    continuum.addNode("alpha", "author");
    continuum.addNode("beta", "author");
    continuum.send("alpha", "ACTIVATE", { actor: "author" });
    continuum.send("alpha", "GATE", { actor: "requester" });
    continuum.send("alpha", "GATE_APPROVE", { actor: "approver" });
    continuum.send("alpha", "HOLD", { actor: "author" });
    continuum.send("alpha", "RESUME", { actor: "author" });
    continuum.recordArtefact("alpha", "build-9049", "ci");
    continuum.send("alpha", "LAND", { actor: "author", evidenceRef: "build-9049" });
    continuum.send("beta", "ACTIVATE", { actor: "author" });
    continuum.send("beta", "GATE", { actor: "requester" });
    continuum.send("beta", "BLOCK", { actor: "author" });
    return continuum;
  }

  it("replay refuses without an authenticator, and refuses a forged approver under one", () => {
    const continuum = exercisedContinuum();
    const base = continuum.entries();
    // Without an authenticator, actors would come from the record itself.
    expect(() => replayContinuum(base, { clock: fakeClock() })).toThrowError(
      expect.objectContaining({ code: "invalid_input" }),
    );
    // An authenticator that knows only the original actors refuses a record
    // whose approver was forged to an unknown label.
    const known = new Set(base.map((entry) => entry.actor));
    const onlyKnown = (actor: string): string => {
      if (!known.has(actor)) {
        throw new ContinuumError("invalid_input", "unknown actor");
      }
      return actor;
    };
    expect(() =>
      replayContinuum(base, { clock: fakeClock(), authenticateActor: onlyKnown }),
    ).not.toThrow();
    const forged = base.map((entry) => ({ ...entry }));
    const approve = forged.find((entry) => entry.event === "GATE_APPROVE");
    if (approve === undefined) {
      throw new Error("test setup: no GATE_APPROVE entry");
    }
    (approve as unknown as { actor: string }).actor = "forged-approver";
    expect(() =>
      replayContinuum(forged, { clock: fakeClock(), authenticateActor: onlyKnown }),
    ).toThrow();
  });

  it("appends one entry per accepted transition, stamped by the injected clock", () => {
    const continuum = exercisedContinuum();
    const entries = continuum.entries();
    expect(entries.length).toBe(12);
    expect(entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(entries[0]).toMatchObject({
      id: "entry-1",
      kind: "transition",
      nodeId: "alpha",
      from: null,
      event: "PROPOSE",
      to: "proposed",
      actor: "author",
      timestamp: "2026-12-30T00:00:00.000Z",
    });
    expect(entries[11]).toMatchObject({
      nodeId: "beta",
      from: "gated",
      event: "BLOCK",
      to: "held",
      timestamp: "2026-12-30T00:00:11.000Z",
    });
  });

  it("replay reconstructs every node's state exactly", () => {
    const continuum = exercisedContinuum();
    const replayed = replayContinuum(continuum.entries(), {
      clock: fakeClock(),
      authenticateActor,
    });
    expect([...replayed.keys()].sort()).toEqual(["alpha", "beta"]);
    for (const nodeId of continuum.nodeIds()) {
      expect(replayed.get(nodeId)).toEqual(continuum.snapshotOf(nodeId));
    }
    expect(replayed.get("alpha")).toEqual({ state: "landed", data: {} });
    expect(replayed.get("beta")).toEqual({
      state: "held",
      data: { heldFrom: "gated", gateRequester: "requester" },
    });
  });

  it("replay refuses a tampered record (a transition the law does not list)", () => {
    const continuum = newContinuum();
    continuum.addNode("node", "author");
    continuum.send("node", "ACTIVATE", { actor: "author" });
    continuum.send("node", "GATE", { actor: "requester" });
    const forged = continuum.entries().map((entry) => ({ ...entry }));
    // Forge the record: the GATE entry becomes a LAND with no evidence.
    const gate = forged.find((entry) => entry.event === "GATE");
    if (gate === undefined) {
      throw new Error("test setup: no GATE entry");
    }
    gate.event = "LAND";
    gate.to = "landed";
    expect(() =>
      replayContinuum(forged, { clock: fakeClock(), authenticateActor }),
    ).toThrow(EvidenceRequiredError);
  });

  it("replay refuses a record whose entries do not match the replayed transitions", () => {
    const continuum = newContinuum();
    continuum.addNode("node", "author");
    continuum.send("node", "ACTIVATE", { actor: "author" });
    const forged = continuum.entries().map((entry) => ({ ...entry }));
    const activate = forged.find((entry) => entry.event === "ACTIVATE");
    if (activate === undefined) {
      throw new Error("test setup: no ACTIVATE entry");
    }
    // The entry claims ACTIVATE landed in `held`; replay produces `active`.
    activate.to = "held";
    expect(() =>
      replayContinuum(forged, { clock: fakeClock(), authenticateActor }),
    ).toThrow();
  });

  it("snapshotOf hands out a copy: mutating it cannot bypass the gate law or leak across nodes", () => {
    const continuum = newContinuum();
    continuum.addNode("a", "author");
    continuum.addNode("b", "author");
    const leaked = continuum.snapshotOf("a") as unknown as {
      state: string;
      data: { gateRequester?: string };
    };
    leaked.state = "landed";
    leaked.data.gateRequester = "author";
    expect(continuum.phaseOf("a")).toBe("proposed");
    expect(continuum.snapshotOf("a").data.gateRequester).toBeUndefined();
    expect(continuum.snapshotOf("b").data).toEqual({});
    continuum.send("a", "ACTIVATE", { actor: "author" });
    continuum.send("a", "GATE", { actor: "requester" });
    const gated = continuum.snapshotOf("a") as unknown as {
      data: { gateRequester?: string };
    };
    gated.data.gateRequester = "someone-else";
    expect(() => continuum.send("a", "GATE_APPROVE", { actor: "requester" })).toThrow(
      SelfApprovalError,
    );
  });

  it("replay refuses forged seq, id, kind, artefactId, and evidenceRef on non-LAND entries", () => {
    const continuum = newContinuum();
    continuum.addNode("node", "author");
    continuum.send("node", "ACTIVATE", { actor: "author" });
    continuum.recordArtefact("node", "build-1", "ci");
    const base = continuum.entries();
    const forgeries: Array<(entries: typeof base) => void> = [
      (entries) => {
        (entries[1] as unknown as { seq: number }).seq = 99;
      },
      (entries) => {
        (entries[1] as unknown as { id: string }).id = "entry-99";
      },
      (entries) => {
        (entries[1] as unknown as { id: string }).id = "entry-1";
      },
      (entries) => {
        (entries[1] as unknown as { kind: string }).kind = "artefact";
      },
      (entries) => {
        (entries[1] as unknown as { artefactId?: string }).artefactId = "forged";
      },
      (entries) => {
        (entries[1] as unknown as { evidenceRef?: string }).evidenceRef = "entry-1";
      },
      (entries) => {
        (entries[2] as unknown as { evidenceRef?: string }).evidenceRef = "entry-1";
      },
    ];
    for (const forge of forgeries) {
      const forged = base.map((entry) => ({ ...entry }));
      forge(forged);
      expect(() =>
        replayContinuum(forged, { clock: fakeClock(), authenticateActor }),
      ).toThrow();
    }
    expect(() =>
      replayContinuum(base, { clock: fakeClock(), authenticateActor }),
    ).not.toThrow();
  });

  it("the record handed out is a copy: mutating it changes nothing", () => {
    const continuum = exercisedContinuum();
    const entries = continuum.entries() as unknown as unknown[];
    entries.length = 0;
    expect(continuum.entries().length).toBe(12);
  });

  it("refuses duplicate nodes and unknown nodes", () => {
    const continuum = newContinuum();
    continuum.addNode("node", "author");
    expect(() => continuum.addNode("node", "author")).toThrowError(
      expect.objectContaining({ code: "duplicate_node" }),
    );
    expect(() => continuum.send("ghost", "ACTIVATE", { actor: "author" })).toThrowError(
      expect.objectContaining({ code: "unknown_node" }),
    );
  });
});
