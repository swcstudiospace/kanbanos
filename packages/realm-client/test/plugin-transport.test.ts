import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  HeldRealmMcpTransport,
  RealmTransportError,
  resolveRealmCliCommand,
} from "../src/plugin/index.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-realm-mcp.mjs", import.meta.url));
const WORKSPACE = "/root/src/repos/kanbanos";
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "realm-plugin-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeTransport(
  extraEnv: Record<string, string> = {},
  options: { settleTimeoutMs?: number } = {},
) {
  return new HeldRealmMcpTransport({
    workspaceRoot: WORKSPACE,
    hostLabel: "muse-ssh",
    realmCliPath: fixture,
    nodeCommand: process.execPath,
    env: { ...process.env, ...extraEnv } as NodeJS.ProcessEnv,
    settleTimeoutMs: options.settleTimeoutMs ?? 2000,
    pollIntervalMs: 5,
    initializeTimeoutMs: 3000,
    requestTimeoutMs: 3000,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("HeldRealmMcpTransport (§5.2–§5.5, unit fake MCP server)", () => {
  it("boots labelled, polls status until settled, discovers tools/list, and maps tool calls", async () => {
    const logFile = join(tempDir(), "log.ndjson");
    const transport = makeTransport({
      FAKE_REALM_STATUS_REFUSALS: "2",
      FAKE_REALM_LOG: logFile,
    });
    try {
      const catalogue = await transport.discover();
      expect(catalogue.name).toBe("agent-realm");
      expect(catalogue.version).toBe("0.18.51");
      expect(catalogue.tools.map((tool) => tool.name)).toContain("git");
      expect(transport.isHeld()).toBe(true);

      const done = await transport.call({ tool: "exec", input: { argv: ["pwd"] } });
      expect(done.outcome).toBe("done");
      if (done.outcome === "done") {
        expect(done.value).toMatchObject({ exitCode: 0, stdout: "/workspace\n" });
      }

      const denied = await transport.call({
        tool: "read",
        input: { path: ".env", maxBytes: 1024 },
      });
      expect(denied).toMatchObject({ outcome: "refused", code: "CREDENTIAL_PATH_DENIED" });

      const shell = await transport.call({
        tool: "exec",
        input: { shell: true, script: "echo hi" },
      });
      expect(shell).toMatchObject({ outcome: "refused", code: "SHELL_NOT_ALLOWED" });

      const lines = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const spawnEntry = lines.find((entry) => entry["kind"] === "spawn");
      expect(spawnEntry?.["argv"]).toEqual(["mcp", "--workspace", WORKSPACE, "--host", "muse-ssh"]);
      const statusCalls = lines.filter(
        (entry) => entry["kind"] === "tool_call" && entry["name"] === "status",
      );
      expect(statusCalls).toHaveLength(3);
      expect(lines.filter((entry) => entry["method"] === "tools/list")).toHaveLength(1);
    } finally {
      await transport.close();
    }
  });

  it("fails binding on SCHEMA_INVALID / POLICY_DENIED at boot with the verbatim stderr", async () => {
    for (const code of ["SCHEMA_INVALID", "POLICY_DENIED"] as const) {
      const transport = makeTransport({ FAKE_REALM_BOOT_FAIL: code });
      await expect(transport.discover()).rejects.toMatchObject({
        kind: "binding",
        code,
      });
      try {
        await transport.discover();
      } catch (error) {
        expect(error).toBeInstanceOf(RealmTransportError);
        if (error instanceof RealmTransportError) expect(error.detail).toContain(code);
      }
      await transport.close();
    }
  });

  it("fails unreachable on spawn failure and idle settle", async () => {
    const missing = new HeldRealmMcpTransport({
      workspaceRoot: WORKSPACE,
      hostLabel: "muse-ssh",
      realmCommand: "/nonexistent/realm-cli-that-does-not-exist",
      settleTimeoutMs: 200,
      pollIntervalMs: 5,
    });
    await expect(missing.discover()).rejects.toMatchObject({
      kind: "unreachable",
      code: "SPAWN_FAILED",
    });
    await missing.close();

    const stuck = makeTransport({ FAKE_REALM_STATUS_REFUSALS: "100000" }, { settleTimeoutMs: 60 });
    try {
      await expect(stuck.discover()).rejects.toMatchObject({
        kind: "unreachable",
        code: "SETTLE_TIMEOUT",
      });
    } finally {
      await stuck.close();
    }
  });

  it("reports an ambiguous transport death mid-call and malformed/parked outcomes as refusals", async () => {
    const dying = makeTransport({ FAKE_REALM_DIE_ON_TOOL: "write" });
    try {
      await dying.discover();
      await expect(
        dying.call({ tool: "write", input: { path: "a.txt", content: "x" } }),
      ).rejects.toMatchObject({ kind: "ambiguous", code: "TRANSPORT_DIED" });
    } finally {
      await dying.close();
    }

    const malformed = makeTransport({ FAKE_REALM_MALFORMED_TOOL: "read" });
    try {
      await malformed.discover();
      const outcome = await malformed.call({
        tool: "read",
        input: { path: "a.txt", maxBytes: 10 },
      });
      expect(outcome).toMatchObject({ outcome: "refused", code: "malformed_tool_result" });
    } finally {
      await malformed.close();
    }

    const parked = makeTransport({ FAKE_REALM_PARKED_TOOL: "read" });
    try {
      await parked.discover();
      const outcome = await parked.call({ tool: "read", input: { path: "a.txt", maxBytes: 10 } });
      expect(outcome).toMatchObject({ outcome: "refused", code: "malformed_tool_result" });
    } finally {
      await parked.close();
    }
  });

  it("records every spawn and never spawns unlabelled or one-shot", async () => {
    const transport = makeTransport();
    try {
      await transport.discover();
      const spawns = transport.spawnLog();
      expect(spawns).toHaveLength(1);
      expect(spawns[0]?.args).toContain("--host");
      expect(spawns[0]?.args).toContain("muse-ssh");
      expect(spawns[0]?.host_label).toBe("muse-ssh");
    } finally {
      await transport.close();
    }
  });
});

describe("resolveRealmCliCommand", () => {
  it("prefers explicit path, then command, then pinned dist, then PATH realm", () => {
    expect(
      resolveRealmCliCommand({ realmCliPath: "/x/main.js", nodeCommand: "node" }),
    ).toMatchObject({
      command: "node",
      argsPrefix: ["/x/main.js"],
      source: "explicit-path",
    });
    expect(resolveRealmCliCommand({ realmCommand: "realm" })).toMatchObject({
      command: "realm",
      argsPrefix: [],
      source: "explicit-command",
    });
    const repoRoot = tempDir();
    const pinned = join(repoRoot, "connectors", "realm", "dist", "src", "cli", "main.js");
    mkdirSync(join(repoRoot, "connectors", "realm", "dist", "src", "cli"), { recursive: true });
    writeFileSync(pinned, "// pinned cli");
    expect(resolveRealmCliCommand({ repoRoot, nodeCommand: "node" })).toMatchObject({
      command: "node",
      argsPrefix: [pinned],
      source: "pinned-dist",
    });
    const emptyRoot = tempDir();
    expect(resolveRealmCliCommand({ repoRoot: emptyRoot })).toMatchObject({
      command: "realm",
      argsPrefix: [],
      source: "path",
    });
  });
});
