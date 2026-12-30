import { defineMachine } from "#continuum/kernel";
import type { Machine } from "#continuum/kernel";

/**
 * The v4 session lifecycle, as an explicit FSM on the kernel (kernel.ts).
 *
 * Census §3.3 found this machine implicit: the states are the
 * `sessionPhaseSchema` zod enum in
 * `packages/shared/src/kanbanos-protocol-v4/snapshot.ts`, and the
 * transitions existed only as conditionals across the CLI runtime and the
 * sessions-index stores. This machine states the same law as data. State
 * names are the continuum package's snake_case; the exact v4 wire names
 * are carried in SESSION_LIFECYCLE_V4_VOCABULARY so the mapping is data,
 * not convention.
 *
 * `draft`'s ephemerality is a stated property of this machine, not a
 * comment: SESSION_LIFECYCLE_PROPERTIES records that a draft is
 * memory-only, is not persisted, and does not survive a CLI restart
 * (it is visible in the sessions index but has no row). Every other
 * state is persisted. First input is what moves a session out of
 * `draft` (to `prewarming`, per the schema's own note).
 */

export const SESSION_LIFECYCLE_STATES = [
  "draft",
  "prewarming",
  "running",
  "completed_success",
  "completed_interrupted",
  "error",
] as const;
export type SessionLifecycleState = (typeof SESSION_LIFECYCLE_STATES)[number];

export const SESSION_LIFECYCLE_EVENTS = [
  "first_input",
  "warmed",
  "succeed",
  "interrupt",
  "fail",
] as const;
export type SessionLifecycleEvent = (typeof SESSION_LIFECYCLE_EVENTS)[number];

/** The v4 protocol's wire names (`sessionPhaseSchema`), per machine state. */
export type V4SessionPhase =
  | "draft"
  | "prewarming"
  | "running"
  | "completedSuccess"
  | "completedInterrupted"
  | "error";

export const SESSION_LIFECYCLE_V4_VOCABULARY: Readonly<
  Record<SessionLifecycleState, V4SessionPhase>
> = {
  draft: "draft",
  prewarming: "prewarming",
  running: "running",
  completed_success: "completedSuccess",
  completed_interrupted: "completedInterrupted",
  error: "error",
};

export interface SessionLifecycleStateProperties {
  /** Whether a session in this state is written to durable storage. */
  readonly persisted: boolean;
  /** Whether the state exists only in memory. */
  readonly memoryOnly: boolean;
  /** Whether a session in this state is still present after a CLI restart. */
  readonly survivesCliRestart: boolean;
}

export const SESSION_LIFECYCLE_PROPERTIES: Readonly<
  Record<SessionLifecycleState, SessionLifecycleStateProperties>
> = {
  // The draft ruling (snapshot.ts): memory-only, sessions-index visible,
  // no row, not persisted, gone on CLI restart.
  draft: { persisted: false, memoryOnly: true, survivesCliRestart: false },
  prewarming: { persisted: true, memoryOnly: false, survivesCliRestart: true },
  running: { persisted: true, memoryOnly: false, survivesCliRestart: true },
  completed_success: { persisted: true, memoryOnly: false, survivesCliRestart: true },
  completed_interrupted: { persisted: true, memoryOnly: false, survivesCliRestart: true },
  error: { persisted: true, memoryOnly: false, survivesCliRestart: true },
};

export interface SessionLifecycleData {
  /** Free-form detail recorded by the driver (e.g. the failure's summary). */
  readonly detail?: string;
}

export const SESSION_LIFECYCLE_STATE_DESCRIPTIONS: Readonly<Record<SessionLifecycleState, string>> =
  {
    draft:
      "Memory-only session shell: visible in the sessions index, no persisted row, gone on CLI restart.",
    prewarming: "First input received; the session is being prepared to run.",
    running: "The session is actively running.",
    completed_success: "The session completed successfully (terminal).",
    completed_interrupted: "The session ended by interruption (terminal).",
    error: "The session ended in error (terminal).",
  };

export const sessionLifecycleMachine: Machine<
  SessionLifecycleState,
  SessionLifecycleEvent,
  SessionLifecycleData,
  null
> = defineMachine({
  states: SESSION_LIFECYCLE_STATES,
  events: SESSION_LIFECYCLE_EVENTS,
  terminal: ["completed_success", "completed_interrupted", "error"],
  transitions: [
    { from: "draft", event: "first_input", to: "prewarming" },
    { from: "prewarming", event: "warmed", to: "running" },
    { from: "prewarming", event: "interrupt", to: "completed_interrupted" },
    { from: "prewarming", event: "fail", to: "error" },
    { from: "running", event: "succeed", to: "completed_success" },
    { from: "running", event: "interrupt", to: "completed_interrupted" },
    { from: "running", event: "fail", to: "error" },
  ],
});
