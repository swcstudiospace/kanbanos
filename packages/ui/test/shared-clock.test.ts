import { afterEach, describe, expect, it, vi } from "vitest";

import { sharedClockCadences, subscribeSharedClock } from "@/lib/shared-clock.js";

describe("shared clock (W3 ticker consolidation)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("calls a new subscriber immediately with the current reading", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const readings: number[] = [];
    const unsubscribe = subscribeSharedClock(1_000, (reading) => readings.push(reading.nowMs));
    expect(readings).toEqual([1_700_000_000_000]);
    unsubscribe();
  });

  it("runs one interval per cadence no matter how many subscribers share it", () => {
    vi.useFakeTimers();
    const first: number[] = [];
    const second: number[] = [];
    const unsubFirst = subscribeSharedClock(1_000, (r) => first.push(r.nowMs));
    const unsubSecond = subscribeSharedClock(1_000, (r) => second.push(r.nowMs));
    expect(sharedClockCadences()).toEqual([1_000]);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(3_000);
    expect(first.length).toBe(4); // immediate + 3 ticks
    expect(second.length).toBe(4);
    unsubFirst();
    // The surviving subscriber keeps the channel alive.
    expect(sharedClockCadences()).toEqual([1_000]);
    vi.advanceTimersByTime(1_000);
    expect(second.length).toBe(5);
    unsubSecond();
    expect(sharedClockCadences()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps distinct cadences on distinct intervals", () => {
    vi.useFakeTimers();
    const fast: number[] = [];
    const slow: number[] = [];
    const unsubFast = subscribeSharedClock(250, (r) => fast.push(r.nowMs));
    const unsubSlow = subscribeSharedClock(60_000, (r) => slow.push(r.nowMs));
    expect(sharedClockCadences().sort((a, b) => a - b)).toEqual([250, 60_000]);
    vi.advanceTimersByTime(1_000);
    expect(fast.length).toBe(5); // immediate + 4 ticks
    expect(slow.length).toBe(1); // immediate only
    unsubFast();
    unsubSlow();
    expect(sharedClockCadences()).toEqual([]);
  });

  it("publishes a monotonic performance reading alongside the wall clock", () => {
    vi.useFakeTimers();
    const perfReadings: number[] = [];
    const unsubscribe = subscribeSharedClock(500, (r) => perfReadings.push(r.perfNowMs));
    vi.advanceTimersByTime(1_500);
    expect(perfReadings.length).toBe(4);
    for (let i = 1; i < perfReadings.length; i++) {
      expect(perfReadings[i]!).toBeGreaterThanOrEqual(perfReadings[i - 1]!);
    }
    unsubscribe();
  });

  it("rejects a non-positive cadence", () => {
    expect(() => subscribeSharedClock(0, () => {})).toThrow(/intervalMs/);
  });
});
