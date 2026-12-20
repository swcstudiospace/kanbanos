# agent-realm: upstream change requests from KanbanOS

KanbanOS never edits `connectors/realm` (a pinned submodule,
`b9ff3282c163a72d0275b321b01a914af748a2ae` in `connectors/connectors.lock.json`). The gaps
below were verified against that pin during the Realm isolation work
(`specs/realm/realm-isolation.md`); each is a proposal for the agent-realm repository.

## UR-1: Exec contract — cwd, env, stdin, timeout, background, PTY

The frozen tool schema (`src/contract/tools.schema.json`, `exec`) accepts only `{argv}` or `{shell: true, script}`, and the dispatcher hard-caps a call at 30 s (`src/tools/dispatch.ts`). KanbanOS's `ExecutionPort` callers legitimately request a cwd inside the worktree, per-call env, stdin, longer timeouts and background tasks; until this lands, KanbanOS returns typed refusals for all of them (never host fallback). Requested: optional `cwd` (workspace-relative, canonicalised like paths), `env` (explicit map, still never inherited from the host), `stdin` (capped), `timeoutMs` above 30 s with the in-sandbox watchdog as enforcer, a background handle (`start`/`snapshot`/`cancel`), and PTY as a separately gated capability.

## UR-2: Per-session policy overlay

Policy (`egressAllow`, `credentialAllow`, `workspaceRoots`, `shellEnabled`) is one document per daemon, so a Swarm child cannot get narrower egress than its parent. Requested: an attenuation-only overlay at `up` time (subset of the daemon policy, never a superset), carried by `up({graphId, tenancy})` or a sibling parameter.

## UR-3: File tools — stat, mkdir, remove, search

The tool surface has `read` / `write` / `edit` / `list` but no stat, mkdir, remove, glob or text search, so KanbanOS's `FileSystemPort` refuses those operations in Realm mode. Requested: `stat` (kind, size, mtime), `mkdir`, `remove` (file only, denylist-checked), and a capped `search` (glob + text) executed inside the sandbox (the host-side ripgrep worker is exactly the bypass Realm mode exists to close).

## UR-4: Binary write and large read

`write` takes a string and `read` caps at 1 MiB with content returned inline. Requested:
a byte-safe write (base64 or chunked) and offset/length reads so range reads do not need a
full capped read on the KanbanOS side.

## UR-5: Idle TTL / lease primitives

There is no idle TTL, lease or GC beyond startup reap/adopt and `down`; KanbanOS keeps its own lease rows and reconciler (`packages/realm-client/src/lease.ts`). Requested: an optional per-session idle TTL in policy, and a `down --if-idle` style conditional teardown so a host reconciler and the daemon cannot race.

## UR-6: `kanbanos` host id

`HOST_IDS` (`src/core/policy.schema.json`) is a closed enum containing `zcode` but no
`kanbanos`. Requested: register `kanbanos` with a capability profile matching the Omp
plugin's (attach on session start, fail-closed tool allowlist).

## UR-7: CLI parity with `DaemonClient`

The daemon client supports `up({graphId, tenancy})`; the CLI's `up` accepts only `--workspace`, so KanbanOS's CLI-based client cannot pass its session/run id as `graphId`. Requested: `realm up --graph-id <id>`, and a machine-readable `--json` status output (today `realm status` renders the status value as JSON only on the success path and prints bare catalogue codes on refusals, which clients must scrape).

## UR-8: Tool dispatch over the CLI

There is no one-shot CLI subcommand for a single tool call (dispatch exists via the daemon socket, MCP and ACP only); KanbanOS injects its tool transport (`RealmToolCaller`) for this reason. Requested: `realm tool <name> --json <input>`, or a documented stable NDJSON `tool` method shape on the control channel (request envelope, selection, correlation id) that external clients may rely on.

**Closed client-side (Dual-Harness Wave 3, 2026-12-20).** The realm plugin now supplies a real `RealmToolCaller`: a held labelled MCP connection (`realm mcp --workspace <ws> --host <label>`, JSON-RPC initialize → status-tool settle poll → tools/list discovery → tools/call) injected through `RealmCliClientOptions.toolCaller`. The one-shot CLI subcommand remains an upstream nice-to-have and is no longer a blocker. Evidence (receipted positive invocations, negative no-session proof, blocked-surface probe, live discovery fingerprint): `.planning/phases/02-dual-harness/wave3-realm-plugin.md` and `.planning/phases/02-dual-harness/wave3-ur8-evidence.json`.

## UR-9: Re-probe of sandbox workspace writability

The 2026-12-15 probe (earlier Realm build) found exec running as uid 1001 with
`/workspace` root-owned 755 (exec could not write), no `.git` and no `gh` in the image.
Requested: a published receipt for the current line covering exec write to `/workspace`,
`git` availability, and package-install egress to an allowlisted registry.

**Re-probe 2026-12-20 (Dual-Harness Wave 3, live agent-realm 0.18.51):** on scratch workspace
`/root/src/ur9-scratch-1797777244` exec ran as `uid=1001(sandbox)`; `/workspace` was root-owned
mode 755; creating `/workspace/ur9-proof.txt` failed with `Permission denied`; `git version 2.39.5`
is present, no `.git` in the non-git workspace; `gh: not found`. Receipt:
`.planning/phases/02-dual-harness/wave3-realm-plugin.md` (STEP 0 §O3). UR-9 remains open.
