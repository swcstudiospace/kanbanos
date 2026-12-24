import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  HeldRealmMcpTransport,
  PLUGIN_ERROR_CODES,
  RealmTransportError,
  computeCatalogueFingerprint,
  createRealmPlugin,
  defaultRealmManifestPath,
} from "../src/plugin/index.js";
import type {
  DiscoveredTool,
  InvocationRequest,
  PluginEventEnvelope,
  PluginReceipt,
  PluginSink,
  RealmPluginOptions,
  RealmPluginTransport,
  RealmSurfaceOutcome,
  SurfaceCatalogue,
} from "../src/plugin/index.js";
import { validatePluginManifest } from "../src/plugin/index.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-realm-mcp.mjs", import.meta.url));
const WORKSPACE = "/root/src/repos/kanbanos";
const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "realm-plugin-"));
  tempDirs.push(dir);
  return dir;
}

const TOOLS: DiscoveredTool[] = [
  {
    name: "exec",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        argv: { type: "array", minItems: 1, items: { type: "string" } },
        shell: { const: true },
        script: { type: "string", minLength: 1 },
      },
    },
  },
  {
    name: "run_code",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { language: { type: "string" } },
    },
  },
  {
    name: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string" },
        maxBytes: { type: "integer", minimum: 1, maximum: 1048576 },
      },
    },
  },
  {
    name: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path", "content"],
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        ifMatchSha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
      },
    },
  },
  {
    name: "edit",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path", "find", "replace"],
      properties: {
        path: { type: "string" },
        find: { type: "string" },
        replace: { type: "string" },
      },
    },
  },
  {
    name: "list",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: { path: { type: "string" }, depth: { type: "integer", minimum: 0 } },
    },
  },
  { name: "status", inputSchema: { type: "object", additionalProperties: false, properties: {} } },
  { name: "retry", inputSchema: { type: "object", additionalProperties: false, properties: {} } },
  {
    name: "git",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["op"],
      properties: {
        op: {
          type: "string",
          enum: [
            "status",
            "diff",
            "log",
            "branch_list",
            "branch_create",
            "checkout",
            "add",
            "commit",
            "fetch",
            "pull",
            "push",
          ],
        },
        name: { type: "string" },
        message: { type: "string" },
        paths: { type: "array", items: { type: "string" } },
        path: { type: "string" },
        staged: { type: "boolean" },
        limit: { type: "integer" },
      },
    },
  },
  {
    name: "mystery_tool",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
];

function catalogue(
  version = "0.18.51",
  tools: readonly DiscoveredTool[] = TOOLS,
): SurfaceCatalogue {
  return { name: "agent-realm", version, tools };
}

function defaultOutcome(tool: string, args: Record<string, unknown>): RealmSurfaceOutcome {
  if (tool === "status") {
    return {
      outcome: "done",
      tool,
      value: { snapshot: { state: "active" }, display: { label: "realm active" } },
    };
  }
  if (tool === "retry") return { outcome: "done", tool, value: { state: "connecting" } };
  if (tool === "exec") {
    const argv = Array.isArray(args["argv"]) ? args["argv"].join(" ") : "shell";
    return {
      outcome: "done",
      tool,
      value: {
        exitCode: 0,
        stdout: argv === "pwd" ? "/workspace\n" : `ran ${argv}`,
        stderr: "",
        truncated: false,
      },
    };
  }
  if (tool === "read")
    return {
      outcome: "done",
      tool,
      value: { status: "found", content: [104, 105], sha256: "00", truncated: false },
    };
  if (tool === "write")
    return {
      outcome: "done",
      tool,
      value: { sha256: "0".repeat(64), bytes: String(args["content"] ?? "").length, warning: null },
    };
  if (tool === "list") return { outcome: "done", tool, value: { entries: [], truncated: false } };
  if (tool === "git")
    return {
      outcome: "done",
      tool,
      value: { op: args["op"] ?? "status", exitCode: 0, output: "", truncated: false },
    };
  return { outcome: "done", tool, value: {} };
}

interface HarnessOptions {
  env?: NodeJS.ProcessEnv;
  autoDiscover?: boolean;
  ttlSeconds?: number;
  hostContract?: RealmPluginOptions["hostContract"];
  probe?: () => Promise<{
    kind: "active" | "present" | "absent" | "unreachable";
    state?: "active";
    detail?: string;
  }>;
  discoverError?: unknown;
  onCall?: (
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<RealmSurfaceOutcome> | RealmSurfaceOutcome;
  transportBehaviour?: (base: RealmPluginTransport) => RealmPluginTransport;
}

function harness(options: HarnessOptions = {}) {
  let current = Date.parse("2026-12-20T00:00:00.000Z");
  const clock = {
    now: () => new Date(current),
    advance: (ms: number) => {
      current += ms;
    },
  };
  const events: PluginEventEnvelope[] = [];
  const receipts: PluginReceipt[] = [];
  const logs: { level: string; message: string; fields?: Record<string, unknown> }[] = [];
  const sink: PluginSink = {
    event: (event) => events.push(event),
    receipt: (receipt) => receipts.push(receipt),
  };
  const logger = {
    info: (message: string, fields?: Record<string, unknown>) =>
      logs.push({ level: "info", message, fields }),
    warn: (message: string, fields?: Record<string, unknown>) =>
      logs.push({ level: "warn", message, fields }),
  };
  const state = {
    catalogue: catalogue(),
    discoverCount: 0,
    callLog: [] as { tool: string; args: Record<string, unknown> }[],
    discoverError: options.discoverError as unknown,
  };
  const base: RealmPluginTransport = {
    async discover() {
      state.discoverCount += 1;
      if (state.discoverError !== undefined) throw state.discoverError;
      return state.catalogue;
    },
    async callRaw(tool, args) {
      state.callLog.push({ tool, args });
      if (options.onCall !== undefined) return await options.onCall(tool, args);
      return defaultOutcome(tool, args);
    },
  };
  const transport =
    options.transportBehaviour === undefined ? base : options.transportBehaviour(base);
  const plugin = createRealmPlugin({
    workspaceRoot: WORKSPACE,
    sink,
    logger,
    transport,
    autoDiscover: options.autoDiscover ?? false,
    statusProbe: options.probe ?? (async () => ({ kind: "active", state: "active" })),
    now: clock.now,
    ...(options.ttlSeconds === undefined ? {} : { ttlSeconds: options.ttlSeconds }),
    ...(options.hostContract === undefined ? {} : { hostContract: options.hostContract }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  return { plugin, transport, state, events, receipts, logs, clock };
}

let correlationSeq = 0;
function req(
  tool: string,
  args: Record<string, unknown> = {},
  extra: Partial<InvocationRequest> = {},
): InvocationRequest {
  correlationSeq += 1;
  return {
    correlation_id: `corr-${correlationSeq}`,
    idempotency_key: `idem-${correlationSeq}`,
    caller: { harness: "kanbanos", identity: "session-1" },
    tool,
    arguments: args,
    ...extra,
  };
}

describe("RealmPlugin registration, discovery and health", () => {
  it("F-8: omitting env resolves mode() from process.env (the transport default), not as unset", async () => {
    const savedRealm = process.env.KANBANOS_REALM;
    const savedRuntime = process.env.KANBANOS_RUNTIME_ENV;
    process.env.KANBANOS_REALM = "off";
    process.env.KANBANOS_RUNTIME_ENV = "development";
    try {
      const h = harness();
      await h.plugin.refresh();
      expect(h.plugin.mode()).toBe("off");
    } finally {
      if (savedRealm === undefined) delete process.env.KANBANOS_REALM;
      else process.env.KANBANOS_REALM = savedRealm;
      if (savedRuntime === undefined) delete process.env.KANBANOS_RUNTIME_ENV;
      else process.env.KANBANOS_RUNTIME_ENV = savedRuntime;
    }
  });

  it("F-8: mutating the caller's env after creation does not change mode() on refresh", async () => {
    const env: NodeJS.ProcessEnv = { KANBANOS_REALM: "on" };
    const h = harness({ env });
    await h.plugin.refresh();
    expect(h.plugin.mode()).toBe("on");
    env.KANBANOS_REALM = "off";
    env.KANBANOS_RUNTIME_ENV = "development";
    await h.plugin.refresh();
    expect(h.plugin.mode()).toBe("on");
  });

  it("F-6: mode() is defined for a DISABLED plugin and after close-before-probe, and omitted-env snapshot ignores later process.env mutation", async () => {
    const disabled = harness({
      autoDiscover: true,
      hostContract: { version: "2.0.0", supportedMajors: [2] },
    });
    expect(disabled.plugin.state().lifecycle).toBe("DISABLED");
    expect(disabled.plugin.mode()).toBe("read_only");
    const closedEarly = harness({ env: { KANBANOS_REALM: "on" } });
    await closedEarly.plugin.close();
    expect(closedEarly.plugin.mode()).toBe("read_only");
    const saved = process.env.KANBANOS_REALM;
    const savedRuntime = process.env.KANBANOS_RUNTIME_ENV;
    process.env.KANBANOS_REALM = "on";
    try {
      const omitted = harness();
      process.env.KANBANOS_REALM = "off";
      process.env.KANBANOS_RUNTIME_ENV = "development";
      await omitted.plugin.refresh();
      expect(omitted.plugin.mode()).toBe("on");
    } finally {
      if (saved === undefined) delete process.env.KANBANOS_REALM;
      else process.env.KANBANOS_REALM = saved;
      if (savedRuntime === undefined) delete process.env.KANBANOS_RUNTIME_ENV;
      else process.env.KANBANOS_RUNTIME_ENV = savedRuntime;
    }
  });

  it("registers synchronously, refuses invocations while discovery is pending, then discovers and records fingerprint", async () => {
    const h = harness();
    expect(h.plugin.state()).toMatchObject({ lifecycle: "REGISTERED", health: "REGISTERED" });
    const pending = await h.plugin.invoke(req("status"));
    expect(pending).toMatchObject({
      outcome: "refused",
      code: "SURFACE_UNREACHABLE",
      detail: "discovery pending",
    });
    expect(h.state.discoverCount).toBe(0);

    await h.plugin.refresh();
    const state = h.plugin.state();
    expect(state.health).toBe("READY");
    expect(state.fingerprint).toBe(computeCatalogueFingerprint(catalogue()));
    const record = h.plugin.record();
    expect(record.discovered_at).not.toBeNull();
    expect(record.invocable).toEqual(["exec", "git", "list", "read", "retry", "status", "write"]);
    expect(record.blocked_discovered).toEqual(["edit", "run_code"]);
    expect(record.unpinned_discovered).toEqual(["mystery_tool"]);
    expect(record.missing_pinned).toEqual([]);
    expect(record.catalogue?.tools).toHaveLength(TOOLS.length);
    expect(h.events.map((event) => event.class)).toContain("health.changed");
    expect(h.events.find((event) => event.class === "health.changed")?.payload).toMatchObject({
      state: "READY",
      fingerprint: state.fingerprint,
    });
    expect(
      h.events.some(
        (event) =>
          event.class === "lifecycle.attempt" &&
          event.payload["type"] === "DISCOVERY" &&
          event.payload["outcome"] === "ok",
      ),
    ).toBe(true);
  });

  it("derives health: probe unreachable → SURFACE_DOWN; SCHEMA_INVALID boot → SESSION_REQUIRED with verbatim code", async () => {
    const down = harness({
      autoDiscover: true,
      probe: async () => ({ kind: "unreachable", detail: "ENOENT realm" }),
    });
    await down.plugin.ready;
    expect(down.plugin.health().health).toBe("SURFACE_DOWN");
    const downInvoke = await down.plugin.invoke(req("status"));
    expect(downInvoke).toMatchObject({ outcome: "refused", code: "SURFACE_UNREACHABLE" });
    await down.plugin.close();

    const binding = harness({
      autoDiscover: true,
      discoverError: new RealmTransportError({
        kind: "binding",
        code: "SCHEMA_INVALID",
        detail: "SCHEMA_INVALID: The input does not match its published schema.",
      }),
    });
    await binding.plugin.ready;
    expect(binding.plugin.health().health).toBe("SESSION_REQUIRED");
    expect(binding.plugin.health().reason).toContain("SCHEMA_INVALID");
    const inv = await binding.plugin.invoke(req("status"));
    expect(inv).toMatchObject({ outcome: "refused", code: "BINDING_REQUIRED" });
    if (inv.outcome === "refused") expect(inv.detail).toContain("SCHEMA_INVALID");
    expect(binding.state.callLog).toHaveLength(0);
    await binding.plugin.close();
  });

  it("disables on version mismatch, naming both sides' versions, and refuses with VERSION_MISMATCH", async () => {
    const h = harness({
      autoDiscover: true,
      hostContract: { version: "2.0.0", supportedMajors: [2] },
    });
    expect(h.plugin.state()).toMatchObject({ lifecycle: "DISABLED", health: "DISABLED" });
    const inv = await h.plugin.invoke(req("status"));
    expect(inv).toMatchObject({ outcome: "refused", code: "VERSION_MISMATCH" });
    expect(h.state.discoverCount).toBe(0);
    const record = h.plugin.record();
    expect(record.contract.negotiated).toBe(false);
    expect(record.contract.reason).toContain("^1.0.0");
    expect(record.contract.reason).toContain("2.0.0");
    const event = h.events.find(
      (entry) =>
        entry.class === "lifecycle.attempt" && entry.payload["type"] === "VERSION_NEGOTIATION",
    );
    expect(event?.payload).toMatchObject({
      code: "VERSION_MISMATCH",
      host_version: "2.0.0",
      host_supported_majors: [2],
      manifest_contract_version_range: "^1.0.0",
    });
  });

  it("never blocks registration on background discovery", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness({
      autoDiscover: true,
      transportBehaviour: (base) => ({
        discover: async () => {
          await gate;
          return await base.discover();
        },
        callRaw: base.callRaw,
      }),
    });
    expect(h.plugin.state().health).toBe("REGISTERED");
    release();
    await h.plugin.ready;
    expect(h.plugin.health().health).toBe("READY");
    await h.plugin.close();
  });

  it("records disable attempts as lifecycle.attempt events without changing plugin lifecycle", async () => {
    const h = harness();
    await h.plugin.refresh();
    h.plugin.recordDisableAttempt("env:KANBANOS_DISABLE_REALM");
    const event = h.events.find(
      (entry) => entry.class === "lifecycle.attempt" && entry.payload["type"] === "DISABLE_ATTEMPT",
    );
    expect(event?.payload).toMatchObject({
      source: "env:KANBANOS_DISABLE_REALM",
      honored_by_plugin: false,
    });
    expect(h.plugin.state()).toMatchObject({ lifecycle: "REGISTERED", health: "READY" });
    expect(h.plugin.record().disable_attempts).toHaveLength(1);
  });
});

describe("RealmPlugin invocation envelope, receipts, events, gates", () => {
  it("invokes each admitted tool, writes full receipts, and emits invocation.receipt events", async () => {
    const h = harness();
    await h.plugin.refresh();
    const calls: [string, Record<string, unknown>][] = [
      ["status", {}],
      ["retry", {}],
      ["exec", { argv: ["pwd"] }],
      ["read", { path: "a.txt" }],
      ["write", { path: "a.txt", content: "hello" }],
      ["list", { path: ".", depth: 1 }],
      ["git", { op: "status" }],
    ];
    for (const [tool, args] of calls) {
      const result = await h.plugin.invoke(req(tool, args));
      expect(result.outcome, tool).toBe("ok");
      expect(Object.keys(result.receipt).sort()).toEqual([
        "caller",
        "correlation_id",
        "detail",
        "duration_ms",
        "error_code",
        "outcome",
        "plugin_id",
        "tool",
      ]);
      expect(result.receipt).toMatchObject({
        plugin_id: "realm",
        tool,
        outcome: "ok",
        error_code: null,
        detail: null,
      });
      expect(result.receipt.caller).toEqual({ harness: "kanbanos", identity: "session-1" });
      expect(typeof result.receipt.duration_ms).toBe("number");
    }
    const readCall = h.state.callLog.find((entry) => entry.tool === "read");
    expect(readCall?.args).toEqual({ path: "a.txt", maxBytes: 1048576 });
    const listCall = h.state.callLog.find((entry) => entry.tool === "list");
    expect(listCall?.args).toEqual({ path: ".", depth: 1 });
    const execDone = await h.plugin.invoke(req("exec", { argv: ["pwd"] }));
    if (execDone.outcome === "ok") {
      expect(execDone.value).toMatchObject({ exitCode: 0, stdout: "/workspace\n" });
    }
    expect(h.receipts).toHaveLength(calls.length + 1);
    expect(h.events.filter((event) => event.class === "invocation.receipt")).toHaveLength(
      calls.length + 1,
    );
  });

  it("refuses blocked edit before any surface call and surfaces it as a security event", async () => {
    const h = harness();
    await h.plugin.refresh();
    const result = await h.plugin.invoke(req("edit", { path: "a.txt", find: "a", replace: "b" }));
    expect(result).toMatchObject({ outcome: "refused", code: "BLOCKED_SURFACE_ATTEMPT" });
    expect(h.state.callLog).toHaveLength(0);
    const security = h.logs.find(
      (entry) =>
        entry.level === "warn" &&
        entry.fields?.["event"] === "kanbanos.plugin.security.blocked_surface_attempt",
    );
    expect(security).toBeDefined();
    expect(result.receipt.error_code).toBe("BLOCKED_SURFACE_ATTEMPT");
  });

  it("refuses discovered-but-unpinned tools (C-03)", async () => {
    const h = harness();
    await h.plugin.refresh();
    const result = await h.plugin.invoke(req("mystery_tool", {}));
    expect(result).toMatchObject({ outcome: "refused", code: "BLOCKED_SURFACE_ATTEMPT" });
    if (result.outcome === "refused") expect(result.detail).toContain("not pinned");
    expect(h.state.callLog).toHaveLength(0);
  });

  it("validates arguments before dispatch (exec forms, paths, sha, git per-op)", async () => {
    const h = harness();
    await h.plugin.refresh();
    const bad: [string, Record<string, unknown>][] = [
      ["exec", { argv: ["x"], shell: true, script: "echo" }],
      ["exec", { argv: [] }],
      ["exec", {}],
      ["read", { path: "/etc/passwd" }],
      ["read", { path: "../secret" }],
      ["write", { path: "a.txt", content: "x", ifMatchSha256: "ABC" }],
      ["list", { path: "a", depth: -1 }],
      ["git", { op: "commit" }],
      ["git", { op: "branch_delete", name: "x" }],
      ["git", { op: "status", name: "x" }],
      ["status", { unexpected: true }],
    ];
    for (const [tool, args] of bad) {
      const result = await h.plugin.invoke(req(tool, args));
      expect(result.outcome, `${tool} ${JSON.stringify(args)}`).toBe("refused");
      if (result.outcome === "refused") expect(result.code).toBe("GATE_REFUSAL");
    }
    expect(h.state.callLog).toHaveLength(0);
  });

  it("maps surface refusals to exactly one §9 code with verbatim codes in detail (C-08/C-10)", async () => {
    const h = harness({
      onCall: (tool, args) => {
        if (tool === "read" && args["path"] === ".env") {
          return {
            outcome: "refused",
            tool,
            code: "CREDENTIAL_PATH_DENIED",
            retryable: false,
            reason: "credential path denied",
          };
        }
        if (tool === "exec" && args["shell"] === true) {
          return {
            outcome: "refused",
            tool,
            code: "SHELL_NOT_ALLOWED",
            retryable: false,
            reason: "shell form disabled by policy",
          };
        }
        if (
          tool === "status" &&
          (args as Record<string, unknown>)["op"] === undefined &&
          h.state.callLog.length > 20
        ) {
          return {
            outcome: "refused",
            tool,
            code: "REALM_NOT_ACTIVE",
            retryable: true,
            reason: "not active",
          };
        }
        return { outcome: "done", tool, value: { ok: true } };
      },
    });
    await h.plugin.refresh();
    const denied = await h.plugin.invoke(req("read", { path: ".env" }));
    expect(denied).toMatchObject({ outcome: "refused", code: "GATE_REFUSAL" });
    if (denied.outcome === "refused") expect(denied.detail).toContain("CREDENTIAL_PATH_DENIED");
    expect(h.plugin.health().health).toBe("READY");

    const shell = await h.plugin.invoke(req("exec", { shell: true, script: "echo hi" }));
    expect(shell).toMatchObject({ outcome: "refused", code: "GATE_REFUSAL" });
    if (shell.outcome === "refused") expect(shell.detail).toContain("SHELL_NOT_ALLOWED");

    for (const receipt of h.receipts) {
      if (receipt.outcome === "refused") {
        expect(PLUGIN_ERROR_CODES).toContain(receipt.error_code);
      }
    }
  });

  it("maps REALM_NOT_ACTIVE after settle to BINDING_REQUIRED/SESSION_REQUIRED and then refuses health-gated", async () => {
    const h = harness({
      onCall: (tool) => ({
        outcome: "refused",
        tool,
        code: "REALM_NOT_ACTIVE",
        retryable: true,
        reason: "not active",
      }),
    });
    await h.plugin.refresh();
    const first = await h.plugin.invoke(req("status", {}));
    expect(first).toMatchObject({ outcome: "refused", code: "BINDING_REQUIRED" });
    if (first.outcome === "refused") expect(first.detail).toContain("REALM_NOT_ACTIVE");
    expect(h.plugin.health().health).toBe("SESSION_REQUIRED");
    const callsBefore = h.state.callLog.length;
    const second = await h.plugin.invoke(req("status", {}));
    expect(second).toMatchObject({ outcome: "refused", code: "BINDING_REQUIRED" });
    expect(h.state.callLog.length).toBe(callsBefore);
  });

  it("maps malformed and parked outcomes to MALFORMED_RESULT and preserves degraded markers (C-12)", async () => {
    const malformed = harness({
      onCall: (tool) => ({ outcome: "malformed", tool, detail: "bad payload" }),
    });
    await malformed.plugin.refresh();
    expect(await malformed.plugin.invoke(req("status", {}))).toMatchObject({
      outcome: "refused",
      code: "MALFORMED_RESULT",
    });

    const parked = harness({
      onCall: (tool) => ({ outcome: "parked", tool, detail: "awaiting human" }),
    });
    await parked.plugin.refresh();
    expect(await parked.plugin.invoke(req("status", {}))).toMatchObject({
      outcome: "refused",
      code: "MALFORMED_RESULT",
    });

    const degraded = harness({
      onCall: (tool) => ({
        outcome: "done",
        tool,
        value: { snapshot: { state: "active" }, degraded: true, marker: "keep" },
      }),
    });
    await degraded.plugin.refresh();
    const result = await degraded.plugin.invoke(req("status", {}));
    expect(result.outcome).toBe("ok");
    if (result.outcome === "ok") {
      expect(result.value).toEqual({
        snapshot: { state: "active" },
        degraded: true,
        marker: "keep",
      });
    }

    const nonObject = harness({
      onCall: (tool) => ({ outcome: "done", tool, value: "not-an-object" }),
    });
    await nonObject.plugin.refresh();
    expect(await nonObject.plugin.invoke(req("read", { path: "a.txt" }))).toMatchObject({
      outcome: "refused",
      code: "MALFORMED_RESULT",
    });
  });

  it("induces capability drift on TTL-expired invoke: triggering call CAPABILITY_DRIFT, drift event, next call on new set (C-05)", async () => {
    const h = harness({ ttlSeconds: 1 });
    await h.plugin.refresh();
    const oldFingerprint = h.plugin.record().fingerprint;
    h.clock.advance(2000);
    h.state.catalogue = catalogue("0.18.52", [
      ...TOOLS.filter((tool) => tool.name !== "list"),
      { name: "new_tool", inputSchema: { type: "object", properties: {} } },
    ]);
    const denied = await h.plugin.invoke(req("exec", { argv: ["pwd"] }));
    expect(denied).toMatchObject({ outcome: "refused", code: "CAPABILITY_DRIFT" });
    const drift = h.events.find((event) => event.class === "capability.drift");
    expect(drift?.payload).toMatchObject({
      old_fingerprint: oldFingerprint,
      added_tools: ["new_tool"],
      dropped_tools: ["list"],
    });
    const newFingerprint = h.plugin.record().fingerprint;
    expect(newFingerprint).not.toBe(oldFingerprint);
    expect(newFingerprint).toBe(computeCatalogueFingerprint(h.state.catalogue));

    const next = await h.plugin.invoke(req("exec", { argv: ["pwd"] }));
    expect(next.outcome).toBe("ok");
    const dropped = await h.plugin.invoke(req("list", { path: "." }));
    expect(dropped).toMatchObject({ outcome: "refused", code: "BLOCKED_SURFACE_ATTEMPT" });
    if (dropped.outcome === "refused") expect(dropped.detail).toContain("dropped");
  });

  it("records drift on refresh without refusing, and bumps the version into the fingerprint", async () => {
    const h = harness();
    await h.plugin.refresh();
    h.state.catalogue = catalogue("0.18.52");
    await h.plugin.refresh();
    expect(h.plugin.health().health).toBe("READY");
    expect(h.events.filter((event) => event.class === "capability.drift")).toHaveLength(1);
    expect(h.plugin.record().catalogue?.version).toBe("0.18.52");
  });

  it("never forwards caller identity to the surface and never writes secrets to receipts/events (C-11/C-16)", async () => {
    const h = harness();
    await h.plugin.refresh();
    const result = await h.plugin.invoke(
      req(
        "write",
        { path: "a.txt", content: "sk-1234567890abcdefghijklmnop" },
        { caller: { harness: "kanbanos", identity: "identity-marker-XYZ" } },
      ),
    );
    expect(result.outcome).toBe("ok");
    const writeCall = h.state.callLog.find((entry) => entry.tool === "write");
    expect(writeCall?.args).toEqual({ path: "a.txt", content: "sk-1234567890abcdefghijklmnop" });
    const surfacePayload = JSON.stringify(h.state.callLog);
    expect(surfacePayload).not.toContain("identity-marker-XYZ");
    const records = JSON.stringify({ receipts: h.receipts, events: h.events });
    expect(JSON.stringify(h.receipts.at(-1)?.caller)).toContain("identity-marker-XYZ");
    expect(records).not.toContain("sk-1234567890abcdefghijklmnop");
    expect(records).not.toMatch(
      /sk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{12,}|Bearer [A-Za-z0-9._-]{10,}/,
    );
  });

  it("validates the envelope: invalid request GATE_REFUSAL, plugin_id mismatch, contract_version mismatch", async () => {
    const h = harness();
    await h.plugin.refresh();
    const invalid = await h.plugin.invoke({ tool: "status" } as unknown as InvocationRequest);
    expect(invalid).toMatchObject({ outcome: "refused", code: "GATE_REFUSAL" });
    const wrongPlugin = await h.plugin.invoke(req("status", {}, { plugin_id: "core" }));
    expect(wrongPlugin).toMatchObject({ outcome: "refused", code: "GATE_REFUSAL" });
    const wrongVersion = await h.plugin.invoke(req("status", {}, { contract_version: "2.0.0" }));
    expect(wrongVersion).toMatchObject({ outcome: "refused", code: "VERSION_MISMATCH" });
    expect(h.state.callLog).toHaveLength(0);
  });
});

describe("RealmPlugin + real HeldRealmMcpTransport over the fake MCP fixture", () => {
  it("negative path: no session → SCHEMA_INVALID → SESSION_REQUIRED, one labelled spawn, BINDING_REQUIRED receipt with verbatim code", async () => {
    const events: PluginEventEnvelope[] = [];
    const receipts: PluginReceipt[] = [];
    const plugin = createRealmPlugin({
      workspaceRoot: WORKSPACE,
      realmCliPath: fixture,
      nodeCommand: process.execPath,
      env: { ...process.env, FAKE_REALM_BOOT_FAIL: "SCHEMA_INVALID" } as NodeJS.ProcessEnv,
      statusProbe: async () => ({ kind: "active", state: "active", detail: "container running" }),
      settleTimeoutMs: 200,
      pollIntervalMs: 5,
      sink: { event: (event) => events.push(event), receipt: (receipt) => receipts.push(receipt) },
    });
    try {
      await plugin.ready;
      expect(plugin.health().health).toBe("SESSION_REQUIRED");
      expect(plugin.health().reason).toContain("SCHEMA_INVALID");
      const inv = await plugin.invoke(req("status", {}));
      expect(inv).toMatchObject({ outcome: "refused", code: "BINDING_REQUIRED" });
      if (inv.outcome === "refused") expect(inv.detail).toContain("SCHEMA_INVALID");
      const spawns = plugin.record().spawns;
      expect(spawns).toHaveLength(1);
      expect(spawns[0]?.args).toEqual([
        fixture,
        "mcp",
        "--workspace",
        WORKSPACE,
        "--host",
        "muse-ssh",
      ]);
      expect(plugin.record().spawns).toHaveLength(1);
      expect(
        events.some(
          (event) =>
            event.class === "health.changed" && event.payload["state"] === "SESSION_REQUIRED",
        ),
      ).toBe(true);
      expect(receipts.at(-1)).toMatchObject({ error_code: "BINDING_REQUIRED", outcome: "refused" });
    } finally {
      await plugin.close();
    }
  });

  it("induces drift through the real transport/discovery path with a changing fixture catalogue", async () => {
    const dir = tempDir();
    const driftFile = join(dir, "drift.json");
    writeFileSync(driftFile, JSON.stringify({ serverVersion: "0.18.51", tools: TOOLS }));
    let current = Date.parse("2026-12-20T00:00:00.000Z");
    const events: PluginEventEnvelope[] = [];
    const plugin = createRealmPlugin({
      workspaceRoot: WORKSPACE,
      realmCliPath: fixture,
      nodeCommand: process.execPath,
      env: { ...process.env, FAKE_REALM_DRIFT_FILE: driftFile } as NodeJS.ProcessEnv,
      statusProbe: async () => ({ kind: "active", state: "active", detail: "container running" }),
      settleTimeoutMs: 1000,
      pollIntervalMs: 5,
      ttlSeconds: 1,
      now: () => new Date(current),
      sink: { event: (event) => events.push(event) },
    });
    try {
      await plugin.ready;
      expect(plugin.health().health).toBe("READY");
      const oldFingerprint = plugin.record().fingerprint;
      current += 5_000;
      writeFileSync(
        driftFile,
        JSON.stringify({
          serverVersion: "0.18.52",
          tools: [
            ...TOOLS.filter((tool) => tool.name !== "list"),
            { name: "new_tool", inputSchema: { type: "object", properties: {} } },
          ],
        }),
      );
      const triggering = await plugin.invoke(req("exec", { argv: ["pwd"] }));
      expect(triggering).toMatchObject({ outcome: "refused", code: "CAPABILITY_DRIFT" });
      const drift = events.find((event) => event.class === "capability.drift");
      expect(drift?.payload).toMatchObject({
        old_fingerprint: oldFingerprint,
        added_tools: ["new_tool"],
        dropped_tools: ["list"],
        old_version: "0.18.51",
      });
      const record = plugin.record();
      expect(record.fingerprint).not.toBe(oldFingerprint);
      expect(record.catalogue?.tools.map((tool) => tool.name)).toContain("new_tool");
      const next = await plugin.invoke(req("exec", { argv: ["pwd"] }));
      expect(next.outcome).toBe("ok");
    } finally {
      await plugin.close();
    }
  });

  it("positive path over the fixture: READY, blocked edit not dispatched, receipts/events complete, spawns labelled", async () => {
    const logFile = join(tempDir(), "log.ndjson");
    const events: PluginEventEnvelope[] = [];
    const receipts: PluginReceipt[] = [];
    const plugin = createRealmPlugin({
      workspaceRoot: WORKSPACE,
      realmCliPath: fixture,
      nodeCommand: process.execPath,
      env: {
        ...process.env,
        FAKE_REALM_STATUS_REFUSALS: "1",
        FAKE_REALM_LOG: logFile,
      } as NodeJS.ProcessEnv,
      statusProbe: async () => ({ kind: "active", state: "active", detail: "container running" }),
      settleTimeoutMs: 1000,
      pollIntervalMs: 5,
      sink: { event: (event) => events.push(event), receipt: (receipt) => receipts.push(receipt) },
    });
    try {
      await plugin.ready;
      expect(plugin.health().health).toBe("READY");
      const record = plugin.record();
      expect(record.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(record.invocable).toEqual(["exec", "git", "list", "read", "retry", "status", "write"]);
      expect(record.blocked_discovered).toEqual(["edit", "run_code"]);
      expect(record.unpinned_discovered).toEqual(["mystery_tool"]);

      const blocked = await plugin.invoke(req("edit", { path: "a.txt", find: "a", replace: "b" }));
      expect(blocked).toMatchObject({ outcome: "refused", code: "BLOCKED_SURFACE_ATTEMPT" });
      const status = await plugin.invoke(req("status", {}));
      expect(status.outcome).toBe("ok");
      const exec = await plugin.invoke(req("exec", { argv: ["pwd"] }));
      expect(exec.outcome).toBe("ok");
      if (exec.outcome === "ok")
        expect(exec.value).toMatchObject({ stdout: "/workspace\n", exitCode: 0 });
      const write = await plugin.invoke(
        req("write", { path: "ur8-proof-test.txt", content: "proof" }),
      );
      expect(write.outcome).toBe("ok");
      const read = await plugin.invoke(req("read", { path: "ur8-proof-test.txt" }));
      expect(read.outcome).toBe("ok");

      const lines = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.some((entry) => entry["kind"] === "tool_call" && entry["name"] === "edit")).toBe(
        false,
      );
      expect(lines.filter((entry) => entry["kind"] === "spawn")).toHaveLength(1);
      expect(lines.find((entry) => entry["kind"] === "spawn")?.["argv"]).toEqual([
        "mcp",
        "--workspace",
        WORKSPACE,
        "--host",
        "muse-ssh",
      ]);
      expect(receipts.length).toBeGreaterThanOrEqual(5);
      expect(events.filter((event) => event.class === "invocation.receipt").length).toBe(
        receipts.length,
      );
    } finally {
      await plugin.close();
    }
  });
});

describe("manifest file", () => {
  it("is valid and includes the required §3.2 fields", () => {
    const manifest = JSON.parse(readFileSync(defaultRealmManifestPath(), "utf8")) as unknown;
    const result = validatePluginManifest(manifest);
    expect(result.ok).toBe(true);
  });
});

void HeldRealmMcpTransport;
