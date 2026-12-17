import { describe, expect, it } from "vitest";

import { RealmCliClient } from "../src/client.js";
import type { RealmToolCall, RealmToolCaller, RealmToolOutcome } from "../src/client.js";
import type { Exec } from "../src/exec.js";
import { FileSystemPortError, createRealmPorts } from "../src/ports.js";
import type { RealmMode } from "../src/mode.js";

const WORKTREE = "/repo/app.kanbanos-worktrees/s1";

const unusedExec: Exec = async () => ({ code: 0, stdout: "", stderr: "" });

class FakeCaller implements RealmToolCaller {
  readonly calls: RealmToolCall[] = [];
  #handler: (call: RealmToolCall) => RealmToolOutcome;
  constructor(handler: (call: RealmToolCall) => RealmToolOutcome) {
    this.#handler = handler;
  }
  async call(call: RealmToolCall): Promise<RealmToolOutcome> {
    this.calls.push(call);
    return this.#handler(call);
  }
}

function ports(caller: RealmToolCaller, mode: RealmMode = "on") {
  const client = new RealmCliClient({ repoRoot: "/repo", exec: unusedExec, toolCaller: caller });
  return createRealmPorts({ client, worktreePath: WORKTREE, mode, now: () => 1_000 });
}

const done = (
  tool: RealmToolOutcome extends { tool: infer T } ? T : never,
  value: unknown,
): RealmToolOutcome => ({ outcome: "done", tool, value }) as RealmToolOutcome;

describe("RealmExecutionPort", () => {
  it("runs an argv command through the Realm exec tool and maps the result", async () => {
    const caller = new FakeCaller(() => done("exec", { exitCode: 0, stdout: "hi\n", stderr: "" }));
    const { executionPort } = ports(caller);
    const result = await executionPort.run({
      command: { mode: "argv", file: "echo", args: ["hi"] },
    });
    expect(result.status).toBe("completed");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.text).toBe("hi\n");
    expect(caller.calls).toEqual([{ tool: "exec", input: { argv: ["echo", "hi"] } }]);
  });

  it("maps a non-zero exit to a failed result, not a throw", async () => {
    const caller = new FakeCaller(() => done("exec", { exitCode: 3, stdout: "", stderr: "boom" }));
    const { executionPort } = ports(caller);
    const result = await executionPort.run({
      command: { mode: "shell", command: "exit 3", shell: true },
    });
    expect(result.status).toBe("failed");
    expect(result.exitCode).toBe(3);
    expect(caller.calls).toEqual([{ tool: "exec", input: { shell: true, script: "exit 3" } }]);
  });

  it("negative: refuses cwd, env, stdin, long timeouts and sandbox-disable before any tool call", async () => {
    const caller = new FakeCaller(() => done("exec", { exitCode: 0, stdout: "", stderr: "" }));
    const { executionPort } = ports(caller);
    const argv = { mode: "argv", file: "ls" } as const;
    await expect(executionPort.run({ command: argv, cwd: "/elsewhere" })).rejects.toMatchObject({
      code: "unsupported_cwd",
    });
    await expect(
      executionPort.run({ command: argv, env: { set: { TOKEN: "x" } } }),
    ).rejects.toMatchObject({ code: "unsupported_env" });
    await expect(
      executionPort.run({ command: argv, env: { unset: ["PATH"] } }),
    ).rejects.toMatchObject({ code: "unsupported_env" });
    await expect(
      executionPort.run({ command: argv, env: { base: "inherit" } }),
    ).rejects.toMatchObject({ code: "unsupported_env" });
    await expect(executionPort.run({ command: argv, stdin: "data" })).rejects.toMatchObject({
      code: "unsupported_stdin",
    });
    await expect(executionPort.run({ command: argv, timeoutMs: 30_001 })).rejects.toMatchObject({
      code: "unsupported_timeout",
    });
    await expect(
      executionPort.run({
        command: argv,
        sandbox: { enabled: true, dangerouslyDisableSandbox: true },
      }),
    ).rejects.toMatchObject({
      code: "unsupported_sandbox_disable",
    });
    await expect(
      executionPort.run({ command: argv, sandbox: { enabled: false } }),
    ).rejects.toMatchObject({ code: "unsupported_sandbox_disable" });
    expect(caller.calls).toEqual([]);
  });

  it("negative: background execution is a typed refusal, not a host fallback", async () => {
    const caller = new FakeCaller(() => done("exec", { exitCode: 0, stdout: "", stderr: "" }));
    const { executionPort } = ports(caller);
    await expect(
      executionPort.start({ command: { mode: "argv", file: "sleep", args: ["60"] } }),
    ).rejects.toMatchObject({ code: "unsupported_background" });
    await expect(executionPort.getBackgroundTask("t1")).rejects.toMatchObject({
      code: "unsupported_background",
    });
    expect(caller.calls).toEqual([]);
  });

  it("negative: in read_only mode exec refuses before any tool call", async () => {
    const caller = new FakeCaller(() => done("exec", { exitCode: 0, stdout: "", stderr: "" }));
    const { executionPort } = ports(caller, "read_only");
    await expect(
      executionPort.run({ command: { mode: "argv", file: "ls" } }),
    ).rejects.toMatchObject({ code: "read_only_mode" });
    expect(caller.calls).toEqual([]);
  });

  it("surfaces a daemon REALM_NOT_ACTIVE refusal as a typed RealmRefusal", async () => {
    const caller = new FakeCaller(() => ({
      outcome: "refused",
      tool: "exec",
      code: "REALM_NOT_ACTIVE",
      retryable: true,
      reason: "realm is not active",
    }));
    const { executionPort } = ports(caller);
    await expect(
      executionPort.run({ command: { mode: "argv", file: "ls" } }),
    ).rejects.toMatchObject({
      name: "RealmRefusal",
      code: "realm_not_active",
      upstreamCode: "REALM_NOT_ACTIVE",
    });
  });

  it("refuses a malformed exec result instead of inventing output", async () => {
    const caller = new FakeCaller(() => done("exec", { nope: true }));
    const { executionPort } = ports(caller);
    await expect(
      executionPort.run({ command: { mode: "argv", file: "ls" } }),
    ).rejects.toMatchObject({ code: "malformed_tool_result" });
  });
});

describe("RealmFileSystemPort", () => {
  it("reads text through the Realm read tool, normalising CRLF and exposing the content hash as revision", async () => {
    const bytes = new TextEncoder().encode("a\r\nb\r\n");
    const caller = new FakeCaller(() =>
      done("read", { status: "found", content: bytes, sha256: "deadbeef", truncated: false }),
    );
    const { fileSystemPort } = ports(caller);
    const result = await fileSystemPort.readTextFile({ path: `${WORKTREE}/src/a.ts` });
    expect(result.content).toBe("a\nb\n");
    expect(result.lineEndings).toBe("CRLF");
    expect(result.revision?.id).toBe("deadbeef");
    expect(caller.calls).toEqual([
      { tool: "read", input: { path: "src/a.ts", maxBytes: 1_048_576 } },
    ]);
  });

  it("maps an absent file to a FileSystemPortError not_found", async () => {
    const caller = new FakeCaller(() => done("read", { status: "absent" }));
    const { fileSystemPort } = ports(caller);
    const error = await fileSystemPort
      .readTextFile({ path: `${WORKTREE}/nope.txt` })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FileSystemPortError);
    expect(error).toMatchObject({ code: "not_found" });
  });

  it("writes text through the Realm write tool and restores CRLF when asked", async () => {
    const caller = new FakeCaller(() => done("write", { sha256: "cafe", bytes: 4, warning: null }));
    const { fileSystemPort } = ports(caller);
    const result = await fileSystemPort.writeTextFile({
      path: `${WORKTREE}/a.txt`,
      content: "a\nb",
      lineEndings: "CRLF",
    });
    expect(result.bytesWritten).toBe(4);
    expect(caller.calls).toEqual([{ tool: "write", input: { path: "a.txt", content: "a\r\nb" } }]);
  });

  it("writing CRLF does not double-encode content that already has CRLF line endings", async () => {
    const caller = new FakeCaller(() => done("write", { sha256: "cafe", bytes: 4, warning: null }));
    const { fileSystemPort } = ports(caller);
    await fileSystemPort.writeTextFile({
      path: `${WORKTREE}/a.txt`,
      content: "a\r\nb\nc",
      lineEndings: "CRLF",
    });
    expect(caller.calls).toEqual([
      { tool: "write", input: { path: "a.txt", content: "a\r\nb\r\nc" } },
    ]);
  });

  it("refuses createParents writes: Realm write creates no parent directories", async () => {
    const caller = new FakeCaller(() => done("write", { sha256: "cafe", bytes: 1, warning: null }));
    const { fileSystemPort } = ports(caller);
    await expect(
      fileSystemPort.writeTextFile({
        path: `${WORKTREE}/sub/a.txt`,
        content: "x",
        createParents: true,
      }),
    ).rejects.toMatchObject({ code: "unsupported_operation" });
    expect(caller.calls).toEqual([]);
  });

  it("refuses a truncated binary read even when the caller set maxBytes", async () => {
    const caller = new FakeCaller(() =>
      done("read", { status: "found", content: [1, 2, 3], sha256: "beef", truncated: true }),
    );
    const { fileSystemPort } = ports(caller);
    const error = await fileSystemPort
      .readBinaryFile({ path: `${WORKTREE}/a.bin`, maxBytes: 3 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FileSystemPortError);
    expect(error).toMatchObject({ code: "too_large" });
  });

  it("rejects list entries whose names are not single path segments", async () => {
    const caller = new FakeCaller(() =>
      done("list", { status: "found", entries: [{ name: "../evil", kind: "file" }] }),
    );
    const { fileSystemPort } = ports(caller);
    await expect(fileSystemPort.listDirectory({ path: WORKTREE })).rejects.toMatchObject({
      code: "malformed_tool_result",
    });
  });

  it("refuses a negative range offset instead of slicing from the end", async () => {
    const caller = new FakeCaller(() =>
      done("read", { status: "found", content: [97], sha256: "beef", truncated: false }),
    );
    const { fileSystemPort } = ports(caller);
    const error = await fileSystemPort
      .readTextFileRange({ path: `${WORKTREE}/a.txt`, offsetLine: -1 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FileSystemPortError);
    expect(error).toMatchObject({ code: "invalid_path" });
    expect(caller.calls).toEqual([]);
  });

  it("lists a directory through the Realm list tool with contract kinds", async () => {
    const caller = new FakeCaller(() =>
      done("list", {
        status: "found",
        entries: [
          { name: "src", kind: "dir" },
          { name: "a.ts", kind: "file" },
        ],
        truncated: false,
      }),
    );
    const { fileSystemPort } = ports(caller);
    const result = await fileSystemPort.listDirectory({ path: WORKTREE });
    expect(result.entries).toEqual([
      { kind: "directory", name: "src", path: `${WORKTREE}/src` },
      { kind: "file", name: "a.ts", path: `${WORKTREE}/a.ts` },
    ]);
    expect(caller.calls).toEqual([{ tool: "list", input: { path: ".", depth: 1 } }]);
  });

  it("negative: refuses paths outside the worktree and credential-denylist paths before any tool call", async () => {
    const caller = new FakeCaller(() => done("read", { status: "absent" }));
    const { fileSystemPort } = ports(caller);
    await expect(fileSystemPort.readTextFile({ path: "/etc/passwd" })).rejects.toMatchObject({
      code: "path_escape",
    });
    await expect(
      fileSystemPort.readTextFile({ path: `${WORKTREE}/../secret` }),
    ).rejects.toMatchObject({ code: "path_escape" });
    await expect(fileSystemPort.readTextFile({ path: `${WORKTREE}/.env` })).rejects.toMatchObject({
      code: "credential_path_denied",
    });
    await expect(
      fileSystemPort.readTextFile({ path: `${WORKTREE}/.ssh/id_ed25519` }),
    ).rejects.toMatchObject({ code: "credential_path_denied" });
    await expect(
      fileSystemPort.readTextFile({ path: `${WORKTREE}/certs/key.pem` }),
    ).rejects.toMatchObject({ code: "credential_path_denied" });
    expect(caller.calls).toEqual([]);
  });

  it("negative: in read_only mode writes refuse before any tool call; reads still work", async () => {
    const caller = new FakeCaller(() =>
      done("read", {
        status: "found",
        content: new TextEncoder().encode("x"),
        sha256: "aa",
        truncated: false,
      }),
    );
    const { fileSystemPort } = ports(caller, "read_only");
    await expect(
      fileSystemPort.writeTextFile({ path: `${WORKTREE}/a.txt`, content: "y" }),
    ).rejects.toMatchObject({ code: "read_only_mode" });
    await expect(fileSystemPort.readTextFile({ path: `${WORKTREE}/a.txt` })).resolves.toMatchObject(
      { content: "x" },
    );
    expect(caller.calls.map((c) => c.tool)).toEqual(["read"]);
  });

  it("negative: operations with no Realm tool refuse as unsupported (stat, remove, search, mkdir)", async () => {
    const caller = new FakeCaller(() => done("read", { status: "absent" }));
    const { fileSystemPort } = ports(caller);
    await expect(fileSystemPort.stat({ path: `${WORKTREE}/a.txt` })).rejects.toMatchObject({
      code: "unsupported_operation",
    });
    await expect(fileSystemPort.removeFile({ path: `${WORKTREE}/a.txt` })).rejects.toMatchObject({
      code: "unsupported_operation",
    });
    await expect(fileSystemPort.searchText({ path: WORKTREE, pattern: "x" })).rejects.toMatchObject(
      { code: "unsupported_operation" },
    );
    await expect(
      fileSystemPort.searchFiles({ path: WORKTREE, pattern: "*.ts" }),
    ).rejects.toMatchObject({ code: "unsupported_operation" });
    await expect(fileSystemPort.createDirectory({ path: `${WORKTREE}/d` })).rejects.toMatchObject({
      code: "unsupported_operation",
    });
    expect(caller.calls).toEqual([]);
  });
});

describe("createRealmPorts mode guard", () => {
  it("negative: constructing ports for an off session throws instead of silently isolating nothing", () => {
    const caller = new FakeCaller(() => done("exec", { exitCode: 0, stdout: "", stderr: "" }));
    expect(() => ports(caller, "off")).toThrow(/cannot be constructed/);
  });
});
