import { describe, expect, it } from "vitest";

import { RealmCliClient, parseDaemonStatusJson } from "../src/client.js";
import type { Exec, ExecResult } from "../src/exec.js";
import { RealmRefusal } from "../src/errors.js";

const statusJson = JSON.stringify({
  snapshot: { state: "active", reason: "ok", lastTransitionAt: "2026-12-17T00:00:00.000Z" },
  display: { label: "active", reason: "ok", lastTransitionAt: "2026-12-17T00:00:00.000Z" },
  mode: "fail-closed",
  sessionId: "abc123",
  boundRoot: "/repo/app.kanbanos-worktrees/s1",
});

function execReturning(result: ExecResult): Exec {
  return async () => result;
}

describe("parseDaemonStatusJson", () => {
  it("parses a well-formed daemon status value", () => {
    const status = parseDaemonStatusJson(statusJson);
    expect(status?.state).toBe("active");
    expect(status?.mode).toBe("fail-closed");
    expect(status?.sessionId).toBe("abc123");
  });

  it("returns undefined for malformed or unknown-state payloads instead of guessing", () => {
    expect(parseDaemonStatusJson("not json")).toBeUndefined();
    expect(
      parseDaemonStatusJson(
        JSON.stringify({
          snapshot: { state: "weird", reason: "x", lastTransitionAt: "t" },
          display: { label: "x" },
          mode: "fail-closed",
        }),
      ),
    ).toBeUndefined();
    expect(
      parseDaemonStatusJson(
        JSON.stringify({
          snapshot: { state: "active", reason: "x", lastTransitionAt: "t" },
          display: { label: "x" },
          mode: "permissive",
        }),
      ),
    ).toBeUndefined();
  });
});

describe("RealmCliClient lifecycle over the injected exec", () => {
  it("status() parses the CLI's JSON status", async () => {
    const client = new RealmCliClient({
      repoRoot: "/repo",
      exec: execReturning({ code: 0, stdout: `${statusJson}\n`, stderr: "" }),
    });
    const status = await client.status("/repo/app.kanbanos-worktrees/s1");
    expect(status.state).toBe("active");
    expect(status.daemonAbsent).toBeUndefined();
  });

  it("status() maps the CLI's local 'disconnected' report to an absent daemon", async () => {
    const client = new RealmCliClient({
      repoRoot: "/repo",
      exec: execReturning({
        code: 0,
        stdout: "disconnected\n",
        stderr: "realm status: daemon absent",
      }),
    });
    const status = await client.status("/repo/app.kanbanos-worktrees/s1");
    expect(status.state).toBe("unbound");
    expect(status.daemonAbsent).toBe(true);
  });

  it("status() refuses typed when the CLI cannot be started", async () => {
    const client = new RealmCliClient({
      repoRoot: "/repo",
      exec: execReturning({ code: null, stdout: "", stderr: "" }),
    });
    await expect(client.status("/repo/app.kanbanos-worktrees/s1")).rejects.toMatchObject({
      name: "RealmRefusal",
      code: "realm_unavailable",
    });
  });

  it("up() returns the status when the daemon settles active", async () => {
    const client = new RealmCliClient({
      repoRoot: "/repo",
      exec: execReturning({ code: 0, stdout: `${statusJson}\n`, stderr: "" }),
    });
    await expect(client.up("/repo/app.kanbanos-worktrees/s1")).resolves.toMatchObject({
      state: "active",
    });
  });

  it("up() refuses typed with the upstream catalogue code when the daemon refuses", async () => {
    const client = new RealmCliClient({
      repoRoot: "/repo",
      exec: execReturning({
        code: 1,
        stdout: `${statusJson}\n`,
        stderr: "LOCK_CONFLICT: tree already bound\n",
      }),
    });
    const error = await client.up("/repo/app.kanbanos-worktrees/s1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RealmRefusal);
    expect(error).toMatchObject({ code: "realm_not_active", upstreamCode: "LOCK_CONFLICT" });
  });

  it("invokes the pinned CLI under connectors/realm with --workspace and no shell", async () => {
    const calls: { command: string; args: readonly string[] }[] = [];
    const exec: Exec = async (command, args) => {
      calls.push({ command, args });
      return { code: 0, stdout: `${statusJson}\n`, stderr: "" };
    };
    const client = new RealmCliClient({ repoRoot: "/repo", exec });
    await client.status("/wt");
    expect(calls).toEqual([
      {
        command: "node",
        args: ["/repo/connectors/realm/dist/src/cli/main.js", "status", "--workspace", "/wt"],
      },
    ]);
  });
});

describe("RealmCliClient tool dispatch", () => {
  it("refuses typed when no tool transport was injected (never fakes a result)", async () => {
    const client = new RealmCliClient({
      repoRoot: "/repo",
      exec: execReturning({ code: 0, stdout: "", stderr: "" }),
    });
    await expect(
      client.callTool({ tool: "read", input: { path: "a.txt", maxBytes: 10 } }),
    ).rejects.toMatchObject({
      name: "RealmRefusal",
      code: "tool_transport_unavailable",
    });
  });

  it("delegates to the injected transport and returns refusals as values", async () => {
    const client = new RealmCliClient({
      repoRoot: "/repo",
      exec: execReturning({ code: 0, stdout: "", stderr: "" }),
      toolCaller: {
        call: async () => ({
          outcome: "refused",
          tool: "exec",
          code: "REALM_NOT_ACTIVE",
          retryable: true,
        }),
      },
    });
    await expect(client.callTool({ tool: "exec", input: { argv: ["ls"] } })).resolves.toEqual({
      outcome: "refused",
      tool: "exec",
      code: "REALM_NOT_ACTIVE",
      retryable: true,
    });
  });
});
