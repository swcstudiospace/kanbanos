/**
 * Re-probe cadence for the connector boot supervisor (specs/five-tools-boot-runtime.md, U1a).
 *
 * A healthy toolkit is re-checked at the steady cadence. While any tool is in a retryable `failed` state
 * (probe threw or timed out — typically a daemon that is still starting), the next round comes sooner and backs
 * off exponentially until it reaches the steady cadence, so a transient boot-time failure recovers in seconds
 * instead of waiting a full steady interval. Tools that retrying cannot fix (not bundled, missing prerequisite,
 * disabled) never shorten the cadence.
 */
import { CONNECTOR_IDS, type ConnectorSnapshot } from "./contract.js";
import { toolkitStateFromConnectorStatus } from "./toolkit-state.js";

export interface ProbeSchedulePolicy {
  /** Cadence while nothing is retryably failing. Also the cap of the backoff. */
  readonly steadyMs: number;
  /** Delay before the first retry after a failing round; doubles on each further failing round. */
  readonly retryInitialMs: number;
}

export const DEFAULT_PROBE_RETRY_INITIAL_MS = 2_000;

export function hasRetryableFailure(snapshot: ConnectorSnapshot): boolean {
  return CONNECTOR_IDS.some((id) => {
    const state = toolkitStateFromConnectorStatus(snapshot[id].status);
    return state.state === "failed" && state.retryable;
  });
}

/**
 * @param failureStreak consecutive rounds, including the one that produced `snapshot`, that contained a
 *   retryable failure. Ignored (and the streak should reset) when the snapshot has none.
 */
export function nextProbeDelayMs(
  snapshot: ConnectorSnapshot,
  failureStreak: number,
  policy: ProbeSchedulePolicy,
): number {
  if (!hasRetryableFailure(snapshot)) return policy.steadyMs;
  // 2 ** 30 keeps the product finite for any realistic streak; the steady cadence caps the result anyway.
  const exponent = Math.min(Math.max(failureStreak - 1, 0), 30);
  return Math.min(policy.retryInitialMs * 2 ** exponent, policy.steadyMs);
}
