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
  // Drop critic evidence entirely: a zeroed entry would keep a stale verdict
  // (e.g. "fail" with 0 iterations) that no judgement produced.
  return {
    ...snapshot,
    critics: undefined,
    errorStreaks: undefined,
  };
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
  return {
    nodeChanges: dedupeWorkflowNodeChanges(nodeChanges),
    snapshot: {
      ...resetAttemptBudgets(resumeRepair.snapshot),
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
 * Holds this session's runs that are still marked in flight. Call only while the
 * session has no live run of its own, such as at app construction.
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
    if (snapshot?.sessionId !== input.sessionId) continue;

    const timestamp = (input.now?.() ?? new Date()).toISOString();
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
    // Append graph records and the event before the paused snapshot: a crash
    // in between leaves the run running/pending, so the next startup re-holds
    // it (repairing any missing records) instead of skipping a paused run
    // with its pause records lost. The snapshot write is the commit point.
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
    const event: WorkflowEvent = {
      kind: snapshot.kind,
      message: failure.message,
      phase: snapshot.currentPhase,
      runId: run.runId,
      timestamp,
      type: "workflow_paused",
    };
    await store.appendEvent(event);
    await store.writeSnapshot(held);
    await input.onWorkflowEvent?.(event);
    heldRunIds.push(run.runId);
  }
  return heldRunIds;
}
