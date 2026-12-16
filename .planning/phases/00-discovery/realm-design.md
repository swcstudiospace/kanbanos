<!-- Discovery output (realm-design), captured from subagent transcript; write access to the repo was denied inside the agent sandbox so the parent persisted it. Claims cite file:line read by the agent; verify before relying. -->

Now read key source: dispatch header, states, controller, runtime/session-execution, egress, git-broker, spawn-env, sessions, reap.The ADR is written but not saved to disk. Every realm tool (`write`, `edit`, `read`, `exec`, `bash`, `list`, `status`, `kb_search`) returned `POLICY_DENIED`, and my write to `agent://Main` was refused too. I could not create `.planning/phases/00-discovery/realm-design.md`, and `yield` is no longer available, so the full text is below. Please write it to that path; it is about 150 lines. I did not diagnose why the realm tools are denied. `glob` and `grep` still worked, so the research is complete.

1. **Realm identity is the workspace root, not the session.** The session id is the first 13 hex characters of a SHA-256 of the canonical path, and concurrent sessions must have disjoint trees. Overlapping trees fail with `LOCK_CONFLICT`. "One Realm per session" therefore needs a session-private sibling worktree, for subagents too.
2. **There is a narrow seam.** The tools already refuse to run without an injected `ExecutionPort` or `FileSystemPort`, and `create-app.ts:605-641` is the composition root where Realm-backed ports can replace them. The agent CLI itself is spawned at `kanbanosAgentProcessManager.ts:1270`.
3. **More than 25 other host spawn or fs sites bypass those ports.** They include `node_repl` (its own docs say it is not a trust boundary), stdio MCP servers, plugin installers, the workflow runtimes and direct `node:fs` use in the tool handlers. They need a registry allowlist plus a static guard test.
4. **Realm has gaps against what KanbanOS needs.**
   - Exec takes only `{argv}` or `{shell, script}`, with no cwd, env, stdin or background, and a hard 30 s limit per call.
   - Policy (egress, credentials, workspace roots) is one document per daemon, so a child Realm cannot get narrower egress today.
   - There is no idle TTL or lease, so GC has to be built on the KanbanOS side.
   - The `HOST_IDS` enum contains `zcode` but not `kanbanos`.
   - Remote isolation would have to run on the remote host, between connect stages 2 and 3.
5. **Decisions for you.** Section 7 of the document lists 13 decisions, each with a recommended default.

# Realm isolation design (draft ADR, discovery-4)

Status: DRAFT for operator approval. Read-only discovery; no product code touched. Paths are relative to `/root/src/repos/kanbanos` (KB) or `/root/src/repos/agent-realm` (AR). Anything not read is marked UNKNOWN.

## 1. What Realm actually is (AR evidence)

- Layering: OpenShell gateway on the host; Realm compute driver creates ONE rootless, digest-pinned Podman sandbox per session; AgentOS runs in it as a managed `openshell sandbox exec` child (`AR/AGENTS.md:9`, `AR/docs/integration/runtime-decision.md:24-28`). Linux only, Podman 5.x required, Realm installs nothing (`AR/AGENTS.md:22`). Licence AGPL-3.0-only (`AR/AGENTS.md:24`).
- Surfaces over one tool contract: Omp plugin, `realm` CLI + local daemon, MCP and ACP (`AR/AGENTS.md:11-15`). Control channel is a user-only unix socket, NDJSON, no network listeners (`AR/docs/architecture/api-reference.md:9-10`; methods status/up/down/tool/metrics at `AR/src/daemon/channel.ts:18-23`).
- TypeScript client: `DaemonClient { status, up({graphId, tenancy}), call(tool, {correlationId}), rollbackPlan/Execute, metrics }`, `selectionOf(workspaceRoot)`, `sendDown(socket, root)`, `connectDaemon` (`AR/src/daemon/client.ts:58-76,229,241,254,314`). The package is private, nothing is on npm (`AR/README.md:37-39`).
- Tool surface: eighteen tools through one dispatcher (exec, read, write, list, status, retry, run*code, edit, checkpoint*\*, rollback, heal, knowledge tools) (`AR/src/tools/dispatch.ts:1-24`). Stage order: schema, state, lock, audit admission, execute, audit result. The dispatcher reads no `process.env`.
- Lifecycle states: `unbound, connecting, active, error, stopping`; 9 allowed edges, no suspended state (`AR/src/core/states.ts:8-14,33-43`). `up` is idempotent, `down` is per session (`api-reference.md:19-29`).

### Isolation primitives

| Axis                   | Control                                                                                                                                                                                                                                                        | Evidence                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| FS                     | Workspace bound to a pinned root (realpath + dev/ino); must sit inside policy `workspaceRoots` (default `[]` = no session); sandbox mounts only that root at `/workspace`; a pinned root that is a parent of the approved one is refused                       | `AR/docs/policy-reference.md:84-112`                                                            |
| FS creds               | Frozen denylist (`.env`, `.ssh`, `*.pem`, `.npmrc`, `.aws`, `.kube`, `.docker/config.json`, `.git-credentials`, ...) checked after symlink resolution; exceptions only via `credentialAllow`                                                                   | `policy-reference.md:127-154`                                                                   |
| FS in sandbox          | System paths RO-exec, workspace and `/tmp` writable, `/dev/null` the only writable device                                                                                                                                                                      | `AR/src/runtime/openshell.ts:76-95`                                                             |
| Network                | `egressAllow` exact host:port (no wildcards, no IPv6, no RFC1918/loopback/link-local), default deny-all, rendered into OpenShell `network_policies`                                                                                                            | `policy-reference.md:156-194`                                                                   |
| Process                | Rootless container, 1 GiB / 2 CPU per container; exec only while `active` in BOTH modes; in-sandbox watchdog kills a timed-out process tree; shell form gated by `shellEnabled` (not a boundary)                                                               | `AR/docs/integration/project-session-contract.md:24`, `policy-reference.md:66-72,196-220`       |
| Env                    | Create argv never emits `--env`/`--provider`: no host env or credential crosses in (AUD-02). The daemon itself inherits only an allowlisted env                                                                                                                | `AR/src/runtime/openshell.ts:5-7`, `AR/src/daemon/spawn-env.ts:1-10`                            |
| Credentials in         | Only the host-side git credential broker: off by default, host+repo allowlist, rate limited, TTL 30-300 s, not a tool                                                                                                                                          | `AR/src/daemon/git-broker.ts:5-16`, `AR/src/core/policy.schema.json:71-94`                      |
| AuthN/Z                | Capability tokens enforce by default (rcap1 HMAC / rcap2 Ed25519 UCAN). rcap2 delegation may only attenuate caps and exp; sid/host/cmd/pol are inherited. Caps: `daemon.attach fs.read fs.write fs.list exec.argv exec.shell` (+ destructive, knowledge, heal) | `AR/src/capability/token-v2.ts:1-13`, `policy.schema.json:52-70`, `policy-reference.md:283-333` |
| Audit                  | Hash-chained append-only log; admission line written before execution, and a failed append refuses the call                                                                                                                                                    | `dispatch.ts:16-18`, `api-reference.md:31-36`                                                   |
| Rollback               | Workspace checkpoints, byte-exact restore                                                                                                                                                                                                                      | `api-reference.md:44-49`                                                                        |
| Fail-closed            | Policy `mode` defaults to `fail-closed`: a non-active realm refuses write (`REALM_NOT_ACTIVE/UNBOUND/STOPPING`) and exec; read/list/status are not gated                                                                                                       | `policy-reference.md:36-72`                                                                     |
| Host agent confinement | `realm ssh-session`: Landlock ruleset (RW only on project root + `/tmp`, CONNECT only to a broker socket on ABI>=5), `REALM_*` env scrubbed, refuses to launch unconfined                                                                                      | `AR/src/host/confinement/landlock-rules.ts:1-44`, `AR/docs/integration/muse-ssh.md:14-36,48-59` |

### Provider / remote adapters

- Host recipes exist for 23 host ids including omp, claude, muse-code, muse-ssh (`AR/docs/integration/host-support-matrix.md:20-23`). `HOST_IDS` is a closed enum that contains `zcode` and NO `kanbanos` (`AR/src/core/policy.schema.json:59`).
- The Omp plugin is the reference integration: attach on `session_start`, ensure daemon, idempotent `up`, status item (`AR/src/omp/extension.ts:12-16`). In fail-closed mode it removes built-in tools by ALLOWLIST; removing `write/edit/bash` alone left `ast_edit/lsp/debug/eval/task` callable (`AR/docs/integration/omp.md:76`).
- Remote/provider adapter: only OpenShell/Podman on the same host. An SSH remote is "not served" by the git broker (`policy-reference.md:426`). No Realm-over-SSH runtime exists; `muse-ssh` confines a local agent on the remote box, it does not sandbox from a laptop.

### Gaps that matter for KanbanOS (verified)

1. Session identity = SHA-256 of the canonical workspace path, first 13 hex; sandbox `realm-<id>`; concurrent sessions MUST have disjoint trees, and ancestor/descendant overlap is `LOCK_CONFLICT` (`project-session-contract.md:36-39`). Realm is per workspace, not per agent session.
2. Realm already models worktree <-> graph <-> session <-> sandbox (`worktree-registry`, `worktree-claim`, `graph-events`, `graphId` in `up`) (`AR/docs/integration/worktree-graph-substrate.md:13-25`). Sharing a sandbox across worktrees under one graph is "proposed, not decided" (`:101-107`).
3. Exec contract is `{argv}` or `{shell, script}` only: no cwd, env, stdin, timeout, background or PTY (`AR/src/contract/tools.schema.json:36-60`); hard 30 s per call (`AR/src/tools/dispatch.ts:96`). Read cap 1 MiB; write takes a string (`tools.schema.json:92-102`).
4. Policy (`egressAllow`, `credentialAllow`, `workspaceRoots`, `shellEnabled`) is ONE document per daemon (`policy-reference.md:327-329`). Per-session or per-child narrower egress does not exist today. UNKNOWN whether `Tenancy` (`AR/src/contract/validate.ts:218`) can carry it.
5. No idle TTL, lease or GC beyond startup reap/adopt and `down`. Health probe 10 s, heartbeat 1/min in the log (`AR/src/daemon/sessions.ts:23-29`); startup reap adopts verified containers and removes the rest (`AR/src/session/reap.ts:1-12`).
6. Previous probe (2026-12-15, earlier Realm build): exec uid 1001, `/workspace` root:root 755 so exec could not write the workspace, `pnpm install` failed, no `.git`, no `gh`, registry and github reachable (`.planning/realm-staging/tmp-REALM-STATUS-2026-12-15.md:15-25`). Realm phases 100-101 may have changed this: UNKNOWN, must be re-probed.
7. Containment evidence is partly hermetic only: fs/policy refusals are proven, exec/egress rows need Podman 5.x (`AR/docs/integration/containment.md:12-21`).

## 2. KanbanOS execution surface (KB evidence)

Topology: Electron Main (no session state) -> one Window Host process -> `kanbanos-cli` per workspaceKey over stdio; remote targets via `RemoteConnectionRegistry` (`KB/AGENTS.md:63-70`, `docs/architecture/kanbanos-code-architecture-overview.md:10-26,34-50`). On remote disconnect the host keeps the last projection and "all IO/mutation fail-closed, never falls back to local" (`overview.md:44`).

### Where processes and file IO start

| Path                                 | Site                                                                                                                                                                                                                                                                 | Model-reachable? |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Agent process spawn                  | `packages/services/src/kanbanos-agent/kanbanosAgentProcessManager.ts:1194` (command wrapper hook), `:1243-1257` (child env built from `process.env` via sanitizer), `:1270` (`spawn`)                                                                                | n/a, host        |
| Bash/exec tool                       | `ExecutionPort` (`apps/kanbanos-cli/packages/contracts/src/interfaces/execution.port.ts:305-318`); handler refuses without a port (`core/src/tool/handlers/bash.ts:171-173`); impl `NodeExecutionAdapter` (`adapters/src/exec/node-execution-adapter.ts:14,101-104`) | yes              |
| File tools read/write/edit/grep/glob | `FileSystemPort` (`contracts/.../file-system.port.ts:285-322`); handlers refuse without a port (`read.ts:166-168`, `write.ts:78-80`, `grep.ts:34-36`); impl `createNodeFileSystemAdapter` (`adapters/src/fs/index.ts:498-501`)                                       | yes              |
| Composition root                     | `bootstrap/src/app/create-app.ts:605-617` (`options.executionPort ?? createNodeExecutionAdapter`), `:625-637` env-wrapper pattern `withOfficialCommandEnv`, `:641` fs port; comment at `:618` says one app serves one session                                        | n/a              |
| Ports into tools                     | `core/src/runtime/helpers/runtime-tools.ts:194-199`, `tool/executor/call-runner.ts:322,560-563`, `tool/types.ts:223,228,236`                                                                                                                                         | n/a              |
| Subagents                            | `tool/handlers/agent.ts:233,266` -> `subagentPort.launch`; `core/src/subagent/` has no port override (only `persistent-memory.ts:71` uses a fs port), so children share the parent ports (inferred from grep; `runner.ts` not read in full)                          | yes              |
| Workspace path guard                 | `core/src/tool/path-policy.ts:36-39`: "does not hard-block paths outside workspaceRoot"                                                                                                                                                                              | yes              |

### Bypasses of those two ports (must be closed or denied in Realm mode)

- Host-side direct fs in the tool layer: `handlers/bash-image-output.ts:1`, `task-output-bash.ts:1`, `task-output-projection.ts:4`, `workflow-drafts.ts:18`, `workflow-path-source.ts:13`, `fill-workflow-hole-resolve.ts:11`, `saved-workflows/store.ts:19`, `bash-git-runtime-safety.ts:9`, `bash-cwd-policy.ts:1`.
- Node REPL: `handlers/node-repl.ts:10` runs JS in a Worker inside the CLI process; its own docs say it is not a trust boundary (`node-repl-host/src/server.ts:138-140,355-358`).
- Other spawners reachable by the model or its configuration: stdio MCP servers (`adapters/src/mcp/index.ts:2322`, `stdio-transport.ts:47`), plugin marketplace (`adapters/src/plugins/marketplace.ts:5`), hook trust store (`adapters/src/storage/workspace-hook-trust-store.ts:3`), git snapshot (`adapters/src/context/git-snapshot.ts:1`), shell init snapshot (`adapters/src/exec/shell-init-snapshot.ts:4`), ripgrep Worker (`adapters/src/fs/index.ts:1130`), embedded search CLI (`cli/src/internal-search/embedded-search-cli.ts:1`), workflow runtimes (`bootstrap/src/app/script-workflow-process.ts:1`, `dynamic-workflow-runtime/src/harness.ts:31`), android/ios plugins (`android-emulator-plugin/src/lib/run.ts:1`, `ios-simulator-plugin/src/lib/run.ts:1`).
- Host UI (human-driven, not model): `packages/services/src/terminal/terminalService.ts:247-280` (node-pty), `git/providers/gitCommandProvider.ts:363`, `runtime-tools/runtimeLoginShellEnvCapture.ts:95`.
- Host-side network by design: webfetch/websearch handlers (`handlers/webfetch-egress-guard.ts` exists). They run on the host, not in the sandbox.
- A removed sandbox concept still lingers: `ExecutionSandboxPolicy` with `dangerouslyDisableSandbox` is still in the contract (`execution.port.ts:117-122`; removal noted at `adapters/.../node-execution-adapter-run.ts:399-400`). Remove or repurpose it to avoid confusion with Realm.

### Remote / WSL / container targets

- `RemoteTarget` = ssh | wsl | docker | server; backend factory `server/src/remote/create-backend.ts`; `IRemoteBackend { detect, upload, exec, exists, readFile }` (`docs/architecture/remote-target-abstraction.md:28-51`, `server/src/remote/backend.ts:32-54`).
- Connect pipeline: 1 detect, 2 deploy server, 3 launch server, 4 handshake, 5 RPC channel (`server/src/remote/connect.ts:181,194,202,215,221`). So for remote workspaces the CLI and every tool run ON the remote host; a local Realm cannot isolate them.
- Identity: key = `workspaceIdentity?.trim() || workspacePath`; `remoteSessionId` is allocated by the Window Host and carried everywhere (`KB/AGENTS.md:74-76`, `overview.md:52-62`, `desktop/src/host/windowRemoteConnectionRegistry.ts:186`).

## 3. Narrow seams (where ALL execution is forced through a Realm)

- **S1. Port substitution in the composition root** (`create-app.ts:605-641`): inject `RealmExecutionPort` and `RealmFileSystemPort` through the existing `options.executionPort` / `options.fileSystemPort` injection, in the same decorator style as `withOfficialCommandEnv`. Handlers already fail without a port, so "no Realm port => no exec/write" is natural. Two more construction sites need the same change: `workflow-facade.ts:310-321` and `script-workflow-child-runtime.ts:251-262`.
- **S2. Tool registry allowlist.** Precedent: the Omp allowlist (`omp.md:76`) and deny-by-default registration (`core/src/tool/native-tool-registry.ts:17-20`). In Realm mode register only tools that go through S1, and drop node_repl, stdio MCP, plugin installers, CUA/android/ios and workflow script runners unless they are re-homed.
- **S3. Agent-process launch.** `kanbanosAgentProcessManager.ts:1194-1270` is the single spawn of the CLI. Gate it so the CLI starts only after the Realm is `active` (or in explicit read-only mode), and so its env carries no tool secrets.
- **S4. Remote.** Between connect stages 2 and 3 (`connect.ts:194-202`), run a Realm preflight on the remote via `IRemoteBackend.exec`, then launch the remote CLI with S1 pointing at the remote daemon socket.
- **S5. Static guard** (engineering test, allowed by `KB/AGENTS.md:27`): no `child_process`, `worker_threads`, `node-pty` or `node:fs` outside an enumerated allowlist in `apps/kanbanos-cli/packages/{core,adapters,bootstrap}`. Without S5 the "no un-isolated path" claim is not enforceable.
- Optional defence in depth (Linux): start the host-side CLI itself under the Landlock launcher used by `realm ssh-session` (`landlock-rules.ts:8-18`) with `REALM_*` scrubbed. The CLI needs LLM egress, so whether Landlock TCP rules are usable there is UNKNOWN.

## 4. Draft ADR

Context: KanbanOS (AGPL) must run agent tools in Realm (AGPL), keep LLM credentials host-side, and support Swarm subagents and remote targets.

### D-1 Topology

The agent loop (LLM calls, provider keys, session state) stays host-side in `kanbanos-cli`. Tools execute in the Realm via S1. Running the whole CLI inside the sandbox is rejected: Realm passes no env (`openshell.ts:5-7`), launches only AgentOS, and it would put provider keys in the sandbox.

### D-2 One Realm per session

Realm identity is the workspace root (gap 1). Therefore each KanbanOS session gets a session-private working tree (a git worktree that is a SIBLING of, never inside, other sessions' trees) and one Realm bound to it. Non-git workspaces: fallback UNKNOWN (copy vs shared Realm). Session end calls `sendDown`. `graphId` = KanbanOS session/run id; whether `tenancy` can carry `workspaceIdentity` is UNKNOWN.

### D-3 Swarm subagents = child Realms

Each subagent gets its own sibling worktree and Realm (an overlapping tree would be `LOCK_CONFLICT`), launched with `up({graphId: parent graph})`. Child policy is equal-or-narrower: capabilities via rcap2 delegation (attenuation-only, `token-v2.ts:467-469`), expiry no later than the parent, `credentialAllow` and secrets as a subset. Per-child egress narrowing is NOT possible today (gap 4); the default is that children inherit parent egress, and narrowing needs an upstream Realm change. The parent merges child worktree results through git (Realm `reconciling/conflicted` graph states, `worktree-graph-substrate.md:39-52`). Fan-out is bounded by Realm capacity admission (`AR/docs/integration/capacity.md`); excess children queue.

### D-4 Lifecycle, lease, GC

| Phase            | Mechanism                                                                                                                                                                                                                                                                                            |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| create           | Window Host (owner of `remoteSessionId`, `overview.md:34`) calls `up` after `selectionOf(worktree)`; agent spawn waits for `active`                                                                                                                                                                  |
| attach/reconnect | every control request carries the selection; `up` is idempotent; daemon restart adopts verified containers (`reap.ts:1-12`, `runner-record.ts:1-8`)                                                                                                                                                  |
| suspend/resume   | NO native suspend (`states.ts`). "Suspend" = leave the sandbox running and drop the client; "resume" = reattach. Checkpoints (`api-reference.md:44-49`) are the durable fallback                                                                                                                     |
| destroy          | session end or user close -> `sendDown`; then delete the session worktree unless the user keeps it                                                                                                                                                                                                   |
| heartbeat        | Realm's health loop already probes every 10 s and logs 1/min (`sessions.ts:23-29`). KanbanOS adds a lease row per Realm (owner = Window Host pid + start ticks, renewed every 30 s) following the provably-gone owner rule of `workspace-binding.ts:10-12`                                           |
| GC               | A KanbanOS reconciler downs Realms whose lease is expired and whose session is terminal, and removes orphan worktrees. Realm has no idle TTL (gap 5). The boot spec says app quit sends NO `down` (`specs/five-tools-boot-runtime.md:12,72`); that stays true, and GC runs at next boot, not at quit |

### D-5 What crosses the boundary

- Stays host-side: LLM provider keys and tokens, OAuth state, Substrate credentials, `process.env` of CLI and Host. The sandbox gets no env by construction (`openshell.ts:5-7`).
- Crosses in: workspace files only (pinned root). Git credentials only through the broker with host+repo allowlist and TTL (`git-broker.ts:5-16`).
- Tool secrets: NO general mechanism exists. Proposed: a per-tool allowlist `tool -> [secretName]` resolved host-side and injected per exec as an in-memory file/env that exists only for that call, redacted from output and audit (reuse `AR/src/audit/redact.ts`). Whether this needs an upstream Realm feature or a KanbanOS shim is UNKNOWN.
- Crosses out: stdout/stderr (capped), file bytes (read cap 1 MiB), audit lines.

### D-6 Remote environments

Realm runs ON the target host (Linux, rootless Podman 5, OpenShell, digest-pinned image).

- Connect stage 1 (`detect`) probes podman, openshell, realm and the image.
- Between stages 2 and 3, ensure the Realm daemon (same `ensure` semantics) and `up` the session worktree.
- Stage 3 launches the remote CLI wired to the remote daemon socket.
- Reconnect: remote disconnect already freezes IO and forbids local fallback (`overview.md:44`). On reconnect, re-`up` (idempotent), compare session id and root, and refuse on mismatch.
- SSH and WSL (Linux distro) are supported if the prerequisites pass. Docker target means nested Podman, UNKNOWN and unsupported by default. Server target (`kind: "server"`): UNKNOWN who owns the box.
- Secrets never go through `IRemoteBackend.upload`.

### D-7 Fail-closed

- Realm creation or attach failure, non-Linux platform, missing prerequisite, unreachable daemon, or state other than `active` => the session runs READ-ONLY / NO-EXEC (operator ruling for this build). Never a host fallback. Mapping: `REALM_NOT_ACTIVE/UNBOUND/STOPPING` (`policy-reference.md:50-53`).
- Read-only means `RealmFileSystemPort` allows stat/read/list/search inside the pinned root with the Realm credential denylist. Write, edit, apply_patch, bash, node_repl, MCP stdio, plugins and workflow scripts are not registered (S2). The UI shows the Realm state label, as Realm requires (`AR/AGENTS.md:17`).
- Mid-session `error`: in-flight exec fails and the session drops to read-only. Retry with bounded backoff; `unavailable` is not retried in a loop (boot spec state machine, `specs/five-tools-boot-runtime.md:37-48`).
- Operator exception: Realm may be OFF for the CURRENT dev session only. Proposed mechanism: env `KANBANOS_REALM=off`, honoured only when `KANBANOS_RUNTIME_ENV=development` (`kanbanosAgentProcessManager.ts:1235-1245`), never persisted, no UI toggle, no marker file, logged at `warn` and shown as a persistent banner. Modelled on `REALM_OMP_SANDBOX` (`extension.ts:89-94`) minus its marker file. Production builds ignore it.

### D-8 Policy baseline

- `mode: fail-closed` and `capabilityTokens.mode: enforce`.
- `shellEnabled: true`: the argv form is equivalent, and the shell flag is not a boundary (`policy-reference.md:216-220`).
- `egressAllow` is an operator-set list (package registries, git host) and excludes LLM endpoints.
- `gitCredentials` stays off until enabled per repo.
- `workspaceRoots` is the session worktree parent only, never `/` (residual R7, `policy-reference.md:112`).

## 5. Negative tests (engineering/E2E; no app unit tests per `KB/AGENTS.md:27`)

1. **FS escape:** `..`, absolute path, symlink to `/etc` and to `~/.ssh`, via read/write/edit/list AND via `bash cat`; hardlink; `/proc/self/root`. Expect `PATH_ESCAPE`, `CREDENTIAL_PATH_DENIED` or EACCES. Reuse Realm suite rows a-symlink, a-absolute, a-dotdot (`containment.md:14-16`).
2. **Cross-realm:**
   - Session A cannot read or write B's worktree, scratch or state dir.
   - A token for sid A is refused on B.
   - An overlapping tree is refused with `LOCK_CONFLICT`.
   - A child cannot widen a delegated token (expect `SCHEMA_INVALID`, `token-v2.ts:467-469`).
   - A sibling subagent cannot see another child's worktree.
3. **Secret read:**
   - `env`, `/proc/*/environ` and `printenv` in the sandbox contain no provider key and no `KANBANOS_*` host vars.
   - Planted `.env`, `.npmrc` and `.git-credentials` are denied.
   - A secret granted to tool X is absent for tool Y and after the call.
4. **Egress:** host not in the allowlist, raw IP, `169.254.169.254`, RFC1918, loopback, DNS to an attacker domain, IPv6; an allowed host passes. Note that Realm's own f-egress row is only a stub today (`containment.md:12-21`).
5. **Fail-closed:** kill the daemon, stop the container, break the image digest, run on non-Linux, remove podman. Expect write/exec refused, reads only, no host process spawned (assert with a process-tree spy), and the UI label showing disconnected. Remote: drop SSH mid-exec and expect no local fallback.
6. **No un-isolated path:**
   - The S5 static guard passes.
   - Runtime probe that `node_repl`, stdio MCP, plugin install and workflow script tools are unregistered in Realm mode.
   - `dangerouslyDisableSandbox` is rejected.
7. **Dev override:** `KANBANOS_REALM=off` is ignored in a production env and honoured only in dev, with banner and audit line.
8. **Lifecycle:** after an app crash and reboot, the running Realm is adopted; an expired lease is reaped; no orphan containers (`podman ps` label `io.realm.managed`) or worktrees remain.
9. **Capability honesty:** exec longer than 30 s, background task, PTY and binary write return typed refusals, not silent truncation.

## 6. Open questions and UNKNOWN

- Current Realm behaviour for exec writing `/workspace`, `pnpm install` and `git` (gap 6), and the outcome of Realm phases 100-102 (`AR/.planning/phases/100-sandbox-home-policy`).
- Whether Podman 5.x, OpenShell and the image exist on the operator machine (the containment doc records Podman 4.9.3 on a dev host, `containment.md:12`).
- Whether `Tenancy` or a new policy overlay can carry per-session egress and credentials (gap 4).
- How the subagent runtime builds its deps (`core/src/subagent/runner.ts:1739-1755` only partly read).
- The architecture overview says at most one chat CLI per workspaceKey (`overview.md:50`), while `create-app.ts:618` says one app per session. Reconcile before binding Realm to "session".
- Windows/macOS: Realm is Linux-only (`AR/AGENTS.md:22`), so those platforms are read-only/no-exec unless a different backend is approved.

## 7. Decisions needed from the operator (recommended default)

1. **Realm identity:** a session-private sibling git worktree per session and per subagent. Default: yes. A non-git workspace stays read-only until a copy strategy is approved.
2. **Extend the vendored agent-realm** for exec (cwd, env, stdin, timeout over 30 s, background, binary write) and a per-session policy overlay. Default: yes, as an upstream lane. Until then, Bash background and long runs return typed refusals.
3. **Child egress narrowing.** Default: children inherit parent egress now; narrower egress waits for the upstream policy overlay.
4. **Non-Linux and missing-prerequisite behaviour.** Default: read-only/no-exec per your note, a clear UI label, no retry loop.
5. **Remote targets.** Default: Realm on the remote host; SSH and WSL supported; Docker and Server targets read-only until designed.
6. **Dev-only off switch:** `KANBANOS_REALM=off` plus development runtime env plus banner, nothing persisted. Default: yes.
7. **Model-triggered host spawners** (node_repl, stdio MCP, plugin installers, CUA/android/ios, workflow scripts). Default: unregistered in Realm mode, re-homed one by one later.
8. **Human UI terminal and Git panel** stay on the host (not model-driven). Default: allowed, but model tools may never write to the PTY.
9. **Add a `kanbanos` host id** and capability profile to Realm. Default: yes (`policy.schema.json:59` lists `zcode`, not `kanbanos`).
10. **Secrets:** per-tool allowlist injected per call. Default: build in a KanbanOS shim first, upstream later.
11. **Lifecycle:** no `down` at app quit; reconcile at boot using lease rows. Default: yes (matches `specs/five-tools-boot-runtime.md:12,72`).
12. **Webfetch/websearch** stay host-side behind the existing egress guard. Default: yes.
13. **Read-only mode source:** reads go through Realm `read`/`list` (Realm may be down) or a host read-only port. Default: host read-only port with the Realm credential denylist.

## 8. Proposed file ownership for an implementation lane

- `packages/realm-client/**` (new): daemon client wrapper, lease/GC reconciler, state mapping, host-id and token handling.
- `apps/kanbanos-cli/packages/adapters/src/realm/**` (new): `RealmExecutionPort`, `RealmFileSystemPort`, and the read-only port.
- `apps/kanbanos-cli/packages/bootstrap/src/app/create-app.ts`, `workflow-facade.ts`, `script-workflow-child-runtime.ts`: S1 injection points (the three construction sites only).
- `apps/kanbanos-cli/packages/core/src/tool/native-tool-registry.ts`, `tool/registry.ts`, `subagent/runner.ts`: S2 allowlist and child Realm wiring.
- `packages/services/src/kanbanos-agent/kanbanosAgentProcessManager.ts`: S3 gate.
- `packages/server/src/remote/connect.ts`, `backend.ts`, plus new `remote/realmPreflight.ts`: S4.
- `packages/desktop/src/main/index.ts` (boot hook per spec) and `packages/desktop/src/host/**` (lease owner, UI state events); `packages/ui` (status label).
- `packages/shared/src/kanbanos-protocol/index.ts`: Realm state and refusal types.
- `specs/realm-isolation.md` (new, required before code per `KB/AGENTS.md:3`) and the S5 engineering test under `apps/kanbanos-cli/tests/`.
- Vendored `agent-realm` submodule changes, as a separate lane: `src/contract/tools.schema.json`, `src/tools/dispatch.ts`, `src/core/policy.schema.json`, `src/host/types.ts`.I could not write `.planning/phases/00-discovery/realm-design.md`. The glob confirms the directory does not exist. Every realm tool I have returns `POLICY_DENIED` (`write`, `edit`, `exec`, `bash`, `status`, `read`, `list`). `yield` is no longer in my tool list, so I could not submit the item through it either. The full ADR markdown is in my previous message; please write it to that path.

1. **Realm identity is the workspace root, not the session.** Concurrent sessions must have disjoint trees, and overlap fails with `LOCK_CONFLICT`. "One Realm per session" therefore needs a session-private sibling worktree, for subagents too.
2. **The execution seam is narrow.** The `ExecutionPort` and `FileSystemPort` injected at `create-app.ts:605-641` carry model tool execution, and the CLI spawn is at `kanbanosAgentProcessManager.ts:1270`. More than 25 other spawn and fs sites bypass those ports, including `node_repl`, stdio MCP, plugin installers and workflow runtimes. They need a registry allowlist plus a static guard test.
3. **Realm has gaps against what KanbanOS needs.**
   - Exec has no cwd, env, stdin or background support and a hard 30 s limit.
   - Policy is one document per daemon, so child Realms cannot get narrower egress today.
   - There is no lease or idle GC.
   - The host-id enum has `zcode` but no `kanbanos`.
   - Remote isolation has to run on the remote host, between connect stages 2 and 3 in `connect.ts`.
4. **Fail-closed and the dev override.** A Realm failure means a read-only, no-exec session with no host fallback. Realm may be off for the current dev session via `KANBANOS_REALM=off`, honoured only in a development runtime and never persisted.
5. **Operator decisions.** Section 7 of the ADR lists 13 decisions, each with a recommended default. Section 8 has the proposed file ownership for an implementation lane.I still can't write `.planning/phases/00-discovery/realm-design.md`. A fresh `read` probe was denied, as was my earlier `write`. All realm tools return `POLICY_DENIED`, and `yield` is no longer in my tool list, so I cannot submit the item.

The full ADR (about 150 lines, with 13 operator decisions and recommended defaults) is in my earlier message in this thread. Someone with a working write path needs to save it to that file.

The main findings, as before:

- **Realm identity is the workspace root.** Two sessions cannot share a tree (overlap fails with `LOCK_CONFLICT`), so "one Realm per session" needs a session-private sibling worktree, subagents included.
- **Execution seam:** `ExecutionPort` and `FileSystemPort` injected at `create-app.ts:605-641`, plus the CLI spawn at `kanbanosAgentProcessManager.ts:1270`.
- **Bypasses:** more than 25 other spawn and fs sites (`node_repl`, stdio MCP, plugins, workflow runtimes) bypass those ports and need an allowlist plus a static guard test.
- **Realm gaps:**
  - exec has no cwd/env/stdin/background support and a 30 s hard limit;
  - policy is one document per daemon, so child Realms cannot narrow egress;
  - there is no lease or idle GC;
  - the host-id enum has no `kanbanos`.
- **Fail-closed and dev override:** failure means read-only/no-exec with no host fallback. Realm off for the current dev session is `KANBANOS_REALM=off`, honoured only in a development runtime and never persisted.I could not write `.planning/phases/00-discovery/realm-design.md`. Every realm tool I have returns `POLICY_DENIED` (`write`, `edit`, `read`, `exec`, `bash`, `status`). This includes a final write of a short stub just now, and a message to `agent://Main` earlier. The `yield` tool is also no longer in my tool list, so I cannot submit the item.

The full ADR text (about 150 lines) is in my earlier message in this thread, for Main to save at that path. Its main findings:

1. **Realm identity is the workspace root, not the session.** Concurrent sessions must have disjoint trees. One Realm per session (and per subagent) therefore needs its own sibling worktree.
2. **The execution seam is narrow.** The `ExecutionPort` and `FileSystemPort` injected at `create-app.ts:605-641` carry model tool execution, and the CLI spawn is at `kanbanosAgentProcessManager.ts:1270`. More than 25 other spawn and fs sites bypass those ports and need a registry allowlist plus a static guard test.
3. **Realm has gaps against what KanbanOS needs.** Exec has no cwd, env, stdin or background support and a 30 s hard limit. Policy is one document per daemon, so child Realms cannot get narrower egress. There is no lease or idle GC. The host-id enum has no `kanbanos`.
4. **Fail-closed and dev override.** A Realm failure means a read-only, no-exec session with no host fallback. Realm off for the current dev session is `KANBANOS_REALM=off`, honoured only in a development runtime and never persisted.
5. **Operator decisions.** Section 7 of the ADR lists 13, each with a recommended default.
