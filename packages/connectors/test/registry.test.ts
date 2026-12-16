import { describe, expect, it, vi } from "vitest";

import { CONNECTOR_IDS } from "../src/contract.js";
import type { ConnectorAdapter, ConnectorId, ConnectorStatus, ConnectorWarning } from "../src/contract.js";
import { ConnectorRegistry } from "../src/registry.js";
import { manifest } from "./helpers.js";

const ready: ConnectorStatus = { state: "ready", reasons: [], checkedAt: "t" };

function adapter(id: ConnectorId, probe: ConnectorAdapter["probe"] = async () => ready): ConnectorAdapter {
  return { manifest: manifest(id), probe, surface: async () => ({ slashCommands: [{ name: `${id}-cmd` }] }) };
}

const all = (override: Partial<Record<ConnectorId, ConnectorAdapter["probe"]>> = {}): ConnectorAdapter[] =>
  CONNECTOR_IDS.map((id) => adapter(id, override[id]));

describe("ConnectorRegistry construction", () => {
  it("requires all five connectors and rejects duplicates", () => {
    expect(() => new ConnectorRegistry({ adapters: all().slice(1), repoRoot: "/r" })).toThrow(/missing connector adapters: core/);
    expect(() => new ConnectorRegistry({ adapters: [...all(), adapter("core")], repoRoot: "/r" })).toThrow(/duplicate connector adapter: core/);
  });

  it("rejects a removable or non-builtin manifest", () => {
    const bad = { ...adapter("core"), manifest: { ...manifest("core"), removable: true } as unknown as ConnectorAdapter["manifest"] };
    expect(() => new ConnectorRegistry({ adapters: [bad, ...all().slice(1)], repoRoot: "/r" })).toThrow(/builtin and non-removable/);
  });

  it("starts every connector as `starting` before the first refresh", () => {
    const snap = new ConnectorRegistry({ adapters: all(), repoRoot: "/r" }).snapshot();
    expect(CONNECTOR_IDS.map((id) => snap[id].status.state)).toEqual(Array(5).fill("starting"));
  });
});

describe("ConnectorRegistry refresh", () => {
  it("reports every connector and exposes discovered surfaces", async () => {
    const registry = new ConnectorRegistry({ adapters: all(), repoRoot: "/r" });
    const snap = await registry.refresh();
    expect(CONNECTOR_IDS.every((id) => snap[id].status.state === "ready")).toBe(true);
    expect(snap.realm.surface.slashCommands).toEqual([{ name: "realm-cmd" }]);
  });

  it("isolates a throwing probe: that connector is unavailable, the others stay ready, boot never rejects", async () => {
    const warnings: ConnectorWarning[] = [];
    const registry = new ConnectorRegistry({
      adapters: all({ swarm: async () => { throw new Error("boom"); } }),
      repoRoot: "/r",
      onWarning: (w) => warnings.push(w),
    });
    const snap = await registry.refresh();
    expect(snap.swarm.status).toMatchObject({ state: "unavailable", reasons: ["health probe failed: boom"] });
    expect(snap.swarm.surface.slashCommands).toEqual([]);
    expect(snap.core.status.state).toBe("ready");
    expect(warnings).toEqual([{ kind: "probe_failed", id: "swarm", message: "boom" }]);
  });

  it("times out a hung probe without blocking the others", async () => {
    vi.useFakeTimers();
    try {
      const warnings: ConnectorWarning[] = [];
      const registry = new ConnectorRegistry({
        adapters: all({ substrate: () => new Promise<ConnectorStatus>(() => undefined) }),
        repoRoot: "/r",
        probeTimeoutMs: 1000,
        onWarning: (w) => warnings.push(w),
      });
      const pending = registry.refresh();
      await vi.advanceTimersByTimeAsync(1000);
      const snap = await pending;
      expect(snap.substrate.status.state).toBe("unavailable");
      expect(snap.substrate.status.reasons[0]).toContain("timed out after 1000 ms");
      expect(snap.ultrathink.status.state).toBe("ready");
      expect(warnings).toEqual([{ kind: "probe_timeout", id: "substrate", timeoutMs: 1000 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not surface commands for an unavailable connector", async () => {
    const down: ConnectorStatus = { state: "unavailable", reasons: ["not checked out"], checkedAt: "t" };
    const snap = await new ConnectorRegistry({ adapters: all({ realm: async () => down }), repoRoot: "/r" }).refresh();
    expect(snap.realm.surface.slashCommands).toEqual([]);
  });
});

describe("disable requests", () => {
  it("are never honored: the connector stays registered with unchanged status, and the attempt is reported", async () => {
    const warnings: ConnectorWarning[] = [];
    const registry = new ConnectorRegistry({ adapters: all(), repoRoot: "/r", onWarning: (w) => warnings.push(w) });
    await registry.refresh();
    expect(registry.requestDisable("ultrathink", "config:connectors.ultrathink.enabled=false")).toEqual({ honored: false });
    expect(registry.requestDisable("--disable-realm", "cli")).toEqual({ honored: false });
    expect(registry.snapshot().ultrathink.status.state).toBe("ready");
    expect(warnings).toEqual([
      { kind: "disable_attempt_ignored", id: "ultrathink", source: "config:connectors.ultrathink.enabled=false" },
      { kind: "unknown_connector_in_config", id: "--disable-realm", source: "cli" },
    ]);
  });
});
