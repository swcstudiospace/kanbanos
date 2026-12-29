/**
 * Failure categories for the continuum package. Messages never echo
 * unvalidated caller values: state/event names are echoed only when they are
 * on the allow-list of the machine that refused them (the same discipline as
 * packages/auth's IllegalTransitionError).
 */
export type ContinuumErrorCode =
  | "illegal_transition"
  | "guard_refused"
  | "evidence_required"
  | "evidence_unresolved"
  | "self_approval"
  | "unknown_node"
  | "duplicate_node"
  | "duplicate_artefact"
  | "invalid_input"
  | "invalid_definition";

export class ContinuumError extends Error {
  readonly code: ContinuumErrorCode;

  constructor(code: ContinuumErrorCode, message: string) {
    super(message);
    this.name = "ContinuumError";
    this.code = code;
  }
}

function echo(value: string, allowList: readonly string[]): string {
  return allowList.includes(value) ? value : "<invalid>";
}

/** A (state, event) pair that the machine's transition table does not list. */
export class IllegalTransitionError extends ContinuumError {
  readonly state: string;
  readonly event: string;

  constructor(state: string, event: string, states: readonly string[], events: readonly string[]) {
    super(
      "illegal_transition",
      `illegal transition: event "${echo(event, events)}" is not allowed in state "${echo(state, states)}"`,
    );
    this.name = "IllegalTransitionError";
    this.state = state;
    this.event = event;
  }
}

/** A listed transition whose guard refused it. The state is unchanged. */
export class GuardRefusedError extends ContinuumError {
  readonly state: string;
  readonly event: string;
  readonly reason: string;

  constructor(
    state: string,
    event: string,
    reason: string,
    states: readonly string[],
    events: readonly string[],
  ) {
    super(
      "guard_refused",
      `transition refused: event "${echo(event, events)}" in state "${echo(state, states)}": ${reason}`,
    );
    this.name = "GuardRefusedError";
    this.state = state;
    this.event = event;
    this.reason = reason;
  }
}

/** LAND was attempted without an evidence reference. */
export class EvidenceRequiredError extends ContinuumError {
  readonly nodeId: string;

  constructor(nodeId: string) {
    super(
      "evidence_required",
      "LAND requires an evidence reference that resolves in the continuum record",
    );
    this.name = "EvidenceRequiredError";
    this.nodeId = nodeId;
  }
}

/** LAND's evidence reference does not resolve in the continuum record. */
export class EvidenceUnresolvedError extends ContinuumError {
  readonly nodeId: string;
  readonly evidenceRef: string;

  constructor(nodeId: string, evidenceRef: string) {
    super(
      "evidence_unresolved",
      "LAND evidence reference does not resolve to an earlier record entry or artefact for this node",
    );
    this.name = "EvidenceUnresolvedError";
    this.nodeId = nodeId;
    this.evidenceRef = evidenceRef;
  }
}

/** GATE_APPROVE / GATE_REJECT attempted by the identity that raised the gate. */
export class SelfApprovalError extends ContinuumError {
  readonly nodeId: string;
  readonly actor: string;

  constructor(nodeId: string, actor: string) {
    super(
      "self_approval",
      "a gate is never self-approved: the approver must differ from the gate requester",
    );
    this.name = "SelfApprovalError";
    this.nodeId = nodeId;
    this.actor = actor;
  }
}
