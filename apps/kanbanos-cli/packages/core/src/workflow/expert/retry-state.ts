import {
  deriveWorkflowSessionLinks,
  type ExpertWorkflowRunSnapshot,
  type WorkflowEvent,
  type WorkflowFailure,
  type WorkflowStorePort,
} from "@kanbanos/contracts";
import { reconcileWorkflowSnapshotForResume, type WorkflowGraphNodeChange } from "../lifecycle.js";
import { workflowRecoveryActions } from "./failures.js";
import { phaseNodeId } from "./ids.js";
import { dedupeWorkflowNodeChanges, type ExpertWorkflowRuntimeContext } from "./runtime-context.js";
import type { ExpertWorkflowRetryOptions } from "./types.js";

export function resetAttemptBudgets(
  snapshot: ExpertWorkflowRunSnapshot,
): ExpertWorkflowRunSnapshot {
  // Drop fail critic evidence (a zeroed entry would keep a stale verdict no
  // judgement produced), but keep a pass verdict on a completed critic phase:
  // the run-loop skip check requires it, so dropping it would re-judge (and
  // could flip) an already-passed critic phase on a non-interrupted resume.
  const critics = snapshot.critics
    ? Object.fromEntries(
        Object.entries(snapshot.critics).filter(
          ([phase, entry]) =>
            entry.verdict === "pass" &&
            snapshot.phases.some((item) => item.phase === phase && item.status === "completed"),
        ),
      )
    : undefined;
  return {
    ...snapshot,
    critics: critics && Object.keys(critics).length > 0 ? critics : undefined,
    errorStreaks: undefined,
  };
}

/** Budgets survive only an interrupted hold. A legitimately running/pending
 * snapshot resumed or retried in-process is not interrupted, so it gets
 * fresh budgets instead of immediately re-pausing on its first error. */
export function shouldPreserveAttemptBudgets(snapshot: ExpertWorkflowRunSnapshot): boolean {
  return snapshot.failure?.code === "interrupted";
}

function canonicalSnapshotStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalSnapshotStringify).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalSnapshotStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function prepareSnapshotForRetry(
  ctx: ExpertWorkflowRuntimeContext,
  snapshot: ExpertWorkflowRunSnapshot,
  options: Pick<ExpertWorkflowRetryOptions, "activityId" | "nodeId" | "phase">,
): {
  nodeChanges: WorkflowGraphNodeChange[];
  snapshot: ExpertWorkflowRunSnapshot;
} {
  const timestamp = ctx.timestamp();
  const activity = options.activityId
    ? snapshot.activities.find((entry) => entry.activityId === options.activityId)
    : undefined;
  const phase =
    options.phase ?? activity?.phase ?? snapshot.failure?.phase ?? snapshot.currentPhase;
  const nodeId = options.nodeId ?? activity?.nodeId ?? snapshot.failure?.nodeId;
  const nodeScope = nodeId
    ? new Set([nodeId])
    : new Set(
        snapshot.graph.nodes
          .filter((node) => !phase || node.phase === phase || node.id === phaseNodeId(phase))
          .filter((node) => node.status === "failed" || node.status === "active")
          .map((node) => node.id),
      );
  const resumeRepair = reconcileWorkflowSnapshotForResume(snapshot, {
    nodeIds: nodeScope.size > 0 ? nodeScope : undefined,
    timestamp,
  });
  const nodeChanges = [...resumeRepair.nodeChanges];
  const resetNodes = resumeRepair.snapshot.graph.nodes.map((node) => {
    if (!nodeScope.has(node.id) || (node.status !== "failed" && node.status !== "active")) {
      return node;
    }
    nodeChanges.push({
      nodeId: node.id,
      phase: node.phase,
      status: "pending",
    });
    return {
      ...node,
      error: undefined,
      status: "pending" as const,
    };
  });
  const resetPhases = resumeRepair.snapshot.phases.map((entry) => {
    if (
      phase &&
      entry.phase === phase &&
      (entry.status === "failed" || entry.status === "active")
    ) {
      return {
        ...entry,
        completedAt: undefined,
        error: undefined,
        status: "pending" as const,
      };
    }
    return entry;
  });
  // Budgets survive an interrupted hold on retry too (same rule as resume);
  // only leaving a non-interrupted hold grants fresh budgets. Resetting
  // unconditionally here would launder the interruption preservation.
  const budgetBase = shouldPreserveAttemptBudgets(snapshot)
    ? resumeRepair.snapshot
    : resetAttemptBudgets(resumeRepair.snapshot);
  return {
    nodeChanges: dedupeWorkflowNodeChanges(nodeChanges),
    snapshot: {
      ...budgetBase,
      failure: undefined,
      graph: {
        collections: resumeRepair.snapshot.graph.collections,
        edges: resumeRepair.snapshot.graph.edges,
        nodes: resetNodes,
      },
      pauseReason: undefined,
      phases: resetPhases,
      recoveryActions: [],
      sessionLinks: deriveWorkflowSessionLinks({
        activities: resumeRepair.snapshot.activities,
        runId: resumeRepair.snapshot.runId,
      }),
      status: "running",
      updatedAt: timestamp,
    },
  };
}

/**
 * Holds cwd-scoped runs still marked in flight that this session does not own.
 * `sessionId` is the calling process's own session: runs recorded under it may
 * be live in this process and are never held, while runs from any other
 * (previous-process) session were left in flight by a process that exited and
 * are held as interrupted. Call at app construction, before this session
 * starts any run of its own.
 */
export async function holdInterruptedWorkflowRuns(input: {
  cwd: string;
  now?: () => Date;
  onWorkflowEvent?: (event: WorkflowEvent) => void | Promise<void>;
  sessionId: string;
  store: WorkflowStorePort;
}): Promise<string[]> {
  const { store } = input;
  const heldRunIds: string[] = [];
  for (const run of await store.listRuns({ cwd: input.cwd })) {
    if (run.status !== "running" && run.status !== "pending") continue;
    const snapshot = await store.readRun(run.runId);
    if (!snapshot) continue;
    // The index is written after the snapshot, so it can lag a terminal
    // snapshot; never hold a run whose own snapshot already settled.
    if (snapshot.status !== "running" && snapshot.status !== "pending") continue;
    // Skips this session's own (possibly live) runs; holds previous-process
    // runs recorded under any other session id.
    if (snapshot.sessionId === input.sessionId) continue;
    const timestamp = (input.now?.() ?? new Date()).toISOString();
    const holdId = `${run.runId}:${snapshot.updatedAt}`;
    const prior = await store.readEvents(run.runId).catch(() => []);
    const alreadyAudited = prior.some(
      (e) => e.type === "workflow_paused" && (e.payload as { holdId?: string } | undefined)?.holdId === holdId,
    );
    const repair = reconcileWorkflowSnapshotForResume(snapshot, { timestamp });
    const failure: WorkflowFailure = {
      code: "interrupted",
      kind: "unknown",
      message: "Workflow interrupted: the owning process exited before the run settled.",
      phase: snapshot.currentPhase,
      recoverable: true,
      retryable: true,
    };
    const held = {
      ...repair.snapshot,
      failure,
      pauseReason: failure.message,
      recoveryActions: workflowRecoveryActions(failure),
      status: "paused" as const,
      updatedAt: timestamp,
    };
    const event: WorkflowEvent = {
      kind: snapshot.kind,
      message: failure.message,
      payload: { code: "interrupted", holdId },
      phase: snapshot.currentPhase,
      runId: run.runId,
      timestamp,
      type: "workflow_paused",
    };
    // Commit point first: compare-and-swap against the exact snapshot read,
    // so a live peer that updated the run in the meantime wins and is not
    // clobbered to paused. Audit records/events are appended only after a
    // successful commit, so a losing CAS leaves no orphan records for a run
    // that was never held. Stores without CAS fall back to an immediate
    // re-read + canonical full-value comparison just before the write.
    let committed: boolean;
    if (store.writeSnapshotIfUnchanged) {
      committed = await store.writeSnapshotIfUnchanged(snapshot, held);
    } else {
      const fresh = await store.readRun(run.runId);
      committed = Boolean(
        fresh &&
        canonicalSnapshotStringify(fresh) === canonicalSnapshotStringify(snapshot) &&
        (fresh.status === "running" || fresh.status === "pending"),
      );
      if (committed) await store.writeSnapshot(held);
    }
    if (!committed) continue;
    if (!alreadyAudited) {
      for (const change of repair.nodeChanges) {
        await store.appendGraphRecord(run.runId, {
          nodeId: change.nodeId,
          phase: change.phase,
          recordType: "op",
          runId: run.runId,
          status: change.status,
          timestamp,
          type: "update_status",
        });
      }
      await store.appendEvent(event);
    }
    // Notification is best-effort: a throwing app handler must not poison
    // the caller (e.g. a facade caching this promise) nor skip later runs.
    try {
      await input.onWorkflowEvent?.(event);
    } catch {
      // The hold already committed; swallow listener errors.
    }
    heldRunIds.push(run.runId);
  }
  return heldRunIds;
}
