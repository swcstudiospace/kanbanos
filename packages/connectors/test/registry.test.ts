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
  it("requires all six connectors and rejects duplicates", () => {
    expect(() => new ConnectorRegistry({ adapters: all().slice(1), repoRoot: "/r" })).toThrow(/missing connector adapters: core/);
    expect(() => new ConnectorRegistry({ adapters: [...all(), adapter("core")], repoRoot: "/r" })).toThrow(/duplicate connector adapter: core/);
  });

  it("rejects a removable or non-builtin manifest", () => {
    const bad = { ...adapter("core"), manifest: { ...manifest("core"), removable: true } as unknown as ConnectorAdapter["manifest"] };
    expect(() => new ConnectorRegistry({ adapters: [bad, ...all().slice(1)], repoRoot: "/r" })).toThrow(/builtin and non-removable/);
  });

  it("starts every connector as `starting` before the first refresh", () => {
    const snap = new ConnectorRegistry({ adapters: all(), repoRoot: "/r" }).snapshot();
    expect(CONNECTOR_IDS.map((id) => snap[id].status.state)).toEqual(Array(CONNECTOR_IDS.length).fill("starting"));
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

  it("keeps an unavailable connector's commands discoverable so they can be listed as unavailable", async () => {
    const down: ConnectorStatus = { state: "unavailable", reasons: ["bun missing"], checkedAt: "t" };
    const snap = await new ConnectorRegistry({ adapters: all({ realm: async () => down }), repoRoot: "/r" }).refresh();
    expect(snap.realm.status.state).toBe("unavailable");
    expect(snap.realm.surface.slashCommands).toEqual([{ name: "realm-cmd" }]);
  });

  it("a failed probe still discovers markdown commands through surface()", async () => {
    const failing: ConnectorAdapter = {
      manifest: manifest("core"),
      probe: async () => { throw new Error("boom"); },
      surface: async () => ({ slashCommands: [{ name: "gsd-poteto" }] }),
    };
    const adapters = [failing, ...all().filter((a) => a.manifest.id !== "core")];
    const snap = await new ConnectorRegistry({ adapters, repoRoot: "/r" }).refresh();
    expect(snap.core.status.state).toBe("unavailable");
    expect(snap.core.surface.slashCommands).toEqual([{ name: "gsd-poteto" }]);
  });

  it("a failed probe falls back to the statically known code commands", async () => {
    const withCommands: ConnectorAdapter = {
      probe: async () => { throw new Error("boom"); },
      surface: async () => { throw new Error("surface also broken"); },
      manifest: manifest("swarm", { codeCommands: [{ name: "swarm", source: "x.ts" }] }),
    };
    const adapters = [withCommands, ...all().filter((a) => a.manifest.id !== "swarm")];
    const snap = await new ConnectorRegistry({ adapters, repoRoot: "/r" }).refresh();
    expect(snap.swarm.surface.slashCommands).toEqual([{ name: "swarm", source: "code" }]);
  });
});

describe("refresh coordination", () => {
  it("concurrent refresh calls share one probe round", async () => {
    let probes = 0;
    const registry = new ConnectorRegistry({
      adapters: all({ core: async () => { probes++; return ready; } }),
      repoRoot: "/r",
    });
    const [a, b] = await Promise.all([registry.refresh(), registry.refresh()]);
    expect(a).toBe(b);
    expect(probes).toBe(1);
    await registry.refresh();
    expect(probes).toBe(2);
  });

  it("a call with its own AbortSignal runs its own round and an aborted round leaves the snapshot untouched", async () => {
    const controller = new AbortController();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let slow = true;
    const registry = new ConnectorRegistry({
      adapters: all({ core: async () => { if (slow) await gate; return ready; } }),
      repoRoot: "/r",
    });
    const before = registry.snapshot();
    const aborted = registry.refresh(controller.signal);
    controller.abort();
    slow = false;
    release?.();
    await aborted;
    expect(registry.snapshot()).toBe(before);
    const fresh = await registry.refresh();
    expect(fresh.core.status.state).toBe("ready");
    expect(registry.snapshot()).toBe(fresh);
  });

  it("a superseded round returns the current snapshot, not its own stale result", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const stale: ConnectorStatus = { state: "degraded", reasons: ["stale round"], checkedAt: "t" };
    const registry = new ConnectorRegistry({
      adapters: all({
        core: async () => {
          calls++;
          if (calls === 1) {
            await gate;
            return stale;
          }
          return ready;
        },
      }),
      repoRoot: "/r",
    });
    const slow = registry.refresh(new AbortController().signal);
    const fresh = await registry.refresh(new AbortController().signal);
    expect(fresh.core.status.state).toBe("ready");
    release?.();
    const slowResult = await slow;
    expect(slowResult).toBe(fresh);
    expect(slowResult).toBe(registry.snapshot());
    expect(slowResult.core.status.state).toBe("ready");
  });

  it("a throwing onWarning callback cannot make refresh() reject", async () => {
    const registry = new ConnectorRegistry({
      adapters: all({ swarm: async () => { throw new Error("boom"); } }),
      repoRoot: "/r",
      onWarning: () => { throw new Error("logger down"); },
    });
    await expect(registry.refresh()).resolves.toBeDefined();
    expect(registry.snapshot().swarm.status.state).toBe("unavailable");
  });
});

describe("user toggles", () => {
  it("disabling skips the probe, reports `disabled` with the source, and re-enabling restores the probe on refresh", async () => {
    const warnings: ConnectorWarning[] = [];
    const registry = new ConnectorRegistry({ adapters: all(), repoRoot: "/r", onWarning: (w) => warnings.push(w) });
    await registry.refresh();
    expect(registry.setEnabled("ultrathink", false, "slash:/ultrathink-off")).toEqual({ applied: true });
    expect(registry.snapshot().ultrathink.status).toMatchObject({ state: "disabled", reasons: ["disabled by slash:/ultrathink-off"] });
    expect(registry.isEnabled("ultrathink")).toBe(false);
    expect((await registry.refresh()).ultrathink.status.state).toBe("disabled");
    expect(registry.setEnabled("ultrathink", true, "slash:/ultrathink-on")).toEqual({ applied: true });
    expect((await registry.refresh()).ultrathink.status.state).toBe("ready");
    expect(warnings).toEqual([
      { kind: "toggle_applied", id: "ultrathink", enabled: false, source: "slash:/ultrathink-off" },
      { kind: "toggle_applied", id: "ultrathink", enabled: true, source: "slash:/ultrathink-on" },
    ]);
  });

  it("a disable during an in-flight round is not undone when that round applies", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const registry = new ConnectorRegistry({
      adapters: all({ ultrathink: async () => { await gate; return ready; } }),
      repoRoot: "/r",
    });
    const pending = registry.refresh();
    registry.setEnabled("ultrathink", false, "slash:/ultrathink-off");
    release();
    expect((await pending).ultrathink.status.state).toBe("disabled");
    expect(registry.snapshot().ultrathink.status.state).toBe("disabled");
    expect(registry.snapshot().core.status.state).toBe("ready");
  });

  it("refresh after an enable probes the connector instead of joining the older in-flight round", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const registry = new ConnectorRegistry({
      adapters: all({ core: async () => { await gate; return ready; } }),
      repoRoot: "/r",
    });
    registry.setEnabled("ultrathink", false, "cli");
    const older = registry.refresh();
    registry.setEnabled("ultrathink", true, "slash:/ultrathink-on");
    const newer = registry.refresh();
    expect(newer).not.toBe(older);
    release();
    expect((await newer).ultrathink.status.state).toBe("ready");
    await older;
    expect(registry.snapshot().ultrathink.status.state).toBe("ready");
  });

  it("refuses unknown ids and non-toggleable connectors without changing state", async () => {
    const warnings: ConnectorWarning[] = [];
    const pinned = { ...adapter("core"), manifest: { ...manifest("core"), userToggleable: false } as ConnectorAdapter["manifest"] };
    const registry = new ConnectorRegistry({ adapters: [pinned, ...all().slice(1)], repoRoot: "/r", onWarning: (w) => warnings.push(w) });
    await registry.refresh();
    expect(registry.setEnabled("core", false, "cli")).toEqual({ applied: false });
    expect(registry.setEnabled("--disable-realm", false, "cli")).toEqual({ applied: false });
    expect(registry.snapshot().core.status.state).toBe("ready");
    expect(warnings).toEqual([
      { kind: "toggle_refused", id: "core", source: "cli" },
      { kind: "unknown_connector_in_config", id: "--disable-realm", source: "cli" },
    ]);
  });
});
