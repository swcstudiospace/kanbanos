# Durable run and goal holds

Work that loses its driver is held in persisted state; it is never left looking active.

## Script workflow runs

- Owner: the parent session's script workflow runtime, state in `workflow_run` / `workflow_activity`.
- When the runtime is constructed, this session's `pending`/`running` runs have no driver. Each
  becomes `paused` with failure code `interrupted`; its `queued`/`running` activities become `lost`.
- Status reads wait for this pass. A `paused` run is reported to task tools as `lost`.
- Resume sets the run back to `running`, clears the failure, and reuses completed activities.

## Session goal

- Owner: the session runtime, state in `session_target`.
- A verifier result of "not passed" with no next action cannot drive a continuation. The goal
  becomes `paused` with `pause_reason = verifier_unavailable` and a target-changed event is emitted.
- Resuming the goal (or any other status change) clears the reason.
