import { describe, expect, it } from "vitest";

import { CONTINUUM_PHASES, describePhase } from "@kanbanos/continuum";
import {
  BOARD_COLUMN_PHASE,
  PHASE_DOT_CLASS,
  PHASE_NAME,
  PHASE_TEXT_CLASS,
  RUN_STATUS_PHASE,
  STEP_STATUS_PHASE,
} from "@/components/continuum/phase.js";

describe("continuum phase UI mapping (W6)", () => {
  it("maps every board column onto the census §3.7 phase map", () => {
    expect(BOARD_COLUMN_PHASE).toEqual({
      backlog: "proposed",
      running: "active",
      blocked: "gated",
      failed: "held",
      done: "landed",
      unclassified: null,
    });
  });

  it("maps every workflow step status onto a phase", () => {
    expect(STEP_STATUS_PHASE).toEqual({
      pending: "proposed",
      running: "active",
      failed: "held",
      done: "landed",
    });
  });

  it("maps every workflow run status onto a phase", () => {
    expect(RUN_STATUS_PHASE).toEqual({
      pending: "proposed",
      running: "active",
      stopped: "held",
      errored: "held",
      completed: "landed",
    });
  });

  it("covers every continuum phase with a dot class, a text class, and a name", () => {
    for (const phase of CONTINUUM_PHASES) {
      expect(PHASE_DOT_CLASS[phase], phase).toContain("phase-");
      expect(PHASE_TEXT_CLASS[phase], phase).toBe(`text-phase-${phase}`);
      expect(PHASE_NAME[phase].length, phase).toBeGreaterThan(0);
      expect(describePhase(phase).summary.length, phase).toBeGreaterThan(0);
    }
    expect(Object.keys(PHASE_DOT_CLASS).sort()).toEqual([...CONTINUUM_PHASES].sort());
  });

  it("keeps proposed hollow and held ringed (shape, not colour alone)", () => {
    expect(PHASE_DOT_CLASS.proposed).toContain("border-phase-proposed");
    expect(PHASE_DOT_CLASS.proposed).toContain("bg-transparent");
    expect(PHASE_DOT_CLASS.held).toContain("ring-phase-held/30");
  });
});
