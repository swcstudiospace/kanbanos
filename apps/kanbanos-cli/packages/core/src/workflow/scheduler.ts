import { reconcileWorkflowSnapshotForResume } from "./lifecycle.js";
import { checkCollectionPlanners } from "./scheduler/collection-planner.js";
import type { WorkflowCollectionPlannerRuntime } from "./scheduler/collection-runtime.js";
import { WorkflowSchedulerEventLog } from "./scheduler/events.js";
import {
  areExecutableNodesComplete,
  blockedExecutableNodes,
  orderedReadyExecutableNodes,
  readyExecutableNodes,
} from "./scheduler/graph.js";
import { runWorkflowNode, type WorkflowNodeRunnerRuntime } from "./scheduler/node-runner.js";
import type {
  WorkflowGraphSchedulerDeps,
  WorkflowGraphSchedulerRunOptions,
  WorkflowGraphSchedulerRunResult,
  WorkflowSchedulerNodePromise,
} from "./scheduler/types.js";

export { deriveWorkflowRunSchedulerState, deriveWorkflowSchedulerState } from "@kanbanos/contracts";
export type { WorkflowSchedulerDerivedNode, WorkflowSchedulerState } from "@kanbanos/contracts";
export type {
  WorkflowGraphSchedulerActivityInput,
  WorkflowGraphSchedulerActivityResult,
  WorkflowGraphSchedulerChildSessionStartedEvent,
  WorkflowGraphSchedulerDeps,
  WorkflowGraphSchedulerPlannerInput,
  WorkflowGraphSchedulerPlannerRunner,
  WorkflowGraphSchedulerPlannerRunResult,
  WorkflowGraphSchedulerRunOptions,
  WorkflowGraphSchedulerRunResult,
  WorkflowGraphSchedulerRunner,
} from "./scheduler/types.js";

export class WorkflowGraphScheduler {
  private readonly createActivityId: () => string;
  private readonly eventLog: WorkflowSchedulerEventLog;
  private readonly plannerRunner?: WorkflowGraphSchedulerDeps["plannerRunner"];
  private readonly runner: WorkflowGraphSchedulerDeps["runner"];
  private readonly writeArtifact: WorkflowGraphSchedulerDeps["writeArtifact"];
  private readonly writeSnapshot: WorkflowGraphSchedulerDeps["writeSnapshot"];

  constructor(deps: WorkflowGraphSchedulerDeps) {
    this.createActivityId = deps.createActivityId;
    this.eventLog = new WorkflowSchedulerEventLog(deps);
    this.plannerRunner = deps.plannerRunner;
    this.runner = deps.runner;
    this.writeArtifact = deps.writeArtifact;
    this.writeSnapshot = deps.writeSnapshot;
  }

  async run(options: WorkflowGraphSchedulerRunOptions): Promise<WorkflowGraphSchedulerRunResult> {
    const executableNodeIds = new Set(
      options.executableNodeIds ?? options.snapshot.graph.nodes.map((node) => node.id),
    );
    const resumeRepair = reconcileWorkflowSnapshotForResume(options.snapshot, {
      nodeIds: executableNodeIds,
      resetPhases: false,
      timestamp: this.eventLog.timestamp(),
    });
    let snapshot = resumeRepair.snapshot;
    if (resumeRepair.changed) {
      await this.writeSnapshot(snapshot, { signal: options.abortSignal });
    }

    const maxConcurrent = Math.max(1, snapshot.strategy.executor.maxConcurrentLoops);
    const maxConsecutiveErrors = Math.max(1, snapshot.strategy.executor.maxConsecutiveErrors);
    const active = new Map<string, WorkflowSchedulerNodePromise>();
    // Persisted so an interrupted run resumes with the same error budget.
    let consecutiveErrors = snapshot.errorStreaks?.[options.phase] ?? 0;
    let frontierKey = "";

    while (true) {
      throwIfAborted(options.abortSignal);
      const plannerResult = await checkCollectionPlanners(
        snapshot,
        executableNodeIds,
        options,
        this.collectionPlannerRuntime(),
      );
      snapshot = plannerResult.snapshot;
      for (const nodeId of plannerResult.addedNodeIds) {
        executableNodeIds.add(nodeId);
      }
      if (plannerResult.plannersRan > 0) {
        frontierKey = "";
      }

      frontierKey = await this.emitFrontierChangedIfNeeded(
        snapshot,
        executableNodeIds,
        frontierKey,
        options.abortSignal,
      );

      if (
        areExecutableNodesComplete(
          snapshot.graph,
          executableNodeIds,
          Boolean(this.plannerRunner),
        ) &&
        active.size === 0
      ) {
        await this.eventLog.emitEvent(snapshot, "executor_completed", {
          message: `${options.phase} scheduler completed.`,
          phase: options.phase,
          signal: options.abortSignal,
        });
        return { reason: "completed", snapshot, status: "completed" };
      }

      if (consecutiveErrors >= maxConsecutiveErrors) {
        if (active.size > 0) {
          // Drain in completion (settlement) order, not start order: the
          // consecutive-error streak depends on that order. Promise.all
          // discards it.
          const pending = new Map(active);
          const settled: Array<(typeof pending extends Map<string, infer V> ? V : never) extends Promise<infer T> ? T : never> = [];
          settled.push(...(await Promise.all(pending.values())));
          // Promise.race/all yield start order for already-settled nodes;
          // order by each node's recorded completion time instead.
          const completedAtOf = (outcome: (typeof settled)[number]) => {
            let latest = "";
            for (const a of outcome.snapshot.activities) {
              if (a.nodeId !== outcome.nodeId) continue;
              const t = a.completedAt ?? "";
              if (t > latest) latest = t;
            }
            return latest || outcome.snapshot.updatedAt || "";
          };
          settled.sort((a, b) => completedAtOf(a).localeCompare(completedAtOf(b)));
          snapshot = mergeSettledOutcomes(snapshot, settled, options.phase, consecutiveErrors);
          consecutiveErrors = snapshot.errorStreaks?.[options.phase] ?? consecutiveErrors;
          await this.writeSnapshot(snapshot, { signal: options.abortSignal });
          active.clear();
        }
        await this.eventLog.emitEvent(snapshot, "executor_paused", {
          message: `${options.phase} scheduler paused after ${consecutiveErrors} consecutive node error(s).`,
          payload: { consecutiveErrors },
          phase: options.phase,
          signal: options.abortSignal,
        });
        return { reason: "error_threshold", snapshot, status: "paused" };
      }

      const readyNodes = orderedReadyExecutableNodes(snapshot.graph, executableNodeIds).filter(
        (node) => !active.has(node.id),
      );
      let dispatched = 0;
      for (const node of readyNodes) {
        if (active.size >= maxConcurrent) break;
        const promise = runWorkflowNode(
          {
            getSnapshot: () => snapshot,
            setSnapshot: (nextSnapshot) => {
              snapshot = nextSnapshot;
              return nextSnapshot;
            },
          },
          node,
          options,
          maxConsecutiveErrors,
          this.nodeRunnerRuntime(),
        );
        active.set(node.id, promise);
        snapshot = (await promise.started).snapshot;
        dispatched++;
      }

      if (dispatched > 0) continue;

      if (active.size > 0) {
        const outcome = await Promise.race(active.values());
        active.delete(outcome.nodeId);
        // Fold through the drain merge instead of replacing the snapshot:
        // this outcome branched before earlier settlements were merged, so
        // assigning it wholesale would lose their node/activity updates.
        snapshot = mergeSettledOutcomes(snapshot, [outcome], options.phase, consecutiveErrors);
        consecutiveErrors =
          snapshot.errorStreaks?.[options.phase] ?? (outcome.ok ? 0 : consecutiveErrors + 1);
        await this.writeSnapshot(snapshot, { signal: options.abortSignal });
        continue;
      }

      await this.eventLog.emitEvent(snapshot, "executor_paused", {
        message: `${options.phase} scheduler paused because pending nodes are blocked.`,
        payload: {
          blockedNodes: blockedExecutableNodes(snapshot.graph, executableNodeIds),
        },
        phase: options.phase,
        signal: options.abortSignal,
      });
      return { reason: "deadlock", snapshot, status: "paused" };
    }
  }

  private collectionPlannerRuntime(): WorkflowCollectionPlannerRuntime {
    return {
      createActivityId: this.createActivityId,
      eventLog: this.eventLog,
      plannerRunner: this.plannerRunner,
      writeArtifact: this.writeArtifact,
      writeSnapshot: this.writeSnapshot,
    };
  }

  private nodeRunnerRuntime(): WorkflowNodeRunnerRuntime {
    return {
      createActivityId: this.createActivityId,
      eventLog: this.eventLog,
      runner: this.runner,
      writeArtifact: this.writeArtifact,
      writeSnapshot: this.writeSnapshot,
    };
  }

  private async emitFrontierChangedIfNeeded(
    snapshot: WorkflowGraphSchedulerRunResult["snapshot"],
    executableNodeIds: Set<string>,
    previousKey: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const readyNodeIds = readyExecutableNodes(snapshot.graph, executableNodeIds).map(
      (node) => node.id,
    );
    const activeNodeIds = snapshot.graph.nodes
      .filter((node) => executableNodeIds.has(node.id) && node.status === "active")
      .map((node) => node.id);
    const blockedNodes = blockedExecutableNodes(snapshot.graph, executableNodeIds);
    const nextKey = JSON.stringify({ activeNodeIds, blockedNodes, readyNodeIds });
    if (nextKey === previousKey) return previousKey;
    await this.eventLog.emitEvent(snapshot, "frontier_changed", {
      message: "Workflow scheduler frontier changed.",
      payload: { activeNodeIds, blockedNodes, readyNodeIds },
      signal,
    });
    return nextKey;
  }
}

/** Fold concurrently-settled outcomes (in completion order) into one snapshot.
 * Each outcome is branched from a pre-drain snapshot, so only its own node's
 * state may be taken from it: its node, its activities (matched by nodeId),
 * and artifacts referenced by those activities. Everything else — other
 * nodes, collections, edges, critics, phases, session links — stays with the
 * merged snapshot, so a stale outcome cannot clobber a concurrent update. */
function mergeSettledOutcomes(
  base: WorkflowGraphSchedulerRunResult["snapshot"],
  settled: Array<{ nodeId: string; ok: boolean; snapshot: WorkflowGraphSchedulerRunResult["snapshot"] }>,
  phase: string,
  streak: number,
): WorkflowGraphSchedulerRunResult["snapshot"] {
  let merged = base;
  for (const outcome of settled) {
    const s = outcome.snapshot;
    const nodeById = new Map(merged.graph.nodes.map((n) => [n.id, n]));
    const baseNodeIds = new Set(base.graph.nodes.map((n) => n.id));
    for (const n of s.graph.nodes) {
      // Own node, plus nodes added concurrently that base never had — but
      // never overwrite a node an earlier outcome already folded in.
      if (n.id === outcome.nodeId) nodeById.set(n.id, n);
      else if (!baseNodeIds.has(n.id) && !nodeById.has(n.id)) nodeById.set(n.id, n);
    }
    const actById = new Map(merged.activities.map((a) => [a.activityId, a]));
    const ownArtifactPaths = new Set<string>();
    for (const a of s.activities) {
      if (a.nodeId !== outcome.nodeId) continue;
      actById.set(a.activityId, a);
      if (a.artifactPath) ownArtifactPaths.add(a.artifactPath);
      for (const p of a.outputArtifactPaths) ownArtifactPaths.add(p);
    }
    const artByPath = new Map(merged.artifacts.map((a) => [a.path, a]));
    for (const a of s.artifacts) {
      // Only artifacts this node produced, and never overwrite a folded one.
      if (ownArtifactPaths.has(a.path) && !artByPath.has(a.path)) artByPath.set(a.path, a);
    }
    // Collections/edges: union-only. Take collections/edges this outcome
    // added over base; never replace merged ones with its stale copies.
    const edgeKey = (e: Record<string, unknown>) =>
      Object.entries(e)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${k}:${JSON.stringify(v)}`)
        .join("|");
    const edges = [...merged.graph.edges];
    const seenEdges = new Set(edges.map(edgeKey));
    for (const e of s.graph.edges) {
      if (!seenEdges.has(edgeKey(e))) { seenEdges.add(edgeKey(e)); edges.push(e); }
    }
    const collections = [...(merged.graph.collections ?? [])];
    const collById = new Map(collections.map((c) => [c.collectionId, c]));
    const baseCollById = new Map((base.graph.collections ?? []).map((c) => [c.collectionId, c]));
    for (const c of s.graph.collections ?? []) {
      const existing = collById.get(c.collectionId);
      if (!existing) { collById.set(c.collectionId, c); collections.push(c); continue; }
      // Shared collection mutated concurrently: merge this outcome's delta
      // over base into merged instead of discarding it. Arrays union,
      // counters add their delta over base, scalars take the later
      // outcome's value when it changed the field vs base.
      const baseColl = baseCollById.get(c.collectionId);
      const mergedColl: typeof existing = { ...existing };
      for (const key of ["nodeIds", "analyzedNodeIds"] as const) {
        const union = [...(existing[key] ?? [])];
        for (const id of c[key] ?? []) if (!union.includes(id)) union.push(id);
        if (union.length || c[key] !== undefined || existing[key] !== undefined) mergedColl[key] = union;
      }
      for (const key of ["errorCount", "plannerRuns"] as const) {
        if (c[key] === undefined && existing[key] === undefined) continue;
        mergedColl[key] = baseColl
          ? Math.max(0, (existing[key] ?? 0) + ((c[key] ?? 0) - (baseColl[key] ?? 0)))
          : Math.max(existing[key] ?? 0, c[key] ?? 0);
      }
      for (const [key, value] of Object.entries(c)) {
        if (key === "nodeIds" || key === "analyzedNodeIds" || key === "errorCount" || key === "plannerRuns") continue;
        const baseValue = baseColl ? (baseColl as Record<string, unknown>)[key] : undefined;
        if (value !== undefined && value !== baseValue) (mergedColl as Record<string, unknown>)[key] = value;
      }
      collById.set(c.collectionId, mergedColl);
      collections[collections.indexOf(existing)] = mergedColl;
    }
    merged = {
      ...merged,
      activities: [...actById.values()],
      artifacts: [...artByPath.values()],
      graph: {
        ...merged.graph,
        collections: merged.graph.collections === undefined && collections.length === 0 ? undefined : collections,
        edges,
        nodes: [...nodeById.values()],
      },
      updatedAt: s.updatedAt,
    };
    streak = outcome.ok ? 0 : streak + 1;
  }
  return { ...merged, errorStreaks: { ...merged.errorStreaks, [phase]: streak }, updatedAt: merged.updatedAt };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new Error("Workflow scheduler aborted");
}
