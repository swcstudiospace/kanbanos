import type { WorkflowRunState } from "@kanbanos/shared/kanbanos-protocol-v4";
import type { BoardColumnId } from "@kanbanos/shared";
import { CONTINUUM_PHASES, describePhase, type ContinuumPhase } from "@kanbanos/continuum";
import type { StepRunStatus } from "@/components/workflow-graph/types.js";

export { CONTINUUM_PHASES, describePhase };
export type { ContinuumPhase };

/**
 * The five Graph Phase Continuum phases as a UI vocabulary (W6 design
 * language). Every lifecycle surface in the app already speaks one of three
 * local status dialects — board columns, workflow step statuses, workflow
 * run statuses. This module is the single translation table from those
 * dialects onto the continuum's phases (04-CENSUS §3.7), so a phase is one
 * object with one name, one token colour, and one summary everywhere it
 * appears — not a per-surface colour bucket.
 *
 * The map is the census's, not a cosmetic relabelling:
 * backlog ≈ proposed, running ≈ active, blocked ≈ gated (waiting on a
 * question someone else must answer), failed / stopped ≈ held (stopped
 * with a reason, resumable), done / completed ≈ landed.
 */
export const BOARD_COLUMN_PHASE: Readonly<Record<BoardColumnId, ContinuumPhase | null>> = {
  backlog: "proposed",
  running: "active",
  blocked: "gated",
  failed: "held",
  done: "landed",
  unclassified: null,
};

export const STEP_STATUS_PHASE: Readonly<Record<StepRunStatus, ContinuumPhase>> = {
  pending: "proposed",
  running: "active",
  failed: "held",
  done: "landed",
};

export const RUN_STATUS_PHASE: Readonly<Record<WorkflowRunState["status"], ContinuumPhase>> = {
  pending: "proposed",
  running: "active",
  stopped: "held",
  errored: "held",
  completed: "landed",
};

/**
 * The phase dot: shape + token colour per phase. Proposed is a hollow ring
 * (written down, not started — nothing filled in yet); the in-flight phases
 * are filled; held carries its ring as an alarm outline. Colour is never
 * the only channel: consumers pair the dot with the phase's name or summary
 * text (see ContinuumPhaseMark and DESIGN.md, "Continuum phase language").
 */
export const PHASE_DOT_CLASS: Readonly<Record<ContinuumPhase, string>> = {
  proposed: "border-[1.5px] border-phase-proposed bg-transparent",
  active: "bg-phase-active",
  gated: "bg-phase-gated",
  held: "bg-phase-held ring-2 ring-phase-held/30",
  landed: "bg-phase-landed",
};

/** Phase token colour as text (status words, counts, phase names). */
export const PHASE_TEXT_CLASS: Readonly<Record<ContinuumPhase, string>> = {
  proposed: "text-phase-proposed",
  active: "text-phase-active",
  gated: "text-phase-gated",
  held: "text-phase-held",
  landed: "text-phase-landed",
};

/** The phase's English name — the continuum package's own vocabulary. */
export const PHASE_NAME: Readonly<Record<ContinuumPhase, string>> = {
  proposed: "Proposed",
  active: "Active",
  gated: "Gated",
  held: "Held",
  landed: "Landed",
};
