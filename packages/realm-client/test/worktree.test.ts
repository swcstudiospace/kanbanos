import { describe, expect, it } from "vitest";

import type { Exec, ExecResult } from "../src/exec.js";
import {
  deriveSessionWorktree,
  ensureSessionWorktree,
  planSessionPlacement,
  probeWorkspaceGit,
} from "../src/worktree.js";

describe("deriveSessionWorktree", () => {
  it("derives a sibling worktree, never one inside the workspace or another session tree", () => {
    const identity = deriveSessionWorktree({ workspacePath: "/repo/app", sessionId: "s1" });
    expect(identity.worktreePath).toBe("/repo/app.kanbanos-worktrees/s1");
    expect(identity.worktreePath.startsWith("/repo/app/")).toBe(false);
  });

  it("uses the AGENTS.md identity key: trimmed workspaceIdentity, else the path", () => {
    expect(
      deriveSessionWorktree({ workspacePath: "/repo/app", sessionId: "s1" }).workspaceKey,
    ).toBe("/repo/app");
    expect(
      deriveSessionWorktree({
        workspacePath: "/repo/app",
        workspaceIdentity: "  ws-1 ",
        sessionId: "s1",
      }).workspaceKey,
    ).toBe("ws-1");
    expect(
      deriveSessionWorktree({
        workspacePath: "/repo/app",
        workspaceIdentity: "   ",
        sessionId: "s1",
      }).workspaceKey,
    ).toBe("/repo/app");
  });

  it("derives the Realm session id as the first 13 hex of the worktree path SHA-256, deterministically", () => {
    const a = deriveSessionWorktree({ workspacePath: "/repo/app", sessionId: "s1" });
    const b = deriveSessionWorktree({ workspacePath: "/repo/app", sessionId: "s1" });
    const c = deriveSessionWorktree({ workspacePath: "/repo/app", sessionId: "s2" });
    expect(a.realmSessionId).toMatch(/^[0-9a-f]{13}$/);
    expect(a.realmSessionId).toBe(b.realmSessionId);
    expect(a.realmSessionId).not.toBe(c.realmSessionId);
  });

  it("sanitises session ids out of path-unsafe characters", () => {
    const identity = deriveSessionWorktree({
      workspacePath: "/repo/app",
      sessionId: "../evil session",
    });
    expect(identity.worktreePath).toBe("/repo/app.kanbanos-worktrees/---evil-session");
    expect(identity.worktreePath.includes("..")).toBe(false);
  });
});

function gitExec(handler: (args: readonly string[]) => ExecResult): Exec {
  return async (_command, args) => handler(args);
}

describe("probeWorkspaceGit / planSessionPlacement", () => {
  it("classifies a git work tree", async () => {
    const exec = gitExec(() => ({ code: 0, stdout: "/repo/app\n", stderr: "" }));
    await expect(probeWorkspaceGit(exec, "/repo/app/sub")).resolves.toEqual({
      kind: "git",
      repoRoot: "/repo/app",
    });
  });

  it("classifies a non-git workspace from git's own refusal", async () => {
    const exec = gitExec(() => ({
      code: 128,
      stdout: "",
      stderr: "fatal: not a git repository (or any of the parent directories): .git",
    }));
    await expect(probeWorkspaceGit(exec, "/tmp/plain")).resolves.toEqual({ kind: "non_git" });
  });

  it("negative: a non-git workspace plans read_only and derives no worktree", async () => {
    const exec = gitExec(() => ({ code: 128, stdout: "", stderr: "fatal: not a git repository" }));
    const placement = await planSessionPlacement(exec, {
      workspacePath: "/tmp/plain",
      sessionId: "s1",
    });
    expect(placement.mode).toBe("read_only");
  });

  it("negative: a git probe error also plans read_only (never guesses into host execution)", async () => {
    const exec = gitExec(() => ({ code: null, stdout: "", stderr: "" }));
    const placement = await planSessionPlacement(exec, {
      workspacePath: "/repo/app",
      sessionId: "s1",
    });
    expect(placement.mode).toBe("read_only");
  });
});

describe("ensureSessionWorktree", () => {
  it("reuses an existing worktree for the session (crash reattach)", async () => {
    const identity = deriveSessionWorktree({ workspacePath: "/repo/app", sessionId: "s1" });
    const exec = gitExec((args) => {
      if (args.includes("list"))
        return {
          code: 0,
          stdout: `worktree /repo/app\nworktree ${identity.worktreePath}\n`,
          stderr: "",
        };
      throw new Error("worktree add must not run");
    });
    await expect(ensureSessionWorktree(exec, "/repo/app", identity)).resolves.toEqual({
      worktreePath: identity.worktreePath,
      created: false,
    });
  });

  it("creates the worktree on a session branch when absent", async () => {
    const identity = deriveSessionWorktree({ workspacePath: "/repo/app", sessionId: "s1" });
    const seen: (readonly string[])[] = [];
    const exec = gitExec((args) => {
      seen.push(args);
      if (args.includes("list")) return { code: 0, stdout: "worktree /repo/app\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    });
    await expect(ensureSessionWorktree(exec, "/repo/app", identity)).resolves.toEqual({
      worktreePath: identity.worktreePath,
      created: true,
    });
    expect(seen.some((args) => args.includes("add") && args.includes("kanbanos/session-s1"))).toBe(
      true,
    );
  });
});
