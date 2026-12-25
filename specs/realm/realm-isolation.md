# Realm isolation: spec and ADR

Owner module: `packages/realm-client` (`@kanbanos/realm-client`). Design discovery:
`.planning/phases/00-discovery/realm-design.md` (draft ADR, discovery-4). Operator decisions:
HITL rulings of 2026-12-16, recorded in the Wave 4 brief. This spec is written before the code,
per `AGENTS.md` ("spec first").

## Product rules

1. **No un-isolated execution path.** In Realm mode, every model-reachable process spawn and
   file mutation goes through the Realm ports (seam S1: `ExecutionPort` / `FileSystemPort`
   substitution in the composition root). Tools that cannot be re-homed into the Realm are
   **unregistered**, not proxied to the host.
2. **Fail closed.** Realm creation or attach failure, a non-git workspace, a non-Linux host,
   a missing prerequisite, an unreachable daemon, or a daemon state other than `active`
   yields a **read-only / no-exec** session. There is never a host fallback.
3. **One Realm per session.** Realm identity is the workspace root (agent-realm gap 1:
   session id = SHA-256 of the canonical workspace path, first 13 hex; overlapping trees are
   `LOCK_CONFLICT`). Each KanbanOS session — and each Swarm subagent — therefore gets a
   **session-private sibling git worktree** (a sibling of the workspace, never inside it or
   inside another session's tree) and one Realm bound to that worktree.
4. **Non-git workspaces are read-only.** No copy strategy and no shared Realm is approved;
   until one is, a workspace that is not inside a git work tree resolves to `read_only`.
5. **Long/background runs are refused, typed.** Realm's exec contract is `{argv}` or
   `{shell, script}` only — no cwd, env, stdin, PTY or background, and a hard 30 s cap per
   call (agent-realm gap 3). Requests needing those return a typed `RealmRefusal`; they are
   never silently truncated, queued on the host, or run un-isolated. Upstream extensions are
   proposed in `docs/realm-upstream-requests.md`; `connectors/*` is never edited here.
6. **Unregistered in Realm mode** (operator ruling): `node_repl`, stdio MCP servers, plugin
   installers/marketplace, CUA / android / ios tooling, and workflow script runtimes. The
   static guard (`scripts/check-realm-bypass.mjs`) keeps their spawn sites enumerated so a
   new un-isolated site fails CI instead of shipping silently.
7. **Dev-only off switch.** `KANBANOS_REALM=off` is honoured only when
   `KANBANOS_RUNTIME_ENV=development` (the runtime env resolved by
   `packages/shared/src/runtimeEnv.ts`, fallback `production`). It applies to the current
   session only, is shown as a persistent banner, is logged at `warn` by the caller, and is
   **never persisted** — no config write, no marker file, no UI toggle. In every other
   runtime the value is ignored (and reported as ignored).
8. **What crosses the boundary.** Host-side only: LLM provider keys and tokens, OAuth state,
   Substrate credentials, the CLI/Host `process.env`. Into the sandbox: workspace files of
   the pinned worktree root only; git credentials only through Realm's host-side broker
   (off by default, host+repo allowlist, TTL-bound). Out: capped stdout/stderr, file bytes
   (Realm read cap 1 MiB), audit lines. There is no general tool-secret injection mechanism;
   per-tool secret injection is an upstream request, not a shim in this package.
9. **Policy baseline** (daemon-side, set by provisioning, asserted by `realm doctor`):
   `mode: fail-closed`, `capabilityTokens.mode: enforce`, `egressAllow` operator-set and
   excluding LLM endpoints, `gitCredentials` off until enabled per repo, `workspaceRoots`
   = the session-worktree parent only, never `/`.
10. **Remote workspaces.** Realm runs **on the remote host** (Linux, rootless Podman 5.x,
    OpenShell, digest-pinned image). SSH and WSL targets: preflight between remote-connect
    stages 2 and 3, then the remote CLI is wired to the remote daemon. Docker targets
    (nested Podman) and Server targets are **read-only** until designed. On disconnect the
    existing rule stands: IO fails closed, never falls back to local.
11. Human UI terminal and the Git panel stay on the host (human-driven, not model tools);
    model tools may never write to the PTY. Webfetch/websearch stay host-side behind the
    existing egress guard.

## State owners

- Session placement truth: `RealmMode` resolution (`packages/realm-client/src/mode.ts`) —
  pure, derived per session from env + provision outcome; never stored.
- Worktree identity truth: `deriveSessionWorktree` (`src/worktree.ts`) — a pure function of
  `workspaceIdentity?.trim() || workspacePath` (the `AGENTS.md` identity key rule),
  session id, and workspace path.
- Lease truth: the injected `LeaseStore` (`src/lease.ts`); one row per live Realm, owned by
  the Window Host (pid + start time), renewed every 30 s, expired after 90 s. A row whose
  worktree GC retained stays as a **held** row (`heldAt`) with no live Realm.
- Daemon lifecycle truth: the Realm daemon itself, read through `RealmCliClient.status()`.
  KanbanOS session state (below) is a projection, never a second writer.

## Session state machine

States: `provisioning | ready | busy | suspended | reconnecting | failed | tearing_down`.
`ready`, `busy`, `suspended` are the only states in which the daemon was last seen `active`.

| From         | To           | Trigger                                                                             |
| ------------ | ------------ | ----------------------------------------------------------------------------------- |
| provisioning | ready        | `up` resolves and daemon reports `active`                                           |
| provisioning | failed       | `up` refused / daemon unreachable / non-git / prerequisite missing                  |
| ready        | busy         | a port call is dispatched                                                           |
| busy         | ready        | the call settles                                                                    |
| busy         | failed       | daemon reports non-`active`, or a refusal with code `REALM_NOT_ACTIVE`              |
| ready / busy | suspended    | client dropped deliberately; sandbox left running (no native suspend in Realm)      |
| suspended    | reconnecting | session reattach requested                                                          |
| reconnecting | ready        | idempotent `up` + status shows the same session id and bound root                   |
| reconnecting | failed       | session id / bound-root mismatch, or daemon gone and lease expired                  |
| failed       | provisioning | bounded retry (operator or session restart; `unavailable` is not retried in a loop) |
| any          | tearing_down | session end / user close                                                            |
| tearing_down | (terminal)   | `down` settled and lease row removed                                                |

Daemon-state projection (`mapDaemonState`): `connecting → provisioning`,
`active → ready`, `error → failed`, `stopping → tearing_down`,
`unbound → failed` (an attached session that reports `unbound` has lost its sandbox).

## Lifecycle, lease, GC

- **Create:** Window Host derives the session worktree, creates it via `git worktree add`
  (injected exec), writes the lease row, calls `up`; agent spawn waits for `active` (S3, later task).
- **Heartbeat:** lease renewed every 30 s by the owner; Realm's own 10 s health loop is daemon-side.
- **No `down` at app quit** (per `specs/five-tools-boot-runtime.md`); reconciliation happens at next boot.
- **Boot reconcile + GC** (`planReconciliation`, pure): fresh lease → keep (adopt after an
  idempotent `up`); expired lease + terminal session → `down` the Realm, remove the
  worktree and drop the lease; expired lease + non-terminal session, or a worktree the user
  kept → `down` the Realm, **retain** the worktree and hold the row (`heldAt`) instead of
  dropping it (unmerged work is never deleted by GC); a held row is not downed or removed
  again. A resumed or ended session is written without `heldAt`, and a heartbeat newer than
  `heldAt` supersedes it. A failed `down` leaves the row unheld for the next pass. A worktree
  directory with no lease row is an orphan → removed. GC never touches the user's own
  workspace tree, only `<workspace>.kanbanos-worktrees/*` siblings.

## Ports (seam S1)

`RealmExecutionPort` and `RealmFileSystemPort` in `src/ports.ts` are structural copies of
the CLI contracts (`apps/kanbanos-cli/packages/contracts/src/interfaces/execution.port.ts`,
`file-system.port.ts`) because `packages/*` must not depend on `apps/*`; boot wiring adapts
them at `create-app.ts` (a later task — this package does not wire itself in).

Execution mapping: argv form → Realm `exec {argv}`; shell form (`shell: true` only) →
`exec {shell: true, script}`. Refused with typed `RealmRefusal`: any cwd other than the
worktree root, any env `set`/`unset`, stdin, `timeoutMs > 30_000`, background start /
snapshot / cancel, `bashPrelude`, `captureCwdAfterSuccess`, output persistence requests,
a custom shell binary or shell profile/override, `sandbox.dangerouslyDisableSandbox`
(always), `sandbox.enabled === false`, ADB resolution.

File-system mapping: `readTextFile` / `readBinaryFile` / `readTextFileRange` → Realm `read`
(1 MiB cap; range reads slice locally after a full capped read); `writeTextFile` → Realm
`write` (text only; CRLF restored locally; `expectedRevision`, non-UTF-8 encodings and
`atomic: true` refused); `listDirectory` → Realm `list` (depth 1). Refused as unsupported
(no Realm tool exists): `stat`, `createDirectory`, `removeFile`, `searchFiles`,
`searchText`. Paths outside the worktree root → `path_escape`; paths hitting the Realm
credential denylist (`.env*`, `.ssh`, `.aws`, `.kube`, `.npmrc`, `.git-credentials`,
`.docker/config.json`, `*.pem`) → `credential_path_denied`, checked before any tool call.
In `read_only` mode every mutating method returns `read_only_mode` and no tool call is made.

## Negative tests (acceptance; package tests cover the starred rows)

1. - Non-git workspace ⇒ placement `read_only`; no worktree is created.
2. - Realm creation failure (CLI non-zero / daemon `error`) ⇒ mode `read_only`, never `off`,
     never host ports.
3. - `KANBANOS_REALM=off` in a production (or test, or unset) runtime ⇒ ignored + reported;
     in development ⇒ `off` + banner; resolution writes nothing anywhere.
4. - Exec refusals: cwd ≠ worktree root, env set/unset, stdin, timeout > 30 s, background,
     `dangerouslyDisableSandbox` — each a typed `RealmRefusal`, zero tool calls made.
5. - Orphan worktree (no lease) and expired-lease/terminal-session reconciliation produce
     exactly the planned `down` / remove / drop actions; a fresh lease is untouched.
6. FS escape: `..`, absolute path, symlink to `/etc` or `~/.ssh`, via read/write/list AND via `bash cat` — Realm-side `PATH_ESCAPE` / `CREDENTIAL_PATH_DENIED` (E2E, Realm suite).
7. Cross-realm: session A cannot read/write B's worktree; overlapping tree ⇒ `LOCK_CONFLICT`; a delegated child token cannot be widened.
8. Secret read: sandbox `env`/`printenv` holds no provider key and no `KANBANOS_*` host vars; planted `.env`, `.npmrc`, `.git-credentials` are denied.
9. Egress: non-allowlisted host, raw IP, `169.254.169.254`, RFC1918, loopback, IPv6 refused; an allowlisted host passes (Podman 5.x host required).
10. Fail-closed: daemon killed / container stopped / non-Linux / podman removed ⇒ writes and exec refused, reads only, no host process spawned (process-tree spy), UI label shows disconnected. Remote: SSH dropped mid-exec ⇒ no local fallback.
11. Static guard passes on the current tree and fails on a newly added spawn site outside `.kanbanos/realm-bypass-allowlist.json`.
12. Lifecycle: crash + reboot adopts a live Realm; expired lease reaped; no orphan containers (`podman ps` label `io.realm.managed`) or worktrees remain.

## Out of scope for this package

Boot wiring (`create-app.ts`, `workflow-facade.ts`, `script-workflow-child-runtime.ts`,
`kanbanosAgentProcessManager.ts`), the tool-registry allowlist (S2), remote preflight (S4),
the UI state label, and any edit under `connectors/*`. The daemon tool transport
(MCP stdio / daemon socket) is injected as `RealmToolCaller`; see
`docs/realm-upstream-requests.md` and the package NOTES.
