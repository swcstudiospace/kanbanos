import { defineMachine } from "#continuum/kernel";
import type { Machine } from "#continuum/kernel";

/**
 * The dispatch lifecycle, as an explicit FSM on the kernel (kernel.ts),
 * mirroring the Session Provider's landed machine for in-app
 * board/dispatch views.
 *
 * Census §3.6: the Session Provider's dispatch machine already exists,
 * explicit-in-code outside this repo (a single `transition()` mutating
 * `{status, stage, version}`, emitting `job.stage` per transition and a
 * receipt per invocation). Its vocabulary is not reinvented here — this
 * machine mirrors it: `QUEUED → CLAIMED → RUNNING ⇄ WAITING_HITL →
 * terminal outcome | CANCELLED`, with the release path returning a
 * dispatch to `QUEUED`. State names are the continuum package's
 * snake_case; the provider's stage names ride in the machine data
 * (`stage`), exactly as the provider records them, and the terminal
 * outcome string rides there too (`outcome`, the provider's upper-cased
 * status at stage `done`).
 *
 * The continuum alignment is recorded as data
 * (DISPATCH_CONTINUUM_ALIGNMENT), not asserted by renaming: the provider
 * machine is already continuum-shaped (recorded transitions, evidence
 * receipts, a gated state only the gate owner clears). `completed` maps
 * to `landed` with the invocation receipt as its evidence; `cancelled`
 * maps to `held` — terminal in this machine, recorded in continuum terms
 * as stopped-with-reason. Census §3.4's session-control operations map
 * rides the same table (SESSION_CONTROL_ALIGNMENT): settled states
 * (`completed`, `interrupted`, `failed`, `needs_attention` in the
 * operation vocabulary) are that machine's `landed`, with the operation
 * receipt as evidence.
 */

export const DISPATCH_LIFECYCLE_STATES = [
  "queued",
  "claimed",
  "running",
  "waiting_hitl",
  "completed",
  "cancelled",
] as const;
export type DispatchLifecycleState = (typeof DISPATCH_LIFECYCLE_STATES)[number];

export const DISPATCH_LIFECYCLE_EVENTS = [
  "claim",
  "start",
  "hitl_required",
  "hitl_answered",
  "complete",
  "cancel",
  "release",
] as const;
export type DispatchLifecycleEvent = (typeof DISPATCH_LIFECYCLE_EVENTS)[number];

export interface DispatchLifecycleData {
  /** The provider's stage name for the current state, as recorded by the provider. */
  readonly stage?: string;
  /** The terminal outcome (the provider's upper-cased status), set at `complete`. */
  readonly outcome?: string;
}

export interface DispatchLifecycleContext {
  /** The terminal outcome string, supplied at `complete`. */
  readonly outcome?: string;
}

/** Continuum phase each dispatch state aligns to (see the header note). */
export const DISPATCH_CONTINUUM_ALIGNMENT: Readonly<
  Record<DispatchLifecycleState, "proposed" | "active" | "gated" | "held" | "landed">
> = {
  queued: "proposed",
  claimed: "proposed",
  running: "active",
  waiting_hitl: "gated",
  completed: "landed",
  cancelled: "held",
};

/**
 * Census §3.4's session-control operation statuses, aligned to continuum
 * phases on the same terms as the dispatch map: accepted/queued ≈
 * proposed, running ≈ active, needs_attention ≈ gated, and the settled
 * states ≈ landed with the operation receipt as evidence. `unknown` and
 * `idle` are pre-acceptance states; `proposed` is the closest continuum
 * phase and the map says so rather than inventing a phase for them.
 */
export const SESSION_CONTROL_ALIGNMENT: Readonly<
  Record<string, "proposed" | "active" | "gated" | "landed">
> = {
  unknown: "proposed",
  idle: "proposed",
  accepted: "proposed",
  queued: "proposed",
  running: "active",
  needs_attention: "gated",
  completed: "landed",
  interrupted: "landed",
  failed: "landed",
};

export const DISPATCH_LIFECYCLE_STATE_DESCRIPTIONS: Readonly<
  Record<DispatchLifecycleState, string>
> = {
  queued: "The dispatch is queued, awaiting a claim (provider stage: queued).",
  claimed: "A seat has claimed the dispatch (provider stage: claimed).",
  running: "The dispatch is being worked (provider stage: running).",
  waiting_hitl:
    "The dispatch is parked on a human-in-the-loop answer (provider stages: hitl / hitl-answered).",
  completed:
    "The dispatch reached its terminal outcome (provider stage: done; the outcome is in the machine data).",
  cancelled: "The dispatch was cancelled (provider stage: cancelled).",
};

const withStage =
  (stage: string) =>
  (snapshot: { readonly data: DispatchLifecycleData }): DispatchLifecycleData => ({
    ...snapshot.data,
    stage,
  });

export const dispatchLifecycleMachine: Machine<
  DispatchLifecycleState,
  DispatchLifecycleEvent,
  DispatchLifecycleData,
  DispatchLifecycleContext
> = defineMachine({
  states: DISPATCH_LIFECYCLE_STATES,
  events: DISPATCH_LIFECYCLE_EVENTS,
  terminal: ["completed", "cancelled"],
  transitions: [
    { from: "queued", event: "claim", to: "claimed", updateData: withStage("claimed") },
    { from: "queued", event: "cancel", to: "cancelled", updateData: withStage("cancelled") },
    { from: "claimed", event: "start", to: "running", updateData: withStage("running") },
    { from: "claimed", event: "release", to: "queued", updateData: withStage("queued") },
    { from: "claimed", event: "cancel", to: "cancelled", updateData: withStage("cancelled") },
    {
      from: "running",
      event: "hitl_required",
      to: "waiting_hitl",
      updateData: withStage("hitl"),
    },
    {
      from: "waiting_hitl",
      event: "hitl_answered",
      to: "running",
      updateData: withStage("hitl-answered"),
    },
    {
      from: "running",
      event: "complete",
      to: "completed",
      guard: (_snapshot, ctx) =>
        typeof ctx.outcome === "string" && ctx.outcome !== ""
          ? true
          : "complete requires a non-empty outcome",
      updateData: (snapshot, ctx) => ({
        ...snapshot.data,
        stage: "done",
        outcome: ctx.outcome as string,
      }),
    },
    { from: "running", event: "release", to: "queued", updateData: withStage("queued") },
    { from: "running", event: "cancel", to: "cancelled", updateData: withStage("cancelled") },
    {
      from: "waiting_hitl",
      event: "release",
      to: "queued",
      updateData: withStage("queued"),
    },
    {
      from: "waiting_hitl",
      event: "cancel",
      to: "cancelled",
      updateData: withStage("cancelled"),
    },
  ],
});
