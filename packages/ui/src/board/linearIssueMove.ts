import {
  pickLinearStateId,
  planLinearColumnMove,
  type BoardColumnId,
  type LinearColumnStateOverrides,
  type KanbanOSTaskLinkedIssue,
  type LinearWorkflowState,
} from "@kanbanos/shared";
import { LINEAR_API_URL } from "./linearIssueSource.js";
import { TrackerNotConfiguredError, type TrackerSourceDeps } from "./trackers.js";
import { logger } from "../logger.js";

export type LinearMoveResult =
  | { readonly status: "moved" }
  /** F-30/F-31: cancellation landed after ≥1 write — some issues moved. */
  | { readonly status: "partial" }
  | { readonly status: "cancelled" }
  | {
      readonly status: "illegal";
      readonly reason:
        | "no-linear-link"
        | "column-not-mappable"
        | "state-conflict"
        | "state-not-available";
    };

const STATE_QUERY = `query IssueWorkflowState($id: String!) {
  issue(id: $id) { id team { states(first: 150) { nodes { id name } } } }
}`;

const UPDATE_MUTATION = `mutation MoveIssue($id: String!, $stateId: String!) {
  issueUpdate(id: $id, input: { stateId: $stateId }) { success }
}`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIssueStates(json: unknown): { id: string; states: LinearWorkflowState[] } | null {
  const payload = isRecord(json) && isRecord(json.data) ? json.data : undefined;
  const issue = payload !== undefined ? payload.issue : undefined;
  if (!isRecord(issue) || typeof issue.id !== "string" || issue.id === "") return null;
  const team = isRecord(issue.team) ? issue.team : undefined;
  const statesNode = team !== undefined && isRecord(team.states) ? team.states : undefined;
  const nodes = statesNode !== undefined && Array.isArray(statesNode.nodes) ? statesNode.nodes : [];
  const states: LinearWorkflowState[] = [];
  for (const node of nodes) {
    if (!isRecord(node) || typeof node.id !== "string" || typeof node.name !== "string") continue;
    states.push({ id: node.id, name: node.name });
  }
  return { id: issue.id, states };
}

export async function moveLinkedLinearIssues(
  params: {
    readonly column: BoardColumnId;
    readonly linkedIssues?: readonly KanbanOSTaskLinkedIssue[];
    readonly columnStateOverrides?: LinearColumnStateOverrides;
    /** Only the TaskWindow path (target displayed, saved in-window) may set this (F-15). */
    readonly allowColumnStateOverrides?: boolean;
    /** F-21: checked before every request and again before every issueUpdate;
     * when true, no further mutation is issued and the move reports cancelled. */
    readonly isCancelled?: () => boolean;
  } & TrackerSourceDeps,
): Promise<LinearMoveResult> {
  const plan = planLinearColumnMove(
    params.column,
    params.linkedIssues,
    params.allowColumnStateOverrides ? params.columnStateOverrides : undefined,
    {
      allowColumnStateOverrides: params.allowColumnStateOverrides ?? false,
    },
  );
  if (params.isCancelled?.()) return { status: "cancelled" };
  if (!plan.ok) return { status: "illegal", reason: plan.reason };
  const token = (await params.getToken())?.trim();
  // Cancellation during token load: zero writes so far, so cancelled (never partial).
  if (params.isCancelled?.()) return { status: "cancelled" };
  if (!token) throw new TrackerNotConfiguredError("linear");
  const fetchImpl = params.fetchImpl ?? fetch;
  const headers = { "Content-Type": "application/json", Authorization: token };
  const targets: { id: string; stateId: string }[] = [];
  for (const ref of plan.issueRefs) {
    if (params.isCancelled?.()) return { status: "cancelled" };
    const response = await fetchImpl(LINEAR_API_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ query: STATE_QUERY, variables: { id: ref } }),
    });
    if (!response.ok) throw new Error(`Linear request failed with status ${response.status}`);
    const parsed = parseIssueStates(await response.json());
    // Cancellation landed during the state query: still zero writes.
    if (params.isCancelled?.()) return { status: "cancelled" };
    if (!parsed) return { status: "illegal", reason: "state-not-available" };
    const stateId = pickLinearStateId(parsed.states, plan.targetState);
    if (!stateId) return { status: "illegal", reason: "state-not-available" };
    targets.push({ id: parsed.id, stateId });
  }
  // F-30/F-31: check before EVERY write (not only an atomic gate) so no
  // further issueUpdate is issued after cancellation. Cancelled before
  // the first write => zero writes; after ≥1 write => "partial" (callers
  // must still refresh/onMoved and surface it, never report cancelled).
  if (params.isCancelled?.()) return { status: "cancelled" };
  let written = 0;
  // F-1: a dispatched issueUpdate whose outcome cannot be confirmed
  // (fetch/network/body-parse error) may already have landed server-side
  // before the error surfaced, so with other targets remaining it counts
  // toward partial (best-effort): callers refresh instead of reporting
  // cancelled/throw and going stale. A lone uncertain target is unknown,
  // not partial (see catch below). Only definitive failures (HTTP error
  // status, success !== true) clear the uncertain count for that target.
  let uncertainWrites = 0;
  for (const target of targets) {
    if (params.isCancelled?.())
      return written === 0 && uncertainWrites === 0
        ? { status: "cancelled" }
        : { status: "partial" };
    uncertainWrites += 1;
    let response: Awaited<ReturnType<typeof fetchImpl>>;
    try {
      response = await fetchImpl(LINEAR_API_URL, {
        method: "POST",
        headers,
        body: JSON.stringify({
          query: UPDATE_MUTATION,
          variables: { id: target.id, stateId: target.stateId },
        }),
      });
    } catch (error) {
      // F-5: a fetch throw cannot distinguish pre-dispatch (nothing landed)
      // from post-dispatch; counting it uncertain misreports a total
      // failure as partial. Only confirmed prior writes make it partial.
      uncertainWrites -= 1;
      if (written > 0) {
        logger.warn("[board] Linear move partially applied before failure", {
          error: String(error),
        });
        return { status: "partial" };
      }
      throw error;
    }
    try {
      if (!response.ok) {
        uncertainWrites -= 1;
        throw new Error(`Linear request failed with status ${response.status}`);
      }
      const json: unknown = await response.json();
      const payload = isRecord(json) && isRecord(json.data) ? json.data : undefined;
      const update = payload !== undefined ? payload.issueUpdate : undefined;
      if (!isRecord(update) || update.success !== true) {
        uncertainWrites -= 1;
        throw new Error("Linear issueUpdate did not succeed");
      }
      written += 1;
      uncertainWrites -= 1;
    } catch (error) {
      // Mid-write failure after ≥1 confirmed write is partial, not a plain
      // failure or cancellation: callers must refresh/surface it instead of
      // going stale. With zero confirmed writes an unconfirmed (uncertain)
      // write is only "partial" when other targets remain unattempted;
      // for a single target it is unknown, not partial — reporting partial
      // would claim "only some moved" and fire onMoved/refresh as landed.
      if (written > 0 || (uncertainWrites > 0 && targets.length > 1)) {
        logger.warn("[board] Linear move partially applied or unconfirmed before failure", {
          error: String(error),
        });
        return { status: "partial" };
      }
      throw error;
    }
    // Re-check immediately after the write lands: if cancelled now and
    // writes remain, report partial instead of issuing another mutation
    // (the loop-head check alone would only catch this one iteration later,
    // and a cancelled-after-final-write correctly stays "moved").
    if (params.isCancelled?.() && written < targets.length) return { status: "partial" };
  }
  return { status: "moved" };
}

export interface LinearMoveFeedback {
  readonly ok: boolean;
  readonly messageId: string;
  /** F-23: intentionally cancelled (zero writes) — must not surface as failure. */
  readonly cancelled?: boolean;
  /** F-30: some writes landed before cancellation — refresh + surface partial. */
  readonly partial?: boolean;
}

export async function attemptLinearColumnMove(params: {
  readonly task: { readonly linkedIssues?: readonly KanbanOSTaskLinkedIssue[] };
  readonly column: BoardColumnId;
  readonly columnStateOverrides?: LinearColumnStateOverrides;
  readonly allowColumnStateOverrides?: boolean;
  readonly isCancelled?: () => boolean;
  readonly getToken: () => Promise<string | null>;
  readonly fetchImpl?: typeof fetch;
}): Promise<LinearMoveFeedback> {
  try {
    const { task, ...rest } = params;
    const result = await moveLinkedLinearIssues({ ...rest, linkedIssues: task.linkedIssues });
    if (result.status === "cancelled")
      return { ok: false, cancelled: true, messageId: "board.move.cancelled" };
    if (result.status === "partial")
      return { ok: false, partial: true, messageId: "board.move.partial" };
    return result.status === "moved"
      ? { ok: true, messageId: "board.move.moved" }
      : { ok: false, messageId: `board.move.illegal.${result.reason}` };
  } catch (error) {
    // F-3: a fetch rejecting after cancellation became true is an intentional
    // cancel (scope switch / external change), not a failure.
    if (params.isCancelled?.())
      return { ok: false, cancelled: true, messageId: "board.move.cancelled" };
    logger.warn("[board] 移动关联 Linear Issue 失败", { error: String(error) });
    return {
      ok: false,
      messageId:
        error instanceof TrackerNotConfiguredError ||
        (error instanceof Error && error.name === "TrackerNotConfiguredError")
          ? "board.move.notConfigured"
          : "board.move.failed",
    };
  }
}
