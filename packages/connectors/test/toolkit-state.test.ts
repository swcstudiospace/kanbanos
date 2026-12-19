import { describe, expect, it } from "vitest";
import { CONNECTOR_IDS, type ConnectorSnapshot, type ConnectorStatus } from "../src/contract.js";
import { toolkitEntriesFromSnapshot, toolkitStateFromConnectorStatus } from "../src/toolkit-state.js";
import { manifest } from "./helpers.js";

const status = (patch: Partial<ConnectorStatus> & Pick<ConnectorStatus, "state">): ConnectorStatus => ({
  reasons: [],
  checkedAt: "2026-12-19T00:00:00.000Z",
  ...patch,
});

describe("toolkitStateFromConnectorStatus", () => {
  it("maps every connector state to a user-facing tool state", () => {
    expect(toolkitStateFromConnectorStatus(status({ state: "ready" }))).toEqual({ state: "ready" });
    expect(toolkitStateFromConnectorStatus(status({ state: "starting" }))).toEqual({ state: "starting" });
    expect(toolkitStateFromConnectorStatus(status({ state: "disabled", code: "disabled", toggleSource: "slash:/toolkit" }))).toEqual({
      state: "disabled",
      source: "slash:/toolkit",
    });
    expect(toolkitStateFromConnectorStatus(status({ state: "version_mismatch", code: "pin-mismatch", reasons: ["x"] }))).toEqual({
      state: "unavailable",
      reason: "not-bundled",
    });
    expect(
      toolkitStateFromConnectorStatus(status({ state: "degraded", code: "prerequisite-partial", reasons: ["python >= 3.12 not found"] })),
    ).toEqual({ state: "unavailable", reason: "missing-prerequisite", prerequisite: "python >= 3.12 not found" });
  });

  it("branches on the code, never on reason text, for unavailable", () => {
    expect(toolkitStateFromConnectorStatus(status({ state: "unavailable", code: "not-checked-out", reasons: ["python missing"] }))).toEqual({
      state: "unavailable",
      reason: "not-bundled",
    });
    expect(toolkitStateFromConnectorStatus(status({ state: "unavailable", code: "prerequisite-missing", reasons: ["bun not found"] }))).toEqual({
      state: "unavailable",
      reason: "missing-prerequisite",
      prerequisite: "bun not found",
    });
    expect(toolkitStateFromConnectorStatus(status({ state: "unavailable", code: "probe-failed", reasons: ["probe timed out"] }))).toEqual({
      state: "failed",
      reason: "probe timed out",
      retryable: true,
    });
  });
});

describe("toolkitEntriesFromSnapshot", () => {
  const now = new Date("2026-12-19T01:00:00.000Z");

  it("returns all five tools as not-bundled when no snapshot exists", () => {
    const entries = toolkitEntriesFromSnapshot(undefined, now);
    expect(Object.keys(entries).sort()).toEqual([...CONNECTOR_IDS].sort());
    expect(entries.realm).toEqual({ id: "realm", status: { state: "unavailable", reason: "not-bundled" }, checkedAt: now.toISOString(), toggleable: true });
  });

  it("carries version, checkedAt and toggleability from the snapshot", () => {
    const snapshot = Object.fromEntries(
      CONNECTOR_IDS.map((id) => [
        id,
        { manifest: manifest(id), status: status({ state: "ready", version: "abc123def456" }), surface: { slashCommands: [] } },
      ]),
    ) as unknown as ConnectorSnapshot;
    const entries = toolkitEntriesFromSnapshot(snapshot, now);
    expect(entries.core).toEqual({
      id: "core",
      status: { state: "ready" },
      version: "abc123def456",
      checkedAt: "2026-12-19T00:00:00.000Z",
      toggleable: true,
    });
  });
});
