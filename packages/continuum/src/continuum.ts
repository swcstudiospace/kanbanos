import {
  ContinuumError,
  EvidenceRequiredError,
  EvidenceUnresolvedError,
  SelfApprovalError,
} from "#continuum/errors";
import { defineMachine } from "#continuum/kernel";
import type { Machine, MachineSnapshot } from "#continuum/kernel";

/**
 * The Graph Phase Continuum, expressed on the FSM kernel (kernel.ts).
 *
 * A node is always in exactly one phase. The transition set below is the
 * whole law — no other transition exists:
 *
 *   proposed --ACTIVATE--> active
 *   active   --GATE--> gated            (records the gate requester)
 *   active   --LAND--> landed           (evidence-gated, see below)
 *   active   --HOLD/BLOCK--> held       (records the origin phase)
 *   gated    --GATE_APPROVE--> active   (never by the gate requester)
 *   gated    --GATE_REJECT--> held      (never by the gate requester; origin = gated)
 *   gated    --HOLD/BLOCK--> held       (records the origin phase)
 *   held     --RESUME--> the phase it was held from
 *   held     --REPROPOSE--> proposed
 *
 * `landed` is terminal. A refused transition throws and changes nothing: no
 * state change, no record entry.
 *
 * LAND evidence rule: the LAND call must carry an `evidenceRef`, and the ref
 * resolves only when it names something that already happened in this
 * continuum's own record for the same node — either the id of an earlier
 * record entry (`entry-<seq>`) or the id of an artefact registered earlier
 * with `recordArtefact` — and the entry it names was authored by a different
 * actor than the lander. An actor may not manufacture its own LAND evidence,
 * by registering an artefact or by performing a transition (e.g. ACTIVATE)
 * and citing their own entry. Artefact ids may not collide with the
 * entry-id namespace. A bare assertion string resolves to nothing and is
 * refused with EvidenceUnresolvedError; a missing ref is refused with
 * EvidenceRequiredError.
 *
 * Actor identity is a caller-supplied string label. The package cannot
 * authenticate it: callers MUST pass an identity authenticated by their own
 * layer (or supply `authenticateActor` in options to canonicalise/verify
 * it), never raw user input — otherwise self-approval and evidence
 * separation are only as strong as the label. Empty/blank actors, node ids
 * and artefact ids are refused.
 *
 * The record is append-only. Every accepted transition appends exactly one
 * entry; node creation and artefact registration are entries too. A node's
 * state is derivable by replaying the record (`replayContinuum`), and replay
 * re-checks every step against the same law. Replay therefore requires the
 * caller to pass `authenticateActor`: actors are otherwise taken from the
 * (forgeable) record itself, and replay could not vouch for self-approval or
 * evidence-separation decisions against a re-attributed record. With an
 * authenticator supplied, each entry's actor is re-authenticated and the
 * replayed actor must equal the recorded one. Timestamps carry no external
 * anchor either: when the caller passes the same `clock` to replay that
 * produced the record, timestamps are compared and a mismatch throws.
 */

export const CONTINUUM_PHASES = ["proposed", "active", "gated", "held", "landed"] as const;
export type ContinuumPhase = (typeof CONTINUUM_PHASES)[number];

export const CONTINUUM_EVENTS = [
  "ACTIVATE",
  "GATE",
  "LAND",
  "HOLD",
  "BLOCK",
  "GATE_APPROVE",
  "GATE_REJECT",
  "RESUME",
  "REPROPOSE",
] as const;
export type ContinuumEvent = (typeof CONTINUUM_EVENTS)[number];

/** Per-node data the machine carries alongside the phase. */
export interface ContinuumNodeData {
  /** The phase the node was held from, recorded at HOLD/BLOCK (and at GATE_REJECT). RESUME returns here. */
  readonly heldFrom?: ContinuumPhase;
  /** The identity that raised the current gate, recorded at GATE. */
  readonly gateRequester?: string;
}

export type ContinuumSnapshot = MachineSnapshot<ContinuumPhase, ContinuumNodeData>;

/** Context handed to the kernel on each continuum transition. */
export interface ContinuumTransitionContext {
  readonly actor: string;
  readonly evidenceRef?: string;
  /** Supplied by the record owner: does this ref resolve in the record so far, for this node? */
  readonly resolvesEvidence?: (evidenceRef: string) => boolean;
}

function landGuard(
  _snapshot: ContinuumSnapshot,
  ctx: ContinuumTransitionContext,
): boolean | string {
  // Runtime callers can bypass the types: a non-string ref must refuse with
  // a ContinuumError here, never a raw TypeError on `.length`.
  const ref: unknown = ctx.evidenceRef;
  if (
    ref === undefined ||
    ref === null ||
    (typeof ref === "string" && ref.length === 0)
  ) {
    // The node id is not in scope here; the Continuum wrapper rethrows this
    // as EvidenceRequiredError with the node id attached. Guard-thrown
    // ContinuumErrors propagate through the kernel unchanged, so throw a
    // marker the wrapper recognises by code.
    throw new EvidenceRequiredError("");
  }
  if (typeof ref !== "string") {
    throw new EvidenceUnresolvedError("", String(ref));
  }
  if (ctx.resolvesEvidence === undefined || !ctx.resolvesEvidence(ref)) {
    throw new EvidenceUnresolvedError("", ref);
  }
  return true;
}

function notSelfApproval(
  snapshot: ContinuumSnapshot,
  ctx: ContinuumTransitionContext,
): boolean | string {
  const requester = snapshot.data.gateRequester;
  if (requester !== undefined && ctx.actor === requester) {
    throw new SelfApprovalError("", ctx.actor);
  }
  return true;
}

function resumeGuard(snapshot: ContinuumSnapshot): boolean | string {
  return snapshot.data.heldFrom !== undefined
    ? true
    : "RESUME requires a recorded origin phase (heldFrom)";
}

/** The continuum machine: the transition set above, as data, on the kernel. */
export const continuumMachine: Machine<
  ContinuumPhase,
  ContinuumEvent,
  ContinuumNodeData,
  ContinuumTransitionContext
> = defineMachine<ContinuumPhase, ContinuumEvent, ContinuumNodeData, ContinuumTransitionContext>({
  states: CONTINUUM_PHASES,
  events: CONTINUUM_EVENTS,
  terminal: ["landed"],
  transitions: [
    { from: "proposed", event: "ACTIVATE", to: "active", action: "activate" },
    {
      from: "active",
      event: "GATE",
      to: "gated",
      action: "raise-gate",
      updateData: (snapshot, ctx) => ({ ...snapshot.data, gateRequester: ctx.actor }),
    },
    {
      from: "active",
      event: "LAND",
      to: "landed",
      action: "land",
      guard: landGuard,
    },
    {
      from: "active",
      event: "HOLD",
      to: "held",
      action: "hold",
      updateData: (snapshot) => ({ ...snapshot.data, heldFrom: "active" as const }),
    },
    {
      from: "active",
      event: "BLOCK",
      to: "held",
      action: "block",
      updateData: (snapshot) => ({ ...snapshot.data, heldFrom: "active" as const }),
    },
    {
      from: "gated",
      event: "GATE_APPROVE",
      to: "active",
      action: "approve-gate",
      guard: notSelfApproval,
      updateData: () => ({}),
    },
    {
      from: "gated",
      event: "GATE_REJECT",
      to: "held",
      action: "reject-gate",
      guard: notSelfApproval,
      updateData: (snapshot) => ({ ...snapshot.data, heldFrom: "gated" as const }),
    },
    {
      from: "gated",
      event: "HOLD",
      to: "held",
      action: "hold",
      updateData: (snapshot) => ({ ...snapshot.data, heldFrom: "gated" as const }),
    },
    {
      from: "gated",
      event: "BLOCK",
      to: "held",
      action: "block",
      updateData: (snapshot) => ({ ...snapshot.data, heldFrom: "gated" as const }),
    },
    {
      from: "held",
      event: "RESUME",
      resolveTo: (snapshot) => snapshot.data.heldFrom as ContinuumPhase,
      action: "resume",
      guard: resumeGuard,
      updateData: (snapshot) =>
        snapshot.data.gateRequester !== undefined
          ? { gateRequester: snapshot.data.gateRequester }
          : {},
    },
    {
      from: "held",
      event: "REPROPOSE",
      to: "proposed",
      action: "repropose",
      updateData: () => ({}),
    },
  ],
  enterActions: {
    proposed: ["enter:proposed"],
    active: ["enter:active"],
    gated: ["enter:gated"],
    held: ["enter:held"],
    landed: ["enter:landed"],
  },
  exitActions: {
    proposed: ["exit:proposed"],
    active: ["exit:active"],
    gated: ["exit:gated"],
    held: ["exit:held"],
  },
});

export interface ContinuumPhaseDescription {
  readonly summary: string;
  readonly terminal: boolean;
}

const PHASE_DESCRIPTIONS: Readonly<Record<ContinuumPhase, ContinuumPhaseDescription>> = {
  proposed: { summary: "Written down, not started.", terminal: false },
  active: { summary: "Being worked.", terminal: false },
  gated: { summary: "Waiting on a named question someone else must answer.", terminal: false },
  held: {
    summary: "Stopped or blocked, with a reason; RESUME returns to the phase it was held from.",
    terminal: false,
  },
  landed: { summary: "Done, with evidence. Terminal: nothing leaves it.", terminal: true },
};

export function describePhase(phase: ContinuumPhase): ContinuumPhaseDescription {
  if (!Object.hasOwn(PHASE_DESCRIPTIONS, phase)) {
    throw new ContinuumError("illegal_transition", `unknown continuum phase`);
  }
  return { ...PHASE_DESCRIPTIONS[phase] };
}

/** One append-only record entry. `seq` is 1-based and gap-free; `id` is `entry-<seq>`. */
export interface ContinuumEntry {
  readonly seq: number;
  readonly id: string;
  readonly kind: "transition" | "artefact";
  readonly nodeId: string;
  /** Null only on the node-creation entry. */
  readonly from: ContinuumPhase | null;
  readonly event: ContinuumEvent | "PROPOSE" | "RECORD_ARTEFACT";
  /** Null only on artefact entries. */
  readonly to: ContinuumPhase | null;
  readonly actor: string;
  readonly evidenceRef?: string;
  readonly artefactId?: string;
  /** From the injected clock. */
  readonly timestamp: string;
}

export interface ContinuumOptions {
  /** Injected clock; defaults to the wall clock as ISO strings. */
  readonly clock?: () => string;
  /**
   * Verify/canonicalise a caller-supplied actor label into the identity the
   * record stores and the law compares. Throw to refuse an unauthenticated
   * actor. Defaults to identity (label taken as-is, must be non-blank).
   */
  readonly authenticateActor?: (actor: string) => string;
}

const ENTRY_ID_PATTERN = /^entry-\d+$/;

function requireNonBlank(value: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ContinuumError("invalid_input", `${label} must be a non-empty string`);
  }
  return value.trim();
}

/** Canonical form for lookup-only paths (no refusal): surrounding whitespace never distinguishes an id. */
function canonicalId(value: string): string {
  return typeof value === "string" ? value.trim() : value;
}

export interface SendInput {
  readonly actor: string;
  readonly evidenceRef?: string;
}

export class Continuum {
  readonly #clock: () => string;
  readonly #authenticateActor: (actor: string) => string;
  readonly #entries: ContinuumEntry[] = [];
  readonly #nodes = new Map<string, ContinuumSnapshot>();

  constructor(options: ContinuumOptions = {}) {
    this.#clock = options.clock ?? (() => new Date().toISOString());
    this.#authenticateActor = options.authenticateActor ?? ((actor) => actor);
  }

  #actor(actor: string): string {
    return requireNonBlank(this.#authenticateActor(requireNonBlank(actor, "actor")), "actor");
  }

  /**
   * The actor of the entry an evidence ref names (by entry id, or by artefact
   * id for artefact entries), for this node. Undefined when nothing matches.
   * Applies to transition entries too: an actor who performed ACTIVATE (or any
   * own transition) cannot then cite that entry as independent LAND evidence.
   */
  #evidenceActor(nodeId: string, evidenceRef: string): string | undefined {
    for (const entry of this.#entries) {
      if (
        entry.nodeId === nodeId &&
        (entry.id === evidenceRef ||
          (entry.kind === "artefact" && entry.artefactId === evidenceRef))
      ) {
        return entry.actor;
      }
    }
    return undefined;
  }

  #append(entry: Omit<ContinuumEntry, "seq" | "id" | "timestamp">): ContinuumEntry {
    const seq = this.#entries.length + 1;
    const full: ContinuumEntry = {
      ...entry,
      seq,
      id: `entry-${seq}`,
      timestamp: this.#clock(),
    };
    this.#entries.push(full);
    return { ...full };
  }

  #snapshotOf(nodeId: string): ContinuumSnapshot {
    const snapshot = this.#nodes.get(canonicalId(nodeId));
    if (snapshot === undefined) {
      throw new ContinuumError("unknown_node", `unknown continuum node`);
    }
    return snapshot;
  }

  /** Create a node in `proposed`. Appends the creation entry. */
  addNode(nodeId: string, actor: string): ContinuumEntry {
    nodeId = requireNonBlank(nodeId, "nodeId");
    actor = this.#actor(actor);
    if (this.#nodes.has(nodeId)) {
      throw new ContinuumError("duplicate_node", `continuum node already exists`);
    }
    const entry = this.#append({
      kind: "transition",
      nodeId,
      from: null,
      event: "PROPOSE",
      to: "proposed",
      actor,
    });
    this.#nodes.set(nodeId, { state: "proposed", data: {} });
    return entry;
  }

  /**
   * Register an artefact that exists outside the transition flow (a test
   * run, a build, an observed response) so a later LAND can cite it as
   * evidence. Appends an artefact entry; the node's phase does not change.
   */
  recordArtefact(nodeId: string, artefactId: string, actor: string): ContinuumEntry {
    nodeId = requireNonBlank(nodeId, "nodeId");
    artefactId = requireNonBlank(artefactId, "artefactId");
    actor = this.#actor(actor);
    this.#snapshotOf(nodeId);
    // Artefact ids share the evidence-ref namespace with entry ids; a ref
    // like `entry-1` must never be ambiguous between the two.
    if (ENTRY_ID_PATTERN.test(artefactId) || this.#entries.some((e) => e.id === artefactId)) {
      throw new ContinuumError(
        "invalid_input",
        `artefact id collides with the record entry-id namespace`,
      );
    }
    for (const entry of this.#entries) {
      if (entry.kind === "artefact" && entry.artefactId === artefactId) {
        throw new ContinuumError("duplicate_artefact", `artefact id already registered`);
      }
    }
    return this.#append({
      kind: "artefact",
      nodeId,
      from: this.#snapshotOf(nodeId).state,
      event: "RECORD_ARTEFACT",
      to: null,
      actor,
      artefactId,
    });
  }

  /**
   * Does `evidenceRef` resolve in the record so far for this node? True when
   * it is the id of an earlier entry for the node, or the artefact id of an
   * earlier artefact entry for the node. Nothing else resolves. (Resolution
   * alone is not LAND eligibility: the entry's actor must also differ from
   * the lander — see `send`.)
   */
  resolvesEvidence(nodeId: string, evidenceRef: string): boolean {
    nodeId = canonicalId(nodeId);
    evidenceRef = canonicalId(evidenceRef);
    for (const entry of this.#entries) {
      if (entry.nodeId !== nodeId) {
        continue;
      }
      if (entry.id === evidenceRef) {
        return true;
      }
      if (entry.kind === "artefact" && entry.artefactId === evidenceRef) {
        return true;
      }
    }
    return false;
  }

  /**
   * Attempt a transition. On success exactly one entry is appended and the
   * node's snapshot advances. On refusal a ContinuumError is thrown and
   * nothing changes.
   */
  send(nodeId: string, event: ContinuumEvent, input: SendInput): ContinuumEntry {
    nodeId = requireNonBlank(nodeId, "nodeId");
    const actor = this.#actor(input.actor);
    if (input.evidenceRef !== undefined && event !== "LAND") {
      throw new ContinuumError("invalid_input", `evidenceRef is only accepted on LAND transitions`);
    }
    const evidenceRef =
      input.evidenceRef !== undefined ? canonicalId(input.evidenceRef) : undefined;
    const snapshot = this.#snapshotOf(nodeId);
    let outcome;
    try {
      outcome = continuumMachine.transition(snapshot, event, {
        actor,
        ...(evidenceRef !== undefined ? { evidenceRef } : {}),
        // Evidence manufactured by the lander itself is not independent
        // evidence: neither an artefact they registered (cited by artefact
        // id or by its registration entry id) nor any entry they authored
        // (e.g. their own ACTIVATE) resolves for this LAND.
        resolvesEvidence: (ref) =>
          this.resolvesEvidence(nodeId, ref) && this.#evidenceActor(nodeId, ref) !== actor,
      });
    } catch (error) {
      // The machine-level guards throw evidence/self-approval errors without
      // the node id in scope; rethrow them with it attached.
      if (error instanceof EvidenceRequiredError) {
        throw new EvidenceRequiredError(nodeId);
      }
      if (error instanceof EvidenceUnresolvedError) {
        throw new EvidenceUnresolvedError(nodeId, error.evidenceRef);
      }
      if (error instanceof SelfApprovalError) {
        throw new SelfApprovalError(nodeId, error.actor);
      }
      throw error;
    }
    const entry = this.#append({
      kind: "transition",
      nodeId,
      from: outcome.from,
      event,
      to: outcome.to,
      actor,
      ...(evidenceRef !== undefined ? { evidenceRef } : {}),
    });
    this.#nodes.set(nodeId, outcome.snapshot);
    return entry;
  }

  phaseOf(nodeId: string): ContinuumPhase {
    return this.#snapshotOf(nodeId).state;
  }

  snapshotOf(nodeId: string): ContinuumSnapshot {
    const snapshot = this.#snapshotOf(nodeId);
    return { state: snapshot.state, data: { ...snapshot.data } };
  }

  hasNode(nodeId: string): boolean {
    return this.#nodes.has(canonicalId(nodeId));
  }

  nodeIds(): readonly string[] {
    return [...this.#nodes.keys()];
  }

  /** A copy of the append-only record, in order. Mutating it changes nothing. */
  entries(): readonly ContinuumEntry[] {
    return this.#entries.map((entry) => ({ ...entry }));
  }
}

/**
 * Rebuild every node's snapshot by replaying a record from the beginning.
 * Each entry is re-checked against the continuum law (including evidence
 * resolution against the record prefix and the self-approval rule), so a
 * record that could not have been produced by a Continuum throws the same
 * refusal the live transition would have thrown.
 */
export function replayContinuum(
  entries: readonly ContinuumEntry[],
  options: ContinuumOptions = {},
): ReadonlyMap<string, ContinuumSnapshot> {
  if (options.authenticateActor === undefined) {
    throw new ContinuumError(
      "invalid_input",
      "replayContinuum requires options.authenticateActor: without it, actors are fed back from the record itself and replay cannot vouch for self-approval or evidence-separation decisions",
    );
  }
  const continuum = new Continuum(options);
  for (const [index, entry] of entries.entries()) {
    if (entry.seq !== index + 1 || entry.id !== `entry-${entry.seq}`) {
      throw new ContinuumError(
        "invalid_definition",
        `record entry at position ${index + 1} does not replay to itself`,
      );
    }
    if (entry.evidenceRef !== undefined && entry.event !== "LAND") {
      throw new ContinuumError(
        "invalid_definition",
        `record entry at position ${index + 1} does not replay to itself`,
      );
    }
    if (entry.artefactId !== undefined && entry.event !== "RECORD_ARTEFACT") {
      throw new ContinuumError(
        "invalid_definition",
        `record entry at position ${index + 1} does not replay to itself`,
      );
    }
    if (entry.event === "PROPOSE") {
      continuum.addNode(entry.nodeId, entry.actor);
    } else if (entry.event === "RECORD_ARTEFACT") {
      if (entry.artefactId === undefined) {
        throw new ContinuumError("invalid_definition", `artefact entry without an artefact id`);
      }
      continuum.recordArtefact(entry.nodeId, entry.artefactId, entry.actor);
    } else {
      continuum.send(entry.nodeId, entry.event, {
        actor: entry.actor,
        ...(entry.evidenceRef !== undefined ? { evidenceRef: entry.evidenceRef } : {}),
      });
    }
    const replayed = continuum.entries();
    const last = replayed[replayed.length - 1];
    if (
      last === undefined ||
      last.seq !== entry.seq ||
      last.id !== entry.id ||
      last.kind !== entry.kind ||
      last.from !== entry.from ||
      last.to !== entry.to ||
      last.event !== entry.event ||
      last.nodeId !== entry.nodeId ||
      last.actor !== entry.actor ||
      (options.clock !== undefined && last.timestamp !== entry.timestamp) ||
      last.artefactId !== entry.artefactId ||
      last.evidenceRef !== entry.evidenceRef
    ) {
      throw new ContinuumError(
        "invalid_definition",
        `record entry ${entry.seq} does not replay to itself`,
      );
    }
  }
  const result = new Map<string, ContinuumSnapshot>();
  for (const nodeId of continuum.nodeIds()) {
    result.set(nodeId, continuum.snapshotOf(nodeId));
  }
  return result;
}
