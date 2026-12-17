import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";

import { RealmRefusal } from "./errors.js";
import type { Exec } from "./exec.js";

/**
 * Session -> worktree identity derivation (spec rule 3). Realm binds one sandbox to one
 * canonical workspace root, and overlapping trees are `LOCK_CONFLICT`, so every KanbanOS
 * session gets a sibling worktree of the user's workspace:
 *
 *   /repo/app                       <- the user's workspace (never a Realm root itself)
 *   /repo/app.kanbanos-worktrees/<session>   <- this session's Realm root
 *
 * Path handling is POSIX: Realm is Linux-only, and a non-Linux host resolves to
 * read-only before any of this runs.
 */

export interface SessionWorktreeIdentity {
  /** The `AGENTS.md` identity key: `workspaceIdentity?.trim() || workspacePath`. */
  readonly workspaceKey: string;
  readonly workspacePath: string;
  readonly sessionId: string;
  /** KanbanOS session/run id, carried as the Realm `graphId` once UR-7 lands. */
  readonly graphId: string;
  readonly worktreePath: string;
  /** SHA-256 of the canonical worktree path, first 13 hex — agent-realm's session id derivation. */
  readonly realmSessionId: string;
}

export function sanitizeSessionSegment(sessionId: string): string {
  const cleaned = sessionId.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 64);
  return cleaned.length > 0 ? cleaned : "session";
}

export function deriveSessionWorktree(input: {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly sessionId: string;
}): SessionWorktreeIdentity {
  const workspacePath = input.workspacePath.replace(/\/+$/, "") || "/";
  const worktreePath = join(
    dirname(workspacePath),
    `${basename(workspacePath)}.kanbanos-worktrees`,
    sanitizeSessionSegment(input.sessionId),
  );
  return {
    workspaceKey: input.workspaceIdentity?.trim() || input.workspacePath,
    workspacePath,
    sessionId: input.sessionId,
    graphId: input.sessionId,
    worktreePath,
    realmSessionId: createHash("sha256").update(worktreePath).digest("hex").slice(0, 13),
  };
}

export type WorkspaceGitProbe =
  | { readonly kind: "git"; readonly repoRoot: string }
  | { readonly kind: "non_git" }
  | { readonly kind: "error"; readonly message: string };

const GIT_TIMEOUT_MS = 10_000;

/** Probes (never mutates) whether the workspace sits inside a git work tree, via the injected exec. */
export async function probeWorkspaceGit(
  exec: Exec,
  workspacePath: string,
): Promise<WorkspaceGitProbe> {
  const result = await exec("git", ["-C", workspacePath, "rev-parse", "--show-toplevel"], {
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (result.code === 0) {
    const repoRoot = result.stdout.trim();
    if (repoRoot.length > 0) return { kind: "git", repoRoot };
    return { kind: "error", message: "git rev-parse returned an empty work tree root" };
  }
  if (/not a git repository/i.test(result.stderr)) return { kind: "non_git" };
  return {
    kind: "error",
    message: `git probe failed (${result.code === null ? "could not start or timed out" : `exit ${result.code}`}): ${result.stderr.trim()}`,
  };
}

/**
 * Creates the session worktree if absent (idempotent: an existing worktree for this
 * session is reused, which is what makes crash-reattach cheap). Branch:
 * `kanbanos/session-<session>`; if that branch is already checked out by this very
 * worktree add in a previous life, the plain add is tried once before refusing.
 */
export async function ensureSessionWorktree(
  exec: Exec,
  repoRoot: string,
  identity: SessionWorktreeIdentity,
): Promise<{ readonly worktreePath: string; readonly created: boolean }> {
  const list = await exec("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], {
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (list.code !== 0) {
    throw new RealmRefusal({
      code: "worktree_failed",
      message: `git worktree list failed: ${list.stderr.trim()}`,
      retryable: true,
    });
  }
  const existing = list.stdout
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim());
  if (existing.includes(identity.worktreePath))
    return { worktreePath: identity.worktreePath, created: false };

  const branch = `kanbanos/session-${sanitizeSessionSegment(identity.sessionId)}`;
  const withBranch = await exec(
    "git",
    ["-C", repoRoot, "worktree", "add", "-b", branch, identity.worktreePath],
    {
      timeoutMs: GIT_TIMEOUT_MS,
    },
  );
  if (withBranch.code === 0) return { worktreePath: identity.worktreePath, created: true };
  if (/already exists|already checked out/i.test(withBranch.stderr)) {
    const plain = await exec("git", ["-C", repoRoot, "worktree", "add", identity.worktreePath], {
      timeoutMs: GIT_TIMEOUT_MS,
    });
    if (plain.code === 0) return { worktreePath: identity.worktreePath, created: true };
    throw new RealmRefusal({
      code: "worktree_failed",
      message: `git worktree add failed: ${plain.stderr.trim()}`,
      retryable: true,
    });
  }
  throw new RealmRefusal({
    code: "worktree_failed",
    message: `git worktree add failed: ${withBranch.stderr.trim()}`,
    retryable: true,
  });
}

export type SessionPlacement =
  | { readonly mode: "on"; readonly identity: SessionWorktreeIdentity }
  | { readonly mode: "read_only"; readonly reason: string };

/**
 * Decides a session's placement without creating anything: a git workspace may proceed
 * to worktree creation + `up`; anything else is read-only (spec rule 4). A probe error
 * also resolves read-only — placement never guesses its way into host execution.
 */
export async function planSessionPlacement(
  exec: Exec,
  input: {
    readonly workspacePath: string;
    readonly workspaceIdentity?: string;
    readonly sessionId: string;
  },
): Promise<SessionPlacement> {
  const probe = await probeWorkspaceGit(exec, input.workspacePath);
  if (probe.kind === "non_git") {
    return {
      mode: "read_only",
      reason: "workspace is not inside a git work tree; no session worktree can be derived",
    };
  }
  if (probe.kind === "error") {
    return { mode: "read_only", reason: probe.message };
  }
  return { mode: "on", identity: deriveSessionWorktree(input) };
}
