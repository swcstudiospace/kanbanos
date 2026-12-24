import type {
  ExpertWorkflowRunSnapshot,
  WorkflowCriticReopenProposal,
  WorkflowPhaseDefinition,
} from "@kanbanos/contracts";
import { reopenWorkflowGraphNode } from "../lifecycle.js";
import { phaseNodeId } from "./ids.js";
import { dedupeReopenProposals, parseCriticResult } from "./parsers/critic.js";
import type { ExpertWorkflowRuntimeContext } from "./runtime-context.js";
import type { ExpertWorkflowRunOptions } from "./types.js";
import { runPhase } from "./phase-runner.js";
import { runScheduledPhase } from "./scheduled-phase.js";

export async function runFinalCriticLoop(
  ctx: ExpertWorkflowRuntimeContext,
  snapshot: ExpertWorkflowRunSnapshot,
  definition: WorkflowPhaseDefinition,
  options: ExpertWorkflowRunOptions,
): Promise<ExpertWorkflowRunSnapshot> {
  let current = snapshot;
  const execDefinition = ctx.definition.phases.find(
    (phaseDefinition) => phaseDefinition.behavior === "scheduled_graph",
  );
  if (!execDefinition) {
    throw new Error(`${ctx.definition.title} definition is missing a scheduled graph phase`);
  }

  // A pass persisted at the iteration limit before its phase-completed
  // snapshot landed must short-circuit here, not fall through to the limit
  // hold below (judged+1 > maxIterations).
  if (current.critics?.[definition.phase]?.verdict === "pass") {
    if (current.phases.find((p) => p.phase === definition.phase)?.status !== "completed") {
      current = ctx.updatePhase(current, definition.phase, {
        completedAt: ctx.timestamp(),
        error: undefined,
        status: "completed",
      });
      await ctx.store.writeSnapshot(current, { signal: options.abortSignal });
      await ctx.appendGraphStatus(current, definition.phase, "completed", options.abortSignal);
    }
    return current;
  }
  // Replay fail proposals persisted with the verdict whose reopens never
  // landed (crash between the verdict write and the reopen writes).
  current = await replayPendingReopens(ctx, current, definition, execDefinition, options);
  const judged = current.critics?.[definition.phase]?.iterations ?? 0;
  for (
    let iteration = judged + 1;
    iteration <= current.strategy.finalCritic.maxIterations;
    iteration++
  ) {
    await ctx.appendEvent(current.runId, "critic_started", {
      message: `Final critic iteration ${iteration} started.`,
      payload: { iteration },
      phase: definition.phase,
      signal: options.abortSignal,
    });

    const phaseRun = await runPhase(ctx, current, definition, options);
    current = phaseRun.snapshot;
    const critic = parseCriticResult(phaseRun.response);

    if (critic.verdict === "pass") {
      current = recordCriticVerdict(current, definition.phase, iteration, "pass");
      await ctx.store.writeSnapshot(current, { signal: options.abortSignal });
      await ctx.appendEvent(current.runId, "critic_passed", {
        message: critic.reasoning || `Final critic iteration ${iteration} passed.`,
        payload: {
          acceptanceGaps: critic.acceptanceGaps,
          iteration,
        },
        phase: definition.phase,
        signal: options.abortSignal,
      });
      return current;
    }

    const reopenProposals = dedupeReopenProposals(critic.reopenProposals);
    await ctx.appendEvent(current.runId, "critic_failed", {
      message: critic.reasoning || `Final critic iteration ${iteration} failed.`,
      payload: {
        acceptanceGaps: critic.acceptanceGaps,
        iteration,
        reopenProposals,
      },
      phase: definition.phase,
      signal: options.abortSignal,
    });

    // Persist the fail verdict before reopening, WITH its proposals, and
    // each reopen increment as it lands, so a crash mid-loop cannot restart
    // the critic/reopen budgets and never loses the proposed rework.
    current = recordCriticVerdict(current, definition.phase, iteration, "fail", reopenProposals);
    await ctx.store.writeSnapshot(current, { signal: options.abortSignal });
    if (reopenProposals.length === 0) {
      current = withPendingReopens(current, definition.phase, undefined);
      return await holdCriticPhase(
        ctx,
        current,
        definition.phase,
        "Final critic failed without proposing any node to reopen.",
        options.abortSignal,
        { acceptanceGaps: critic.acceptanceGaps, reasoning: critic.reasoning, verdict: critic.verdict },
      );
    }

    const reopened: Array<{ proposal: WorkflowCriticReopenProposal; reopenAttempts: number }> = [];
    for (const proposal of reopenProposals) {
      const reopen = await tryReopenCriticNode(
        ctx,
        current,
        proposal,
        iteration,
        definition.phase,
        options.abortSignal,
      );
      if (!reopen) continue;
      current = reopen.snapshot;
      // Audit before the snapshot commit: a crash after these appends but
      // before writeSnapshot leaves the reopen unpersisted (retryable),
      // never persisted-but-untraced.
      await appendGraphReopen(ctx, current, proposal, iteration, reopen.reopenAttempts, definition.phase, options.abortSignal);
      await ctx.appendEvent(current.runId, "node_reopened", {
        message: `Node reopened by final critic: ${proposal.nodeId}`,
        nodeId: proposal.nodeId,
        payload: { iteration, reason: proposal.reason, reopenAttempts: reopen.reopenAttempts, severity: proposal.severity },
        phase: definition.phase,
        signal: options.abortSignal,
      });
      current = removePendingReopen(current, definition.phase, proposal);
      await ctx.store.writeSnapshot(current, { signal: options.abortSignal });
      reopened.push({ proposal, reopenAttempts: reopen.reopenAttempts });
    }

    if (reopened.length === 0) {
      current = withPendingReopens(current, definition.phase, undefined);
      return await holdCriticPhase(
        ctx,
        current,
        definition.phase,
        "Final critic failed and none of its proposed nodes can be reopened.",
        options.abortSignal,
        { acceptanceGaps: critic.acceptanceGaps, reasoning: critic.reasoning, verdict: critic.verdict },
      );
    }

    const retryReason = `Final critic reopened node(s): ${reopened.map((entry) => entry.proposal.nodeId).join(", ")}`;
    current = withPendingReopens(current, definition.phase, undefined);
    current = resetPhaseForRetry(ctx, current, execDefinition.phase, retryReason);
    current = resetPhaseForRetry(ctx, current, definition.phase, retryReason);
    // Persist the reset before the graph appends: a crash in between must
    // leave the snapshot (source of truth on resume) already pending.
    await ctx.store.writeSnapshot(current, { signal: options.abortSignal });
    await ctx.appendGraphStatus(current, execDefinition.phase, "pending", options.abortSignal);
    await ctx.appendGraphStatus(current, definition.phase, "pending", options.abortSignal);
    current = await runScheduledPhase(ctx, current, execDefinition, options);
  }

  await ctx.appendEvent(current.runId, "critic_iteration_limit_reached", {
    message: "Final critic iteration limit reached.",
    payload: { maxIterations: current.strategy.finalCritic.maxIterations },
    phase: definition.phase,
    signal: options.abortSignal,
  });
  return await holdCriticPhase(
    ctx,
    current,
    definition.phase,
    "Final critic iteration limit reached.",
    options.abortSignal,
  );
}

function recordCriticVerdict(
  snapshot: ExpertWorkflowRunSnapshot,
  phase: string,
  iterations: number,
  verdict: "pass" | "fail",
  pendingReopens?: WorkflowCriticReopenProposal[],
): ExpertWorkflowRunSnapshot {
  return {
    ...snapshot,
    critics: {
      ...snapshot.critics,
      [phase]: {
        iterations,
        verdict,
        ...(pendingReopens?.length ? { pendingReopens } : {}),
      },
    },
  };
}

function withPendingReopens(
  snapshot: ExpertWorkflowRunSnapshot,
  phase: string,
  pending: WorkflowCriticReopenProposal[] | undefined,
): ExpertWorkflowRunSnapshot {
  const entry = snapshot.critics?.[phase];
  if (!entry) return snapshot;
  return {
    ...snapshot,
    critics: {
      ...snapshot.critics,
      [phase]: {
        iterations: entry.iterations,
        verdict: entry.verdict,
        ...(pending?.length ? { pendingReopens: pending } : {}),
      },
    },
  };
}

function removePendingReopen(
  snapshot: ExpertWorkflowRunSnapshot,
  phase: string,
  applied: WorkflowCriticReopenProposal,
): ExpertWorkflowRunSnapshot {
  // Remove only the first matching proposal: the same node+reason may be
  // proposed twice with different severity, and applying one must not
  // strip the second intended reopen.
  const pending = [...(snapshot.critics?.[phase]?.pendingReopens ?? [])];
  let index = pending.findIndex(
    (p) => p.nodeId === applied.nodeId && p.reason === applied.reason && p.severity === applied.severity,
  );
  if (index < 0) index = pending.findIndex((p) => p.nodeId === applied.nodeId && p.reason === applied.reason);
  if (index >= 0) pending.splice(index, 1);
  return withPendingReopens(snapshot, phase, pending.length ? pending : undefined);
}

/** Replays proposals persisted with a fail verdict whose reopens never landed
 * (crash between the verdict write and the reopen writes): re-applies each
 * still-terminal node's reopen, reruns the exec phase, and only then lets
 * the loop judge the changed graph at the next iteration. */
async function replayPendingReopens(
  ctx: ExpertWorkflowRuntimeContext,
  snapshot: ExpertWorkflowRunSnapshot,
  definition: WorkflowPhaseDefinition,
  execDefinition: WorkflowPhaseDefinition,
  options: ExpertWorkflowRunOptions,
): Promise<ExpertWorkflowRunSnapshot> {
  const entry = snapshot.critics?.[definition.phase];
  const pending = entry?.verdict === "fail" ? (entry.pendingReopens ?? []) : [];
  if (pending.length === 0) return snapshot;
  const iteration = entry.iterations;
  let current = snapshot;
  const reopened: WorkflowCriticReopenProposal[] = [];
  const countedNodeIds = new Set<string>();
  for (const proposal of pending) {
    const node = current.graph.nodes.find((n) => n.id === proposal.nodeId);
    if (!node) continue;
    if (node.status === "pending" || node.status === "active") {
      // Only a persisted reopen counts: reopenWorkflowGraphNode stamps
      // error=reason and increments reopenAttempts when it applies, so a
      // pending node without that stamp is pending for unrelated reasons
      // and must not bypass the cap or be cleared as applied work. Each
      // node counts at most once however many proposals target it.
      const persistedReopen =
        (node.reopenAttempts ?? 0) > 0 && node.error === proposal.reason;
      if (persistedReopen && !countedNodeIds.has(node.id)) {
        countedNodeIds.add(node.id);
        reopened.push(proposal);
      }
      continue;
    }
    const reopen = await tryReopenCriticNode(ctx, current, proposal, iteration, definition.phase, options.abortSignal);
    if (!reopen) continue;
    current = reopen.snapshot;
    await appendGraphReopen(ctx, current, proposal, iteration, reopen.reopenAttempts, definition.phase, options.abortSignal);
    await ctx.appendEvent(current.runId, "node_reopened", {
      message: `Node reopened by final critic: ${proposal.nodeId}`,
      nodeId: proposal.nodeId,
      payload: { iteration, reason: proposal.reason, reopenAttempts: reopen.reopenAttempts, severity: proposal.severity },
      phase: definition.phase,
      signal: options.abortSignal,
    });
    current = removePendingReopen(current, definition.phase, proposal);
    await ctx.store.writeSnapshot(current, { signal: options.abortSignal });
    if (!countedNodeIds.has(proposal.nodeId)) {
      countedNodeIds.add(proposal.nodeId);
      reopened.push(proposal);
    }
  }
  current = withPendingReopens(current, definition.phase, undefined);
  if (reopened.length === 0) {
    return await holdCriticPhase(
      ctx,
      current,
      definition.phase,
      "Final critic failed and none of its proposed nodes can be reopened.",
      options.abortSignal,
      {},
    );
  }
  const retryReason = `Final critic reopened node(s): ${reopened.map((p) => p.nodeId).join(", ")}`;
  current = resetPhaseForRetry(ctx, current, execDefinition.phase, retryReason);
  current = resetPhaseForRetry(ctx, current, definition.phase, retryReason);
  await ctx.store.writeSnapshot(current, { signal: options.abortSignal });
  await ctx.appendGraphStatus(current, execDefinition.phase, "pending", options.abortSignal);
  await ctx.appendGraphStatus(current, definition.phase, "pending", options.abortSignal);
  return await runScheduledPhase(ctx, current, execDefinition, options);
}

/** Marks the critic phase failed and throws, so the run loop holds the run as paused. */
async function holdCriticPhase(
  ctx: ExpertWorkflowRuntimeContext,
  snapshot: ExpertWorkflowRunSnapshot,
  phase: string,
  reason: string,
  signal?: AbortSignal,
  detail?: { acceptanceGaps?: string[]; reasoning?: string; verdict?: string },
): Promise<never> {
  const gaps = detail?.acceptanceGaps?.length ? ` Acceptance gaps: ${detail.acceptanceGaps.join("; ")}` : "";
  const reasoning = detail?.reasoning ? ` Reasoning: ${detail.reasoning}` : "";
  const message = `${reason}${reasoning}${gaps}`;
  const held = ctx.updatePhase(snapshot, phase, {
    completedAt: ctx.timestamp(),
    error: message,
    status: "failed",
  });
  await ctx.store.writeSnapshot(held, { signal });
  await ctx.appendGraphStatus(held, phase, "failed", signal);
  throw Object.assign(new Error(message), {
    acceptanceGaps: detail?.acceptanceGaps,
    code: "final_critic_not_passed",
    phase,
    reasoning: detail?.reasoning,
    verdict: detail?.verdict,
  });
}

async function tryReopenCriticNode(
  ctx: ExpertWorkflowRuntimeContext,
  snapshot: ExpertWorkflowRunSnapshot,
  proposal: WorkflowCriticReopenProposal,
  iteration: number,
  phase: string,
  signal?: AbortSignal,
): Promise<{ reopenAttempts: number; snapshot: ExpertWorkflowRunSnapshot } | null> {
  try {
    const result = reopenWorkflowGraphNode(snapshot, {
      maxReopens: 2,
      nodeId: proposal.nodeId,
      reason: proposal.reason,
      timestamp: ctx.timestamp(),
    });
    return {
      reopenAttempts: result.reopenAttempts,
      snapshot: result.snapshot,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.appendEvent(snapshot.runId, "critic_failed", {
      message: `Critic reopen rejected for ${proposal.nodeId}: ${message}`,
      payload: {
        iteration,
        nodeId: proposal.nodeId,
        reason: proposal.reason,
        rejected: true,
      },
      phase,
      signal,
    });
    return null;
  }
}

function resetPhaseForRetry(
  ctx: ExpertWorkflowRuntimeContext,
  snapshot: ExpertWorkflowRunSnapshot,
  phase: string,
  reason: string,
): ExpertWorkflowRunSnapshot {
  return {
    ...snapshot,
    currentPhase: phase,
    graph: {
      collections: snapshot.graph.collections,
      edges: snapshot.graph.edges,
      nodes: snapshot.graph.nodes.map((node) =>
        node.id === phaseNodeId(phase) && node.kind === "phase"
          ? {
              ...node,
              error: reason,
              status: "pending" as const,
            }
          : node,
      ),
    },
    phases: snapshot.phases.map((item) =>
      item.phase === phase
        ? {
            error: reason,
            phase,
            status: "pending" as const,
          }
        : item,
    ),
    updatedAt: ctx.timestamp(),
  };
}

async function appendGraphReopen(
  ctx: ExpertWorkflowRuntimeContext,
  snapshot: ExpertWorkflowRunSnapshot,
  proposal: WorkflowCriticReopenProposal,
  iteration: number,
  reopenAttempts: number,
  phase: string,
  signal?: AbortSignal,
): Promise<void> {
  await ctx.store.appendGraphRecord(
    snapshot.runId,
    {
      nodeId: proposal.nodeId,
      payload: {
        iteration,
        reason: proposal.reason,
        reopenAttempts,
        severity: proposal.severity,
      },
      phase,
      recordType: "op",
      runId: snapshot.runId,
      status: "pending",
      timestamp: ctx.timestamp(),
      type: "reopen_node",
    },
    { signal },
  );
}
