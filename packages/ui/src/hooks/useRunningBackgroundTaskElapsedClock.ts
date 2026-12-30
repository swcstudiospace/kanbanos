import { useSharedNow } from "@/hooks/useSharedNow.js";

/**
 * W3: this hook previously owned a private 1s interval. It now rides the
 * shared renderer clock (lib/shared-clock): the subscription exists only
 * while at least one task is running, and because the gate is the boolean
 * (not the count), a single task finishing does not restart the cadence
 * for the tasks that remain — the property the old comment below the
 * interval asked for.
 */
export function useRunningBackgroundTaskElapsedClock(runningTaskCount: number) {
  return useSharedNow(1000, runningTaskCount > 0);
}
