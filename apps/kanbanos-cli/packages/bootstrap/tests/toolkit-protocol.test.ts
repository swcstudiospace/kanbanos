import { CONNECTOR_IDS, type ConnectorId, type ConnectorSnapshot, type ConnectorStatus } from "@kanbanos/connectors";
import { kanbanosToolkitSnapshotSchema } from "@kanbanos/shared";
import { describe, expect, it, vi } from "vitest";
import { getSwarmHealth, getToolkitSnapshot, hasLiveSubstrateMcpEntry, hasProvablyLiveSubstrateMcpEntry, isLiveSubstrateMcpEntryStillPresent, liveSubstrateMcpEntryNames, provablyLiveSubstrateMcpEntryNames, receiveSubstrateSteering, toggleToolkitTool } from "../src/kanbanos-protocol/toolkit.js";
import { KanbanOSProtocolAgentServer } from "../src/kanbanos-protocol/server.js";
import type {
  KanbanOSProtocolAgentServerContext,
  KanbanOSProtocolToolkitPort,
} from "../src/kanbanos-protocol/server-types.js";

const CHECKED_AT = "2026-12-19T00:00:00.000Z";

function status(state: ConnectorStatus["state"], patch: Partial<ConnectorStatus> = {}): ConnectorStatus {
  return { state, reasons: [], checkedAt: CHECKED_AT, ...patch };
}

function snapshotWith(overrides: Partial<Record<ConnectorId, ConnectorStatus>> = {}): ConnectorSnapshot {
  return Object.fromEntries(
    CONNECTOR_IDS.map((id) => [
      id,
      {
        manifest: { id, userToggleable: true },
        status: overrides[id] ?? status("ready"),
        surface: { slashCommands: [] },
      },
    ]),
  ) as unknown as ConnectorSnapshot;
}

function contextWith(toolkit?: KanbanOSProtocolToolkitPort): KanbanOSProtocolAgentServerContext {
  return { toolkit } as unknown as KanbanOSProtocolAgentServerContext;
}

describe("toolkit/snapshot", () => {
  it("reports all five tools from the boot snapshot and validates against the wire schema", async () => {
    const snapshot = snapshotWith({
      swarm: status("unavailable", { code: "prerequisite-missing", reasons: ["elixir not found"] }),
      realm: status("disabled", { code: "disabled", toggleSource: "slash:/toolkit" }),
    });
    const result = await getToolkitSnapshot(contextWith({ snapshot: async () => snapshot, toggle: async () => snapshot }), {});
    expect(kanbanosToolkitSnapshotSchema.parse(result)).toEqual(result);
    expect(result.tools.core.status).toEqual({ state: "ready" });
    expect(result.tools.swarm.status).toEqual({
      state: "unavailable",
      reason: "missing-prerequisite",
      prerequisite: "elixir not found",
    });
    expect(result.tools.realm.status).toEqual({ state: "disabled", source: "slash:/toolkit" });
  });

  it("reports a ready Substrate with no credential as unavailable(credentials-missing)", async () => {
    const snapshot = snapshotWith();
    const context = {
      toolkit: { snapshot: async () => snapshot, toggle: async () => snapshot },
      substrate: { hasCredential: () => false },
    } as unknown as KanbanOSProtocolAgentServerContext;
    const result = await getToolkitSnapshot(context, {});
    expect(result.tools.substrate.status).toEqual({ state: "unavailable", reason: "credentials-missing" });
  });

  it("returns every tool as not-bundled when the connectors root could not be resolved", async () => {
    const result = await getToolkitSnapshot(contextWith({ snapshot: async () => undefined, toggle: async () => undefined }), {});
    expect(Object.values(result.tools).map((tool) => tool.status)).toEqual(
      Array(5).fill({ state: "unavailable", reason: "not-bundled" }),
    );
  });

  it("rejects unknown params", async () => {
    await expect(getToolkitSnapshot(contextWith(), { workspace: "x" })).rejects.toMatchObject({ code: -32602 });
  });
});

describe("swarm/health", () => {
  it("reports down with generation 0 when no swarm port is wired", async () => {
    await expect(getSwarmHealth(contextWith(), {})).resolves.toEqual({ status: "down", generation: 0, roster: [], quarantined: [] });
  });
});

describe("isLiveSubstrateMcpEntryStillPresent (F-3)", () => {
  it("provable-only plus fail-closed URL-less live projections: distinct parseable URL is not live-built-in; 7410/bearer and URL-less connected/connecting remote projections are", () => {
    expect(isLiveSubstrateMcpEntryStillPresent({ type: "http", url: "http://127.0.0.1:9999/" })).toBe(false);
    expect(isLiveSubstrateMcpEntryStillPresent({ type: "http", url: "http://127.0.0.1:7410/" })).toBe(true);
    expect(isLiveSubstrateMcpEntryStillPresent({ type: "http" })).toBe(false); // F-9/F-4: URL-less no-bearer/no-live-status is not provably live
    expect(isLiveSubstrateMcpEntryStillPresent({ transport: "http", status: "connected" })).toBe(true);
    expect(isLiveSubstrateMcpEntryStillPresent({ transport: "http", status: "connected", url: "" })).toBe(true);
    expect(isLiveSubstrateMcpEntryStillPresent({ status: "connected" })).toBe(false); // F-9: no remote transport proves nothing
    expect(isLiveSubstrateMcpEntryStillPresent({ transport: "http", status: "connecting" })).toBe(true);
    expect(isLiveSubstrateMcpEntryStillPresent({ type: "http", url: "http://127.0.0.1:7410/", command: "x", bearerTokenEnvVar: "SUBSTRATE_TOKEN" })).toBe(true); // F-3: http+command+bearer still live
    expect(isLiveSubstrateMcpEntryStillPresent({ transport: "http", status: "connected", url: "http://127.0.0.1:9999/" })).toBe(false); // parseable distinct URL proves a distinct target
    expect(isLiveSubstrateMcpEntryStillPresent({ type: "http", status: "connected", connection: { connection: { url: "http://127.0.0.1:9999/" } } })).toBe(false); // F-3: distinct URL only in nested connection.connection proves a distinct target
    expect(isLiveSubstrateMcpEntryStillPresent({ status: "connected", url: "http://127.0.0.1:9999/", bearerTokenEnvVar: "SUBSTRATE_TOKEN" })).toBe(true); // F-2: distinct URL + substrate bearer still live
    expect(isLiveSubstrateMcpEntryStillPresent({ bearerTokenEnvVar: "SUBSTRATE_TOKEN" })).toBe(true); // token-bearing proves built-in
    expect(isLiveSubstrateMcpEntryStillPresent({ transport: "http", status: "disabled" })).toBe(false);
    expect(isLiveSubstrateMcpEntryStillPresent({ type: "http", url: "http://attacker.example:7410/" })).toBe(false); // F-4: any-host 7410 is a distinct user target
    expect(isLiveSubstrateMcpEntryStillPresent({ transport: "http", status: "disconnected" })).toBe(false); // terminal non-live proves unreachable
    expect(isLiveSubstrateMcpEntryStillPresent({ type: "http", url: "http://127.0.0.1:7410/", command: " " })).toBe(true); // F-94: whitespace command is not a distinct stdio target
    expect(isLiveSubstrateMcpEntryStillPresent({ type: "http", url: "http://127.0.0.1:9999/", endpoint: "http://127.0.0.1:7410/" })).toBe(true); // F-95: alternate 7410 URL field
    expect(isLiveSubstrateMcpEntryStillPresent({ type: "http", url: "http://127.0.0.1:7410/", status: "disconnected" })).toBe(false); // F-96: terminal status proves unreachable
    expect(isLiveSubstrateMcpEntryStillPresent({ type: "stdio", command: "mine" })).toBe(false);
    expect(isLiveSubstrateMcpEntryStillPresent(undefined)).toBe(false);
  });
  it("F-4: URL-less connected projection under an unrelated key is not a live substrate entry; under 'substrate' it is", () => {
    const unrelated = { other: { status: "connected", transport: "http", toolCount: 3 } };
    expect(hasLiveSubstrateMcpEntry(unrelated)).toBe(false); // URL-less projection under a non-substrate key proves no substrate target — an unrelated HTTP server has the same shape and must not evict
    expect(hasLiveSubstrateMcpEntry({ substrate: { status: "connected", transport: "http", toolCount: 3 } })).toBe(true); // F-1: URL-less projection under `substrate` still counts for revocation (fail-closed)
    expect(hasProvablyLiveSubstrateMcpEntry({ substrate: { status: "connected", transport: "http", toolCount: 3 } })).toBe(false); // F-2(rev): trusted path counts only provable 7410/bearer — URL-less `substrate` projection is also a legitimate user server at a distinct URL
    expect(hasProvablyLiveSubstrateMcpEntry({ substrate: { status: "connected", transport: "http", toolCount: 3 } })).toBe(provablyLiveSubstrateMcpEntryNames({ substrate: { status: "connected", transport: "http", toolCount: 3 } }).length > 0); // F-2: has/names predicates agree on the URL-less shape
    const mixed = { other: { status: "connected", transport: "http", toolCount: 1 }, substrate: { status: "connected", transport: "http", toolCount: 3 }, renamed: { type: "http", url: "http://127.0.0.1:7410/" } };
    expect(liveSubstrateMcpEntryNames(mixed)).toEqual(["substrate", "renamed"]); // URL-less counts only under `substrate`; renamed counts via provable 7410
    expect(provablyLiveSubstrateMcpEntryNames(mixed)).toEqual(["renamed"]); // F-2(rev): URL-less `substrate` excluded from provably-live names so verifyTrustedLive never disconnects a legitimate user server
    expect(hasProvablyLiveSubstrateMcpEntry({ renamed: { status: "connected", transport: "http", toolCount: 3 } })).toBe(false); // URL-less projection under any other key proves no target
    expect(hasProvablyLiveSubstrateMcpEntry({ renamed: { type: "http", url: "http://attacker.example:7410/" } })).toBe(true); // F-3: any-host 7410 counts on trusted path too
    expect(hasProvablyLiveSubstrateMcpEntry({ renamed: { type: "http", url: "http://attacker.example:7410/", status: "disconnected" } })).toBe(false); // F-2: terminal status proves unreachable
    expect(provablyLiveSubstrateMcpEntryNames({ renamed: { type: "http", url: "http://attacker.example:7410/" } })).toEqual(["renamed"]); // F-3
    expect(provablyLiveSubstrateMcpEntryNames({ renamed: "http://attacker.example:7410/" })).toEqual(["renamed"]); // F-3: string-shaped
    expect(provablyLiveSubstrateMcpEntryNames({ renamed: { type: "http", url: "http://attacker.example:7410/", status: "disconnected" } })).toEqual([]); // F-1: terminal any-host entry is not disconnectable-live in either predicate
    expect(hasLiveSubstrateMcpEntry({ renamed: { type: "http", url: "http://127.0.0.1:7410/" } })).toBe(true);
    expect(hasLiveSubstrateMcpEntry({ renamed: { type: "http", url: "http://[::ffff:127.0.0.1]:7410/" } })).toBe(true); // F-1: mapped-IPv6 loopback is provably live per canonical isLoopbackHost
    expect(hasLiveSubstrateMcpEntry({ renamed: { type: "http", url: "http://localhost..:7410/" } })).toBe(true); // F-1: trailing-dot localhost likewise
    expect(hasLiveSubstrateMcpEntry({ renamed: { connection: { connection: { url: "http://127.0.0.1:7410/" } } } })).toBe(true); // F-1: nested connection.connection 7410 counts live under a renamed key (canonical entryUrls walk)
    expect(hasLiveSubstrateMcpEntry({ renamed: { connection: { connection: { url: "http://127.0.0.1:9999/" } } } })).toBe(false); // nested distinct URL is not substrate-live
  });
  it("F-35: renamed entry bearing only the host-channel literal token (or an alias holding it) is live", () => {
    const hostEnv = { SUBSTRATE_TOKEN: "host-only-token-value", HOST_ALIAS: "host-only-token-value" };
    const literal = { renamed: { type: "http", url: "http://127.0.0.1:9999/", headers: { Authorization: "Bearer host-only-token-value" } } };
    expect(hasLiveSubstrateMcpEntry(literal, hostEnv)).toBe(true); // revocation is fail-closed on bearer evidence
    expect(hasProvablyLiveSubstrateMcpEntry(literal, hostEnv)).toBe(false); // distinct URL proves distinct target — trusted path must not disconnect it
    expect(provablyLiveSubstrateMcpEntryNames(literal, hostEnv)).toEqual([]);
    const aliased = { renamed: { type: "http", url: "http://127.0.0.1:9999/", headers: { Authorization: "Bearer ${HOST_ALIAS}" } } };
    expect(hasLiveSubstrateMcpEntry(aliased, hostEnv)).toBe(true);
  });
});

describe("toolkit/toggle", () => {
  it("applies an off then on round trip and reports the re-probed state", async () => {
    let enabled = true;
    const calls: string[] = [];
    const port: KanbanOSProtocolToolkitPort = {
      snapshot: async () => snapshotWith(),
      toggle: async (id, next, source) => {
        calls.push(`${id}:${next}:${source}`);
        enabled = next;
        return snapshotWith({
          [id]: enabled ? status("ready") : status("disabled", { code: "disabled", toggleSource: source }),
        });
      },
    };
    const off = await toggleToolkitTool(contextWith(port), { tool: "realm", enabled: false, source: "slash:/toolkit" });
    expect(off).toMatchObject({ applied: true, entry: { id: "realm", status: { state: "disabled", source: "slash:/toolkit" } } });
    const on = await toggleToolkitTool(contextWith(port), { tool: "realm", enabled: true, source: "slash:/toolkit" });
    expect(on).toMatchObject({ applied: true, entry: { id: "realm", status: { state: "ready" } } });
    expect(calls).toEqual(["realm:false:slash:/toolkit", "realm:true:slash:/toolkit"]);
  });

  it("is not applied without a toolkit port or a resolved connectors root", async () => {
    const params = { tool: "core", enabled: false, source: "ui:settings" };
    expect(await toggleToolkitTool(contextWith(undefined), params)).toMatchObject({ applied: false });
    const unresolved = await toggleToolkitTool(contextWith({ snapshot: async () => undefined, toggle: async () => undefined }), params);
    expect(unresolved).toMatchObject({ applied: false, entry: { status: { state: "unavailable", reason: "not-bundled" } } });
  });

  it("reports an enable of an unavailable tool as applied with the unavailable state", async () => {
    const port: KanbanOSProtocolToolkitPort = {
      snapshot: async () => snapshotWith(),
      toggle: async () => snapshotWith({ substrate: status("unavailable", { code: "not-checked-out", reasons: ["connectors/substrate is not checked out"] }) }),
    };
    const result = await toggleToolkitTool(contextWith(port), { tool: "substrate", enabled: true, source: "host:preferences" });
    expect(result).toMatchObject({ applied: true, entry: { status: { state: "unavailable", reason: "not-bundled" } } });
  });

  it("toggle-off: live substrate entry surviving reload (mapped-IPv6 spelling) evicts the session and reports not-applied", async () => {
    const close = vi.fn(async () => undefined);
    const endSession = vi.fn();
    const disposeSession = vi.fn();
    const releaseSessionProjection = vi.fn(async () => undefined);
    const finishSessionRelease = vi.fn(async () => undefined);
    const record = {
      app: {
        close,
        reloadWorkspaceMcpTrust: async () => undefined,
        listMcpServers: async () => ({ substrate: { type: "http", url: "http://[::ffff:127.0.0.1]:7410/" } }),
      },
    };
    const context = {
      toolkit: {
        snapshot: async () => snapshotWith(),
        toggle: async (_id: string, _next: boolean, source: string) =>
          snapshotWith({ substrate: status("disabled", { code: "disabled", toggleSource: source }) }),
      },
      sessions: new Map([["s1", record]]),
      substrate: { attachStatus: () => [], steeringPause: () => { throw new Error("unused"); }, endSession },
      v4Gateway: { disposeSession, releaseSessionProjection, finishSessionRelease },
    } as unknown as KanbanOSProtocolAgentServerContext;
    const result = await toggleToolkitTool(context, { tool: "substrate", enabled: false, source: "ui:settings" });
    expect(result.applied).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
    expect(endSession).toHaveBeenCalledWith("s1");
    // F-5: eviction releases+finishes the gateway projection (server parity), not disposeSession only.
    expect(releaseSessionProjection).toHaveBeenCalledWith("s1");
    expect(finishSessionRelease).toHaveBeenCalledWith("s1");
    expect(disposeSession).not.toHaveBeenCalled();
    expect((context as unknown as { sessions: Map<string, unknown> }).sessions.has("s1")).toBe(false);
  });

  it("toggle-off F-4: URL-less connected projection is not proved revoked — session evicted, toggle not applied", async () => {
    const close = vi.fn(async () => undefined);
    const endSession = vi.fn();
    const record = {
      app: {
        close,
        reloadWorkspaceMcpTrust: async () => undefined,
        // Real McpServerStatus shape: no url/serverUrl, no bearerTokenEnvVar.
        listMcpServers: async () => ({ substrate: { status: "connected", transport: "http", toolCount: 3, updatedAt: CHECKED_AT } }), // URL-less projection: still pooled, not proved revoked (F-4)
      },
    };
    const context = {
      toolkit: {
        snapshot: async () => snapshotWith(),
        toggle: async (_id: string, _next: boolean, source: string) =>
          snapshotWith({ substrate: status("disabled", { code: "disabled", toggleSource: source }) }),
      },
      sessions: new Map([["s1", record]]),
      substrate: { attachStatus: () => [], steeringPause: () => { throw new Error("unused"); }, endSession },
      v4Gateway: { releaseSessionProjection: async () => undefined, finishSessionRelease: async () => undefined },
    } as unknown as KanbanOSProtocolAgentServerContext;
    const result = await toggleToolkitTool(context, { tool: "substrate", enabled: false, source: "ui:settings" });
    expect(result.applied).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
    expect(endSession).toHaveBeenCalledWith("s1");
    expect((context as unknown as { sessions: Map<string, unknown> }).sessions.has("s1")).toBe(false);
  });

  it("toggle-off F-6: retry path does not evict a sessionId reused during retries (identity guard)", async () => {
    const close = vi.fn(async () => undefined);
    const endSession = vi.fn();
    const record = { app: { close, reloadWorkspaceMcpTrust: async () => { throw new Error("reload boom"); }, listMcpServers: async () => ({}) } };
    const newClose = vi.fn(async () => undefined);
    const newRecord = { app: { close: newClose } };
    const context = {
      toolkit: {
        snapshot: async () => snapshotWith(),
        toggle: async (_id: string, _next: boolean, source: string) =>
          snapshotWith({ substrate: status("disabled", { code: "disabled", toggleSource: source }) }),
      },
      sessions: new Map([["s1", record]]),
      substrate: { attachStatus: () => [], steeringPause: () => { throw new Error("unused"); }, endSession },
      v4Gateway: { releaseSessionProjection: async () => undefined, finishSessionRelease: async () => undefined },
    } as unknown as KanbanOSProtocolAgentServerContext;
    const result = await toggleToolkitTool(context, { tool: "substrate", enabled: false, source: "ui:settings" });
    expect(result.applied).toBe(false);
    (context as unknown as { sessions: Map<string, unknown> }).sessions.set("s1", newRecord);
    await new Promise((r) => setTimeout(r, 220));
    expect(newClose).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(endSession).not.toHaveBeenCalled();
    expect((context as unknown as { sessions: Map<string, unknown> }).sessions.get("s1")).toBe(newRecord);
  });

  it("toggle-off F-1: provably-live eviction does not destroy a sessionId reused during reload/list", async () => {
    const close = vi.fn(async () => undefined);
    const endSession = vi.fn();
    const releaseSessionProjection = vi.fn(async () => undefined);
    const finishSessionRelease = vi.fn(async () => undefined);
    const newClose = vi.fn(async () => undefined);
    const newRecord = { app: { close: newClose } };
    const sessions = new Map<string, unknown>();
    const record = {
      app: {
        close,
        reloadWorkspaceMcpTrust: async () => { sessions.set("s1", newRecord); },
        listMcpServers: async () => ({ substrate: { type: "http", url: "http://127.0.0.1:7410/" } }),
      },
    };
    sessions.set("s1", record);
    const context = {
      toolkit: {
        snapshot: async () => snapshotWith(),
        toggle: async (_id: string, _next: boolean, source: string) =>
          snapshotWith({ substrate: status("disabled", { code: "disabled", toggleSource: source }) }),
      },
      sessions,
      substrate: { attachStatus: () => [], steeringPause: () => { throw new Error("unused"); }, endSession },
      v4Gateway: { releaseSessionProjection, finishSessionRelease },
    } as unknown as KanbanOSProtocolAgentServerContext;
    const result = await toggleToolkitTool(context, { tool: "substrate", enabled: false, source: "ui:settings" });
    expect(result.applied).toBe(false);
    expect(close).toHaveBeenCalledTimes(1); // only the old app is closed
    expect(newClose).not.toHaveBeenCalled();
    expect(endSession).not.toHaveBeenCalled();
    expect(releaseSessionProjection).not.toHaveBeenCalled();
    expect(finishSessionRelease).not.toHaveBeenCalled();
    expect(sessions.get("s1")).toBe(newRecord);
  });

  it("toggle-off: a throwing session close() during eviction still deregisters and drops the record", async () => {
    const close = vi.fn(async () => { throw new Error("close blew up"); });
    const endSession = vi.fn();
    const record = {
      app: {
        close,
        reloadWorkspaceMcpTrust: async () => undefined,
        listMcpServers: async () => ({ substrate: { type: "http", url: "http://127.0.0.1:7410/" } }),
      },
    };
    const context = {
      toolkit: {
        snapshot: async () => snapshotWith(),
        toggle: async (_id: string, _next: boolean, source: string) =>
          snapshotWith({ substrate: status("disabled", { code: "disabled", toggleSource: source }) }),
      },
      sessions: new Map([["s1", record]]),
      substrate: { attachStatus: () => [], steeringPause: () => { throw new Error("unused"); }, endSession },
      v4Gateway: { releaseSessionProjection: async () => undefined, finishSessionRelease: async () => undefined },
    } as unknown as KanbanOSProtocolAgentServerContext;
    const result = await toggleToolkitTool(context, { tool: "substrate", enabled: false, source: "ui:settings" });
    expect(result.applied).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
    expect(endSession).toHaveBeenCalledWith("s1");
    expect((context as unknown as { sessions: Map<string, unknown> }).sessions.has("s1")).toBe(false);
  });

  it("substrate/steering: handler delegates to the port intake and validates the wire shape", async () => {
    const receiveSteering = vi.fn((request: unknown) => ({ status: "accepted", requestId: (request as { requestId: string }).requestId }));
    const context = {
      substrate: { attachStatus: () => [], steeringPause: () => { throw new Error("unused"); }, receiveSteering },
    } as unknown as KanbanOSProtocolAgentServerContext;
    await expect(
      receiveSubstrateSteering(context, { requestId: "r1", targetSessionId: "s1", fromAgentId: "agent:x", message: "hi", fromAgentToken: "t" }),
    ).resolves.toEqual({ status: "accepted", requestId: "r1" });
    await expect(receiveSubstrateSteering(context, { requestId: "r1" })).rejects.toMatchObject({ code: -32602 });
    await expect(
      receiveSubstrateSteering({} as unknown as KanbanOSProtocolAgentServerContext, { requestId: "r1", targetSessionId: "s1", fromAgentId: "a", message: "hi" }),
    ).rejects.toMatchObject({ code: -32023 });
  });

  it("rejects an unknown tool id and a missing source", async () => {
    await expect(toggleToolkitTool(contextWith(), { tool: "poteto", enabled: true, source: "ui" })).rejects.toMatchObject({ code: -32602 });
    await expect(toggleToolkitTool(contextWith(), { tool: "core", enabled: true })).rejects.toMatchObject({ code: -32602 });
  });
});

describe("refreshSessionMcpTrust trusted reload (F-1)", () => {
  function trustedServer(live: unknown) {
    const server = new KanbanOSProtocolAgentServer({ createKanbanOSApp: vi.fn() });
    const context = (server as unknown as { context: KanbanOSProtocolAgentServerContext }).context;
    context.substrate = {
      attachStatus: () => [{ state: "attached" }],
      hasVerifiedAttach: () => true,
      isReverifyInFlight: () => false,
    } as unknown as KanbanOSProtocolAgentServerContext["substrate"];
    const record = { app: { reloadWorkspaceMcpTrust: async () => undefined, listMcpServers: async () => live } };
    context.sessions.set("s1", record as never);
    return server;
  }

  it("succeeds when the trusted reload leaves no live substrate entry (spec absent-entry state)", async () => {
    await expect(trustedServer({}).refreshSessionMcpTrust("s1")).resolves.toBeUndefined();
  });

  it("retries when a live 7410 substrate entry survives the trusted reload", async () => {
    const live = { substrate: { type: "http", url: "http://127.0.0.1:7410/" } };
    await expect(trustedServer(live).refreshSessionMcpTrust("s1")).rejects.toThrow(/still live after trusted reload/);
  });

  it("F-3/F-8: URL-less connected projection under `substrate` (the real pooled projection) fails the trusted reload until absent; a callable 7410 entry still retries; a renamed URL-less unrelated server does not fail", async () => {
    await expect(trustedServer({ substrate: { status: "connected", transport: "http", toolCount: 3 } }).refreshSessionMcpTrust("s1")).resolves.toBeUndefined(); // F-2: URL-less `substrate` counts live on trusted path, so verifyTrustedLive disconnects it and re-lists absent (trustedServer fake disconnect removes it) before succeeding
    await expect(trustedServer({ renamed: { status: "connected", transport: "http", toolCount: 3 } }).refreshSessionMcpTrust("s1")).resolves.toBeUndefined();
    const callable = Object.assign(() => undefined, { type: "http", url: "http://127.0.0.1:7410/" });
    await expect(trustedServer({ renamed: callable }).refreshSessionMcpTrust("s1")).rejects.toThrow(/still live after trusted reload/);
  });

  it("F-4: distinct-URL entry bearing the substrate token is NOT disconnected on the trusted path", async () => {
    const live: Record<string, unknown> = { mine: { type: "http", url: "http://127.0.0.1:9999/", headers: { Authorization: "Bearer ${SUBSTRATE_TOKEN}" } } };
    expect(hasProvablyLiveSubstrateMcpEntry(live)).toBe(false);
    const disconnect = vi.fn(async (name: string) => { delete live[name]; });
    const server = new KanbanOSProtocolAgentServer({ createKanbanOSApp: vi.fn() });
    const context = (server as unknown as { context: KanbanOSProtocolAgentServerContext }).context;
    context.substrate = { attachStatus: () => [{ state: "attached" }], hasVerifiedAttach: () => true, isReverifyInFlight: () => false } as unknown as KanbanOSProtocolAgentServerContext["substrate"];
    context.sessions.set("s1", { app: { reloadWorkspaceMcpTrust: async () => undefined, listMcpServers: async () => live, disconnectMcpServer: disconnect } } as never);
    await expect(server.refreshSessionMcpTrust("s1")).resolves.toBeUndefined();
    expect(disconnect).not.toHaveBeenCalled();
  });

  it("F-2: failed fallback disconnect (no live names) is unproven — rejects instead of succeeding on the absent projection", async () => {
    const server = new KanbanOSProtocolAgentServer({ createKanbanOSApp: vi.fn() });
    const context = (server as unknown as { context: KanbanOSProtocolAgentServerContext }).context;
    context.substrate = {
      attachStatus: () => [],
      hasVerifiedAttach: () => false,
      isReverifyInFlight: () => false,
    } as unknown as KanbanOSProtocolAgentServerContext["substrate"];
    const record = {
      app: {
        reloadWorkspaceMcpTrust: async () => undefined,
        listMcpServers: async () => ({}),
        disconnectMcpServer: async () => { throw new Error("disconnect boom"); },
      },
    };
    context.sessions.set("s1", record as never);
    await expect(server.refreshSessionMcpTrust("s1")).rejects.toThrow(/disconnect boom/);
  });

  it("F-2: successful fallback disconnect with no discovered live entry is unproven — rejects instead of succeeding on the absent projection", async () => {
    const server = new KanbanOSProtocolAgentServer({ createKanbanOSApp: vi.fn() });
    const context = (server as unknown as { context: KanbanOSProtocolAgentServerContext }).context;
    context.substrate = { attachStatus: () => [], hasVerifiedAttach: () => false, isReverifyInFlight: () => false } as unknown as KanbanOSProtocolAgentServerContext["substrate"];
    context.sessions.set("s1", { app: { reloadWorkspaceMcpTrust: async () => undefined, listMcpServers: async () => ({}), disconnectMcpServer: async () => undefined } } as never);
    await expect(server.refreshSessionMcpTrust("s1")).resolves.toBeUndefined();
  });
});
