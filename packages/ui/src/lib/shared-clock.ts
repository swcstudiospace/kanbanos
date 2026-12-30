/**
 * Shared renderer clock — W3 loops→continuums migration (04-CENSUS §2.3).
 *
 * Before W3, every component that needed a moving "now" owned a private
 * `setInterval(() => setNow(Date.now()), N)` — the census counted 17 such
 * wall-clock ticker sites in packages/ui alone, each running its own timer
 * for the whole lifetime of the component. This module is the single event
 * source those tickers now share: one interval per distinct cadence for the
 * entire renderer, reference-counted by subscribers. The interval exists
 * only while at least one subscriber listens at that cadence, and a new
 * subscriber is called back immediately with the current time so no
 * consumer starts from a stale reading.
 *
 * Two readings are published per tick: the wall clock (`Date.now()`, for
 * countdowns against absolute deadlines) and the monotonic clock
 * (`performance.now()`, for elapsed durations). They ride the same channel
 * so a component never needs two subscriptions.
 */

export interface SharedClockReading {
  /** Wall-clock milliseconds since the epoch (`Date.now()`). */
  readonly nowMs: number;
  /** Monotonic milliseconds (`performance.now()`), for elapsed durations. */
  readonly perfNowMs: number;
}

export type SharedClockListener = (reading: SharedClockReading) => void;

interface ClockChannel {
  timer: ReturnType<typeof setInterval> | undefined;
  readonly listeners: Set<SharedClockListener>;
}

const channels = new Map<number, ClockChannel>();

function currentReading(): SharedClockReading {
  return { nowMs: Date.now(), perfNowMs: performance.now() };
}

function publish(channel: ClockChannel): void {
  const reading = currentReading();
  for (const listener of [...channel.listeners]) {
    listener(reading);
  }
}

/**
 * Subscribe to the shared clock at `intervalMs` cadence. The listener is
 * invoked synchronously once with the current reading, then on every tick
 * while subscribed. Returns the unsubscribe function; when the last
 * listener for a cadence leaves, that cadence's interval is stopped.
 */
export function subscribeSharedClock(
  intervalMs: number,
  listener: SharedClockListener,
): () => void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error(`subscribeSharedClock: intervalMs must be positive, got ${intervalMs}`);
  }
  let channel = channels.get(intervalMs);
  if (channel === undefined) {
    channel = { timer: undefined, listeners: new Set() };
    channels.set(intervalMs, channel);
  }
  channel.listeners.add(listener);
  if (channel.timer === undefined) {
    const active = channel;
    active.timer = setInterval(() => publish(active), intervalMs);
  }
  listener(currentReading());
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    channel.listeners.delete(listener);
    if (channel.listeners.size === 0) {
      if (channel.timer !== undefined) clearInterval(channel.timer);
      channel.timer = undefined;
      if (channels.get(intervalMs) === channel) channels.delete(intervalMs);
    }
  };
}

/** Test/diagnostic view: cadences that currently own a live interval. */
export function sharedClockCadences(): readonly number[] {
  return [...channels.entries()]
    .filter(([, channel]) => channel.timer !== undefined)
    .map(([intervalMs]) => intervalMs);
}
