import { cancelWorkflowSnapshot } from "../lifecycle.js";
import { runFinalCriticLoop } from "./critic-loop.js";
import {
  latestWorkflowActivity,
  workflowFailureFromError,
  workflowRecoveryActions,
} from "./failures.js";
import { formatExpertWorkflowCompletion, formatExpertWorkflowStatus } from "./formatters.js";
import {
  seedGraphFromPhaseArtifact,
  updateNodePromptsFromPhaseArtifact,
} from "./graph-artifacts.js";
import { compactWorkflowPayload, lifecyclePayload } from "./runtime-context.js";
import type { ExpertWorkflowRuntimeContext } from "./runtime-context.js";
import { runPhase } from "./phase-runner.js";
import { buildReport } from "./prompts.js";
import { runScheduledPhase } from "./scheduled-phase.js";
import type { ExpertWorkflowCommandResult, ExpertWorkflowRunOptions } from "./types.js";
import type { ExpertWorkflowRunSnapshot, WorkflowPhaseDefinition } from "@kanbanos/contracts";

export async function continueRun(
  ctx: ExpertWorkflowRuntimeContext,
  initialSnapshot: ExpertWorkflowRunSnapshot,
  options: ExpertWorkflowRunOptions,
): Promise<ExpertWorkflowCommandResult> {
  let snapshot = ctx.updateSnapshot(initialSnapshot, {
    failure: undefined,
    pauseReason: undefined,
    recoveryActions: [],
    startedAt: initialSnapshot.startedAt ?? ctx.timestamp(),
    status: "running",
  });

  try {
    // Persist the entry (resume-repaired / budget-reset) snapshot before
    // dispatch, so the catch below re-reading the store sees it instead of
    // the pre-resume snapshot whose cleared budgets would resurrect.
    await ctx.store.writeSnapshot(snapshot, { signal: options.abortSignal });
    for (const phaseId of ctx.definition.phaseOrder) {
      const phaseDefinition = ctx.getPhaseDefinition(phaseId);
      if (phaseDefinition.behavior === "complete") {
        snapshot = await completeRun(ctx, snapshot, phaseDefinition, options.abortSignal);
        break;
      }

      const phase = snapshot.phases.find((item) => item.phase === phaseDefinition.phase);
      // Persisted pass verdict whose phase/graph completion never landed
      // (crash after the verdict write): mark both completed before skipping,
      // so the finished run does not report the critic phase still pending.
      if (
        phaseDefinition.behavior === "critic" &&
        phase?.status !== "completed" &&
        snapshot.critics?.[phaseDefinition.phase]?.verdict === "pass"
      ) {
        snapshot = ctx.updatePhase(snapshot, phaseDefinition.phase, {
          completedAt: ctx.timestamp(),
          error: undefined,
          status: "completed",
        });
        await ctx.store.writeSnapshot(snapshot, { signal: options.abortSignal });
        await ctx.appendGraphStatus(snapshot, phaseDefinition.phase, "completed", options.abortSignal);
      }
      // A critic phase only counts as done once a passing verdict is on record.
      if (
        (phase?.status === "completed" &&
          (phaseDefinition.behavior !== "critic" ||
            snapshot.critics?.[phaseDefinition.phase]?.verdict === "pass")) ||
        // A persisted pass verdict alone also completes a critic phase whose
        // completed snapshot never landed before a crash.
        (phaseDefinition.behavior === "critic" &&
          snapshot.critics?.[phaseDefinition.phase]?.verdict === "pass")
      ) {
        continue;
      }
      switch (phaseDefinition.behavior) {
        case "scheduled_graph":
          snapshot = await runScheduledPhase(ctx, snapshot, phaseDefinition, options);
          break;
        case "critic":
          snapshot = await runFinalCriticLoop(ctx, snapshot, phaseDefinition, options);
          break;
        case "agent": {
          const phaseRun = await runPhase(ctx, snapshot, phaseDefinition, options);
          snapshot = phaseRun.snapshot;
          snapshot = await seedGraphFromPhaseArtifact(
            ctx,
            snapshot,
            phaseDefinition,
            phaseRun.response,
            options.abortSignal,
          );
          snapshot = await updateNodePromptsFromPhaseArtifact(
            ctx,
            snapshot,
            phaseDefinition,
            phaseRun.response,
            options.abortSignal,
          );
          break;
        }
      }
    }
    return {
      reportPath: snapshot.reportPath,
      response: formatExpertWorkflowCompletion(snapshot),
      runId: snapshot.runId,
      snapshot,
      status: snapshot.status,
      traceId: snapshot.traceId,
    };
  } catch (error) {
    const stored =
      (await ctx.store.readRun(
        snapshot.runId,
        options.abortSignal?.aborted ? undefined : { signal: options.abortSignal },
      )) ?? snapshot;
    // A scheduler pause throws instead of returning its snapshot; carry the
    // streaks it persisted on the error so this write cannot clobber them
    // with the pre-scheduler snapshot's stale/undefined value.
    const schedulerSnapshot = (error as { snapshot?: ExpertWorkflowRunSnapshot } | null)?.snapshot;
    // Merge (not replace) budgets from the persisted snapshot and any
    // scheduler snapshot on the error: a crash between the scheduler's
    // writeSnapshot and this catch is recovered from `stored`. But when the
    // stored snapshot predates the in-memory entry snapshot (the entry
    // write above normally prevents this), the in-memory snapshot's
    // non-budget fields and its reset budgets win — otherwise re-reading
    // the store resurrects the pre-resume graph and cleared budgets.
    const storedIsOlder = stored.updatedAt < snapshot.updatedAt;
    // Preserve absent budgets as absent: merging into `{}` would materialize
    // critics:{}/errorStreaks:{} on every paused snapshot.
    const mergeBudgets = <T,>(
      a?: Record<string, T>,
      b?: Record<string, T>,
      c?: Record<string, T>,
    ): Record<string, T> | undefined => {
      const merged = { ...a, ...b, ...c };
      return Object.keys(merged).length > 0 ? merged : undefined;
    };
    const latest = {
      ...(storedIsOlder ? snapshot : stored),
      // Stored/scheduler entries win for overlapping phases: they are the
      // newest persisted budgets (e.g. a critic-hold verdict), while
      // `snapshot` here is the pre-phase-run snapshot.
      critics: mergeBudgets(
        snapshot.critics,
        storedIsOlder ? undefined : stored.critics,
        schedulerSnapshot?.critics,
      ),
      errorStreaks: mergeBudgets(
        snapshot.errorStreaks,
        storedIsOlder ? undefined : stored.errorStreaks,
        schedulerSnapshot?.errorStreaks,
      ),
    };
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (options.abortSignal?.aborted) {
      if (latest.status === "cancelled") {
        return {
          response: formatExpertWorkflowStatus(latest),
          runId: latest.runId,
          snapshot: latest,
          status: latest.status,
          traceId: latest.traceId,
        };
      }
      const cancelRepair = cancelWorkflowSnapshot(latest, {
        reason: errorMessage,
        timestamp: ctx.timestamp(),
      });
      const cancelled = cancelRepair.snapshot;
      await ctx.store.writeSnapshot(cancelled);
      await ctx.appendLifecycleGraphChanges(cancelled, cancelRepair.nodeChanges);
      await ctx.appendEvent(cancelled.runId, "run_cancelled", {
        message: errorMessage,
        payload: lifecyclePayload(cancelRepair),
      });
      return {
        response: formatExpertWorkflowStatus(cancelled),
        runId: cancelled.runId,
        snapshot: cancelled,
        status: cancelled.status,
        traceId: cancelled.traceId,
      };
    }

    const paused = pauseRunForFailure(ctx, latest, error, errorMessage);
    await ctx.store.writeSnapshot(paused, { signal: options.abortSignal });
    await ctx.appendEvent(paused.runId, "workflow_paused", {
      message: errorMessage,
      payload: compactWorkflowPayload({
        failureKind: paused.failure?.kind,
        retryable: paused.failure?.retryable,
      }),
      phase: paused.currentPhase,
      signal: options.abortSignal,
    });
    return {
      response: `${formatExpertWorkflowStatus(paused)}\n\nPaused: ${errorMessage}`,
      runId: paused.runId,
      snapshot: paused,
      status: paused.status,
      traceId: paused.traceId,
    };
  }
}

async function completeRun(
  ctx: ExpertWorkflowRuntimeContext,
  snapshot: ExpertWorkflowRunSnapshot,
  definition: WorkflowPhaseDefinition,
  signal?: AbortSignal,
): Promise<ExpertWorkflowRunSnapshot> {
  const report = buildReport(snapshot);
  const written = await ctx.store.writeReport(snapshot.runId, report, { signal });
  const completedPhase = ctx.updatePhase(snapshot, definition.phase, {
    artifactPath: written.relativePath,
    completedAt: ctx.timestamp(),
    startedAt: ctx.timestamp(),
    status: "completed",
  });
  const completed = ctx.addArtifact(
    ctx.updateSnapshot(completedPhase, {
      completedAt: ctx.timestamp(),
      reportPath: written.relativePath,
      status: "completed",
    }),
    {
      contentType: "text/markdown",
      createdAt: ctx.timestamp(),
      label: "Report",
      path: written.relativePath,
      phase: definition.phase,
    },
  );
  await ctx.store.writeSnapshot(completed, { signal });
  await ctx.appendGraphStatus(completed, definition.phase, "completed", signal);
  await ctx.appendEvent(completed.runId, "run_completed", {
    message: `${ctx.definition.title} completed.`,
    signal,
  });
  return completed;
}

function pauseRunForFailure(
  ctx: ExpertWorkflowRuntimeContext,
  snapshot: ExpertWorkflowRunSnapshot,
  error: unknown,
  message: string,
): ExpertWorkflowRunSnapshot {
  const activity = latestWorkflowActivity(snapshot);
  const failure = workflowFailureFromError(error, message, activity);
  // Entering a hold preserves attempt budgets; leaving a (non-interrupted)
  // hold via resume/retry grants fresh budgets there. Resetting here would
  // wipe a budget preserved across an interruption that fails again at once.
  return ctx.updateSnapshot(snapshot, {
    failure,
    pauseReason: failure.message,
    recoveryActions: workflowRecoveryActions(failure),
    status: "paused",
  });
}
