import { useEffect, useState } from "react";

import { subscribeSharedClock } from "@/lib/shared-clock.js";

/**
 * A "now" that advances on the shared renderer clock (lib/shared-clock.ts)
 * instead of a private per-component interval — the W3 replacement for the
 * wall-clock ticker pattern the census counted at 17 sites in this package.
 *
 * While `active` is false no subscription exists and the returned reading
 * stays at whatever it last was (or the mount-time reading). When `active`
 * turns true the reading is refreshed immediately, so a consumer never
 * starts a visible countdown from a stale second.
 */
export function useSharedNow(intervalMs = 1_000, active = true): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    return subscribeSharedClock(intervalMs, (reading) => setNowMs(reading.nowMs));
  }, [active, intervalMs]);
  return nowMs;
}

/**
 * The monotonic sibling of {@link useSharedNow}: elapsed durations computed
 * from `performance.now()` readings delivered by the same shared channel,
 * for consumers whose baseline is a performance timestamp.
 */
export function useSharedPerfNow(intervalMs = 1_000, active = true): number {
  const [perfNowMs, setPerfNowMs] = useState(() => performance.now());
  useEffect(() => {
    if (!active) return undefined;
    return subscribeSharedClock(intervalMs, (reading) => setPerfNowMs(reading.perfNowMs));
  }, [active, intervalMs]);
  return perfNowMs;
}
