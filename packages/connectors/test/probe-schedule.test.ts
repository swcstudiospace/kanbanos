import { describe, expect, it } from "vitest";
import { CONNECTOR_IDS, type ConnectorId, type ConnectorSnapshot, type ConnectorStatus } from "../src/contract.js";
import { hasRetryableFailure, nextProbeDelayMs } from "../src/probe-schedule.js";
import { manifest } from "./helpers.js";

const policy = { steadyMs: 30_000, retryInitialMs: 2_000 };

const status = (patch: Partial<ConnectorStatus> & Pick<ConnectorStatus, "state">): ConnectorStatus => ({
  reasons: [],
  checkedAt: "2026-12-19T00:00:00.000Z",
  ...patch,
});

const snapshotWith = (overrides: Partial<Record<ConnectorId, ConnectorStatus>>): ConnectorSnapshot =>
  Object.fromEntries(
    CONNECTOR_IDS.map((id) => [
      id,
      { manifest: manifest(id), status: overrides[id] ?? status({ state: "ready" }), surface: { slashCommands: [] } },
    ]),
  ) as unknown as ConnectorSnapshot;

const failing = status({ state: "unavailable", code: "probe-failed", reasons: ["probe timed out"] });

describe("nextProbeDelayMs", () => {
  it("keeps the steady cadence while nothing is retryably failing", () => {
    expect(nextProbeDelayMs(snapshotWith({}), 0, policy)).toBe(30_000);
    // Streak is ignored when the snapshot is healthy.
    expect(nextProbeDelayMs(snapshotWith({}), 5, policy)).toBe(30_000);
  });

  it("does not speed up for states a retry cannot fix", () => {
    const snapshot = snapshotWith({
      realm: status({ state: "disabled", code: "disabled" }),
      swarm: status({ state: "unavailable", code: "not-checked-out" }),
      substrate: status({ state: "unavailable", code: "prerequisite-missing", reasons: ["bun not found"] }),
      ultrathink: status({ state: "degraded", code: "prerequisite-partial", reasons: ["python"] }),
    });
    expect(hasRetryableFailure(snapshot)).toBe(false);
    expect(nextProbeDelayMs(snapshot, 3, policy)).toBe(30_000);
  });

  it("backs off from the initial retry delay up to the steady cadence", () => {
    const snapshot = snapshotWith({ core: failing });
    const delays = [1, 2, 3, 4, 5, 6, 40].map((streak) => nextProbeDelayMs(snapshot, streak, policy));
    expect(delays).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
  });

  it("never exceeds a steady cadence shorter than the initial retry delay", () => {
    expect(nextProbeDelayMs(snapshotWith({ core: failing }), 1, { steadyMs: 500, retryInitialMs: 2_000 })).toBe(500);
  });
});
