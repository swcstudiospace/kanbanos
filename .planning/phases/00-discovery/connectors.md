<!-- Discovery output (connectors), captured from subagent transcript; write access to the repo was denied inside the agent sandbox so the parent persisted it. Claims cite file:line read by the agent; verify before relying. -->

Now swarm commands and extension API.I could not write `.planning/phases/00-discovery/connectors.md`. Every write I tried (`.planning/...`, `.planning/realm-staging/...`, the workspace root) came back `POLICY_DENIED`. `bash`, `exec`, `read` on absolute paths, `list` and `status` were denied too, and `yield` was withdrawn mid-run. The full document is below so Main can save it verbatim.

I used `glob` and `grep` on absolute paths, including the `.git/config`, `.git/HEAD` and `refs/heads/*` files. `git log` and dirty-state checks were not possible, so those are UNKNOWN. Nothing was executed.

---

# Discovery 3: Five connector surfaces

## 0. State already on disk in KanbanOS

- KanbanOS is on branch `lane/connectors` (`kanbanos/.git/HEAD:1`), not `main`.
- `kanbanos/.gitmodules:1-20` already declares five submodules, all `branch = main`. The URLs are all under `https://github.com/swcstudiospace/`:
  - `connectors/core` → `gsd-pstack.git`
  - `connectors/swarm` → `swarm.git`
  - `connectors/substrate` → `substrate.git`
  - `connectors/ultrathink` → `ultrathink.git`
  - `connectors/realm` → `realm.git`
- They are initialised and populated:
  - `kanbanos/.git/config` has the five `[submodule]` blocks.
  - `kanbanos/.git/modules/connectors/<n>/HEAD` is `ref: refs/heads/main`.
  - `connectors/<n>/.git` points at `gitdir: ../../.git/modules/connectors/<n>`.
  - Gitlinks appear in `.git/index` (binary grep hit). Whether they are committed is UNKNOWN.
- Submodule clone tips (`.git/modules/connectors/<n>/refs/heads/main:1`):

  | Connector  | Tip                                        |
  | ---------- | ------------------------------------------ |
  | core       | `5a1c401158cbef63bac3915ff0f09791839338d2` |
  | swarm      | `e46402b9972f0f85a5d6f477f64e3d3b93d3c85f` |
  | substrate  | `ed71d3d6560809043efe26ce40dab3e0acc8b4eb` |
  | ultrathink | `8e5cdc998d8b6d6cf050db1252cd47cdfd71f657` |
  | realm      | `b9ff3282c163a72d0275b321b01a914af748a2ae` |

- Tooling does not yet exclude `connectors/`. A grep for `connectors` in `pnpm-workspace.yaml`, `package.json`, `architecture-policy.yaml`, `knip.json`, `.oxlintrc.json`, `.prettierignore` and `.oxfmtrc.json` returned nothing.
  - `pnpm-workspace.yaml:1-6` lists only `apps/dev-docs`, `packages/*` and `apps/kanbanos-cli{,/packages/*,/tools/*}`, so connectors are correctly outside pnpm.
  - Whether lint, format, knip or the architecture check walk `connectors/` is UNKNOWN until run.
- KanbanOS is AGPL-3.0-only (`kanbanos/LICENSE:5-7`, `package.json:5`). All five connectors are AGPL, so there is no licence conflict.

## 1. Summary matrix (local checkouts in `/root/src/repos`; these differ from the submodule tips)

| Connector                      | Local origin (`.git/config:7`)       | Local HEAD                                        | Runtime / build                                                                          | License                              | Version                    |
| ------------------------------ | ------------------------------------ | ------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------ | -------------------------- |
| Core `gsd-pstack`              | `swcstudiospace/gsd-pstack.git`      | `main` @ `5a1c401…` (same as submodule tip)       | Python ≥3.11 + tornado; nested submodules; no build                                      | AGPL-3.0-only (`pyproject.toml:11`)  | 5.0.0 (`pyproject.toml:7`) |
| Swarm `agent-swarm`            | `swcstudiospace/swarm.git`           | `feat/loop-state-machine` @ `c8866cd6…`           | Python ≥3.12 + Rust/PyO3 (maturin), or `SWARM_PURE_PYTHON=1`; Bun for the omp extension  | AGPL v3 (`LICENSE:1-2`)              | 0.1.0 (`pyproject.toml:7`) |
| Substrate `agent-substrate`    | `swcstudiospace/agent-substrate.git` | `docs/v116-deploy-record` @ `e53a0952…`           | Bun 1.4.0 TS monorepo + Python tools; Postgres optional                                  | AGPL v3 (`LICENSE:1`)                | 0.1.0 (`package.json:3`)   |
| Ultrathink `claude-ultrathink` | `swcstudiospace/ultrathink.git`      | `main` @ `3b74d3b8…` (submodule tip is `8e5cdc9`) | Bun ≥1.2 TS; no build step (`bin/run-bun`)                                               | AGPL-3.0-or-later (`package.json:6`) | 1.21.2 (`package.json:3`)  |
| Realm `agent-realm`            | `swcstudiospace/realm.git`           | `feat/polyglot-sandbox-run-code` @ `f66b9812…`    | Node ≥22.13 + npm, TS → `dist/` (build required); Podman 5 + OpenShell 0.1.5, Linux only | AGPL-3.0-only (`package.json:5`)     | 0.18.12 (`package.json:3`) |

- **Extra remotes:** none. Each `.git/config` has only `[remote "origin"]`.
- **Substrate URL mismatch:**
  - The assignment names `swcstudiospace/substrate` as canonical.
  - The local origin is `agent-substrate.git` (`agent-substrate/.git/config:7`).
  - KanbanOS `.gitmodules:11` uses `substrate.git`, and that clone exists.
  - A GitHub rename or redirect is likely [INFERENCE].
- **Ultrathink naming:** its manifest says the repo is `claude-ultrathink` (`ultrathink.discovery.json:6`), while origin is `ultrathink.git`. The local `.git/config:4` has `bare = true` alongside a populated worktree, which I could not explain (UNKNOWN). Treat that checkout as non-authoritative.

## 2. Core: `gsd-pstack` (display name "Core", `README.md:9`)

- **What it is:** a thin superproject. Core says it never vendors its submodules, and it owns `omp-plugin/`, `core_app/` and CI (`README.md:11,22,48`).
- **Nested submodules** (`gsd-pstack/.gitmodules:1-8`):
  - `gsd-core` from `open-gsd/gsd-core`, branch `next`, pinned `bc63f54` (`README.md:19`).
  - `plugins` from `cursor/plugins`, branch `main`, pinned `86f7cde` (`README.md:20`).
  - KanbanOS therefore needs `git submodule update --init --recursive`. `omp-plugin/scripts/install.sh:15` does exactly that.
- **gsd-core** (nested, MIT):
  - It is `@opengsd/gsd-core` 1.24.0 (`gsd-core/package.json:2-3`, licence at `:58`) and needs Node.
  - Its bins include `gsd-mcp-server` (`package.json:10`).
  - `bin/gsd-mcp-server.js:11-16` is a stdio JSON-RPC MCP server exposing GSD commands and state IO.
  - `--no-prompts` (`:27`) stops hosts listing every command twice.
- **Embed paths:**
  1. **HTTP daemon:** `python3 -m core_app.server`.
     - Routes are `/health`, `/version`, `/dispatch` and `/checkpoints/capture|rollback` (`core_app/app.py:533-537`), plus `/ui` and `/ui/app.js|css` (`core_app/ui.py:80-81`).
     - A bearer token is required (`CORE_API_TOKEN`). Default bind is `127.0.0.1:8080`, and `CORE_REPO_ROOT` sets the repo (`docs/core/HTTP-BRIDGE.md:16-18`).
     - `/dispatch` subcommands, all read-only: `tools, route, runs, run-tree, events, trace, fanout-plan` (`:30-36`).
  2. **Slash-command and skill projection.** gsd-core already ships a ZCode capability (`gsd-core/capabilities/zcode/capability.json`).
     - `--zcode` installs skills (nested), commands (flat) and agents into the config home with prefix `gsd-` (`:25-47`).
     - The config home env var is `ZCODE_CONFIG_DIR` (`:13-18`), and `commandStyle` is `"slash-hyphen"` (`:80`).
     - Installer flags are `--zcode`, `--global` and `--config-dir/-c` (`gsd-core/bin/install.js:1158,1074,1371`). `--config-dir` cannot combine with `--local` (`:16160`).
     - There is no `kanbanos` capability, and submodule content must not be edited.
  3. **stdio MCP:** `gsd-mcp-server`, as above.
- **Slash commands:** 73 files in `gsd-core/commands/gsd/*.md`, exposed as `/gsd-<name>`.
  - Examples: `help, config, new-project, plan-phase, execute-phase, autonomous, ship, quick, debug, health, ns-context, autopause, capture, audit-fix, add-tests`.
  - Agents are `gsd-core/agents/gsd-*.md`, with `*.compact.md` variants.
  - A Pi skills mirror is at `gsd-core/pi/package-skills/gsd-*/`, and the Pi extension at `gsd-core/pi/gsd.cjs:1-30`.
- **`gsd-poteto` is not defined in `gsd-core/`.** The only `poteto` hit there is `docs/research/talk-slop-applied-to-ci-redesign.md:82`. It lives in `omp-plugin/`:
  - `omp-plugin/commands/gsd-poteto.md:1-13`: `name: gsd-poteto`, `requires: [cleanup, phase, progress]`, args `--from/--to/--only/--interactive/--converge`.
  - `omp-plugin/skills/gsd-poteto/SKILL.md:1-4`.
  - `omp-plugin/skills/gsd-poteto/worker-omp.md`.
- **The poteto workflow path is an installed location.**
  - Both files execute `@~/.agents/gsd-core/workflows/autonomous.md` (`commands/gsd-poteto.md:33`; `SKILL.md:25` uses `$HOME`).
  - The gsd-core counterpart is `gsd-core/commands/gsd/autonomous.md`.
  - `install.sh` only symlinks the skill to `~/.agents/skills/gsd-poteto` (`:6,9,26`) and pip-installs requirements (`:38-41`). It does not install gsd-core.
  - KanbanOS must either install gsd-core (embed path 2) or rewrite that path.
- **Subcommand registry:** `omp-plugin/registry/tools.json` has 50+ entries (`ralph-milestone`, `ralph-exec`, `verify-uat`, `execute-wave`, `ci-ship`, `watch-pr`, `quick-fanout` (kind `swarm`), `review-fix`, … `fanout-dispatch`). The runner is `omp-plugin/scripts/runner.py`. The command text still says "28 registered tools" (`gsd-poteto.md:38`), which is stale.
- **Health and version:** `GET /health` and `GET /version` (`app.py:533-534`), and `core_app/__init__.py` sets `__version__ = "5.0.0"`.
- **Build:** no compile step; `pip install -r requirements.txt` (`tornado==6.4.1`). gsd-core needs Node (`.nvmrc` present).
- **Noise:** `omp-plugin/providers/muse-app/` is a non-working Muse provider skeleton (`README.md:1-6`).

## 3. Swarm: `agent-swarm`

- **Embed paths:**
  1. **omp extension:**
     - `omp/package.json:6-8` declares `"omp":{"extensions":["./src/index.ts"]}`.
     - The factory is `omp/src/index.ts:32-50`. Types are structural against `@oh-my-pi/pi-coding-agent` 18.12.1 (`omp/src/omp-api.ts:1-9`).
     - Kill switch: `SWARM_DISABLED=1` (`index.ts:36`).
  2. **stdio MCP:** `scripts/swarm_mcp.py:1-16` exposes read-only `swarm_status`, `swarm_health` and `swarm_results`. `SERVER_INFO` is `{"name":"agent-swarm","version":"0.1.0"}` (`:39`).
     - The existing `.mcp.json:3-6` hard-codes `/root/src/repos/agent-swarm/scripts/swarm_mcp.py`. It is not portable; do not reuse it.
  3. **CLI / Python:**
     - `scripts/swarm_run.py` (`--repo`, `--once`, `--max-turns`, `:3847-3863`).
     - `scripts/orch_status.py` (`--transition`, `--ingest`, `:541-543`).
     - Per-agent `scripts/*_check.py`.
- **Registered omp tools** (`omp/src/tools.ts:247-548`): `swarm_status, swarm_assignment, swarm_plan, swarm_ingest, swarm_transition, swarm_gate, swarm_catalog, swarm_tool_call`.
- **Slash commands** (`omp/src/index.ts:44-50`):
  - `/swarm`, `/swarm-status`, `/swarm-health` and `/swarm-results` (the last three read-only).
  - `/realm` (`omp/src/realm_command.ts`), which shells out to the Realm CLI.
  - `/swarm` is limited to the top-level session and refuses in plan mode (`commands.ts:339-340`).
- **Agents:** 30 (A01 ORCH … A30 CUSTODY, `README.md:34-50`).
  - They live in `.claude/agents/a01-orchestrator.md … a30-custody-compliance.md`, mirrored in `omp/agents/*.md`. The roster is `agents.json`.
- **Skills:**
  - `skills/aNN-<role>/SKILL.md` ×30, plus `skills/orchestrate/SKILL.md` and `skills/substrate-brief/SKILL.md`.
  - omp-scoped skills: `omp/skills/swarm-*` (status-reporting, self-verify, scratchpad-protocol, rework-intake, provenance-trust, open-questions, lease-discipline, handover-intake/emit, escalation-takeover, cooperative-cancel, dod-evidence) and many `omp/skills/aNN-<role>--<procedure>/`.
- **Health and version:** the `swarm_health` MCP tool (`swarm_mcp.py:42,220`), `/swarm-health`, and `scripts/substrate-healthcheck.sh`.
- **Build:**
  - `pyproject.toml:1-3,15-21` uses maturin with a PyO3 abi3 extension, `swarm._native`. It is required unless `SWARM_PURE_PYTHON=1` (`swarm/__init__.py:1`).
  - A prebuilt `swarm/_native.abi3.so` sits in the local checkout. A fresh submodule clone is not guaranteed to have it.
  - The Rust workspace has about 25 `crates/gsd-*` crates plus `rust-toolchain.toml`. The only Python dependency is PyYAML (`pyproject.toml:10`).
- **Substrate coupling:** soft, over MCP (`.mcp.json:7-12`). The README says "No swarm runtime behaviour depends on it today" (`README.md:23-32`).

## 4. Substrate: `agent-substrate`

- **Embed paths:**
  1. **HTTP MCP + REST daemon:** `bun packages/mcp-server/src/index.ts` (`package.json:26`, script `mcp`).
     - Default `127.0.0.1:7410` (`packages/mcp-server/src/config.ts:1291-1292`; override with `SUBSTRATE_HOST/PORT`).
     - MCP at `/mcp` (`agent-swarm/.mcp.json:7-12`). Bearer auth uses `SUBSTRATE_TOKEN_<SURFACE>` (`server.ts:596`).
     - The server is `McpServer({name:"substrate",version:"0.1.0"})` (`mcp.ts:637`).
  2. **CLI:** `bun packages/cli/src/index.ts` (`package.json:27`, script `substrate`).
  3. **Host projectors:**
     - Config writers at `packages/projector/src/{zcode,cursor,grok,muse,agent-plugins,skills,skills-sync,swarm-workspace}.ts`.
     - `zcode.ts:1-24` writes `mcp.servers["substrate-mcp"]` into `~/.zcode/cli/config.json`. It uses strict keys `type,url,headers,enabled` and refuses symlinks and workspace paths. It is a pattern to copy, not reusable verbatim, because the zcode path is hard-coded.
  4. **omp extensions** (`packages/projector/omp/`):
     - `substrate-status.ts` registers `/substrate` (`:17,140`) and uses bus channel `substrate:status` (`:148`).
     - `substrate-skills.ts`, and `mcp-entry.ts` (`OMP_MCP_SERVER_NAME="substrate"`, `:24`).
     - The default token dir is `/etc/substrate/tokens` (`substrate-status.ts:165`).
- **MCP tools** (`mcp.ts`, first 50 of more, lines 646-2564):
  - `memory_brief, session_context, session_snapshot, memory_write, memory_search, memory_recall, memory_pending, checkpoint_verify, memory_verify, memory_provenance, session_checkpoint, session_rollback_plan/_commit`
  - `events_emit, events_dead_letter_list/_replay, events_query, events_verify`
  - `graph_get/_frontier/_node_history/_blocked_by/_health/_trace/_node_trace/_replay, train_citation, contract_registry`
  - `htil_ask/_answer/_queue, actions_work_order_open/_claim/_complete/_fail, actions_queue, corpus_*, conformance_*`
  - `graph_register/_bind/_claim/_heartbeat/_release/_complete`
- **Slash commands and skills:**
  - `/substrate`.
  - `packages/miner/skills/substrate-skill-miner/SKILL.md:2-3` is the only SKILL.md found. There are no `commands/*.md`.
- **Health and version:**
  - `GET /healthz` reports store reachability, breakers and ledger coverage, and is open without auth.
  - Also `/livez`, `/metrics`, `/slo`, `/slo/history` (`server.ts:15,29`).
  - `SUBSTRATE_HEALTHZ_CACHE_MS` defaults to 5000 (`config.ts:756`).
- **Build and runtime:**
  - `bun@1.4.0` (`package.json:6`) and `bun install`. The Python suites also need `uv` and pytest (`AGENTS.md:17`).
  - Several tools answer "not configured" without `SUBSTRATE_PG_URL` (`mcp.ts:1668,1703,1755,1900`), so a local run without Postgres is degraded.
  - The full design assumes Greptime, Timescale, Dragonfly, Hindsight and LightRAG on Railway behind Tailscale (`README.md:11-14`).
  - Which tools work without Postgres is UNKNOWN.
- **Oddities:** the top level contains files named `placeholder` and `Main`, plus `.env.example`. Inspect them before vendoring.

## 5. Ultrathink: `claude-ultrathink`

- **Embed paths:**
  1. **stdio MCP connector:** `bin/ultrathink-connector` (`:4,16`) runs `services/ultrathink/stdio/main.ts`. It is newline-delimited JSON-RPC with a 1 MiB line cap (`stdio/server.ts:5,14`). This is the best fit for KanbanOS.
  2. **Central HTTP MCP gateway:** `bin/ultrathink-mcp serve|auth|check` (`:4,15`) runs `src/mcp/cli.ts`, with `src/mcp/{oauth,relay,store,sse,providers}.ts`.
  3. **CLIs:** `bin/ultrathink`, `ultrathink-init|kb|review|adapter|ship|grokbot|runtime-install` (glob of `bin/`). The `package.json:20-24` bin map declares only `ultrathink`, `ultrathink-mcp` and `ultrathink-review`.
  4. **Host entrypoints:**
     - omp host `src/host/omp.ts` and `.omp-plugin/marketplace.json` (`ultrathink.discovery.json:60-67`).
     - `.claude-plugin/{plugin,marketplace}.json`, `.muse-plugin/plugin.json`, `hooks/hooks.json`, `hooks/uplift.ts`.
- **MCP tools:**
  - `ultrathink_plan, _pending, _show, _answer, _status, _result` (`services/ultrathink/mcp/mcp.ts:184-261`).
  - Connector tools `ultrathink_graph, _sessions, _command, _cancel` (`tools-connector.ts:66-69`).
  - Server-only `ultrathink_uplift` (`mcp.ts:85`).
- **Slash commands:**
  - From `commands/*.md`: `ultrathink-on, -off, -status, -track, -skip, -quick, -skills`, and `realm` (`commands/realm.md:2-3`, "Show Realm sandbox state; attach or detach this workspace").
  - Registered by the omp host (`src/host/omp.ts:3130,3151,3169,3192`): `ultrathink-ui, ultrathink-recall, ultrathink-skills, ultrathink-swarm`.
  - MCP-derived slash names are `/ultrathink:<name>`, mapping to the tool `ultrathink_<name>` (`mcp/commands.test.ts:327-328`).
- **Skills:**
  - `skills/{poteto-autonomous, ultrathink-kickoff, ultrathink-ship, ultrathink-sync, ultrathink-cursor, ultrathink-plan, ultrathink-teach}/SKILL.md`.
  - About 60 vendored pstack skills under `adapters/pstack/skills/*`, including `swarm`, `poteto-help`, `teach`, `tdd` and `principle-*`.
  - No agents directory found (UNKNOWN).
- **Health and version:** the `ultrathink_status` tool, `ultrathink-mcp check`, `ultrathink.discovery.json`, and `package.json:3` (1.21.2).
- **Build:** none. Bun ≥1.2 (`package.json:18`) via `bin/run-bun`, with `bun.lock`. The bins set `ULTRATHINK_BUN_REQUIRED=1`.
- **Risks:**
  - The local checkout root contains `root.key`, `root.pem` and `intermediate.pem` (glob of the top level). Verify they are untracked before vendoring; `git ls-files` was not runnable here.
  - `.omp/config.yml:2` hard-codes `/root/src/repos/agent-swarm/omp`.
  - The trackers need Linear, Notion and Greptile credentials (`package.json:5`) and run degraded without them.

## 6. Realm: `agent-realm`

- **Embed paths:**
  1. **omp extension:** `./dist/src/omp/extension.js` (`package.json:30-34`), installed by `realm host install omp` through the shim `adapters/omp/index.js:1-10`.
  2. **stdio MCP/ACP:** `realm mcp` and `realm acp` (`src/cli/main.ts:65,981-984`).
  3. **Local daemon:** a Unix control socket (`controlSocketPath(stateDir)`, `main.ts:962`, `daemon/daemon.ts:333`) driven by the CLI. The CLI set is `init, up, down, status, doctor, heal, mcp, acp, ssh-session, anchor, audit, metrics, checkpoint, host, rollback` (`main.ts:65`).
- **MCP tools** (`src/contract/tools.schema.json:10-15`): `exec, run_code, read, write, edit, list`. These are generic names and will clash with host built-ins unless the MCP server name namespaces them.
- **Slash commands** (`src/omp/plugin.ts:205-215`): `/realm-retry, /realm-heal, /realm-down, /realm-up, /realm-off, /realm-on`. Realm registers no bare `/realm`.
- **Skills and agents:** none in the repo root. Host adapters are in `adapters/{omp,claude-plugin,muse-code,hermes-agent,prime-agent}`.
- **Host registry:** `zcode` is listed as `config-only` with home `.zcode` and its install recipe deferred (`src/host/runtimes.ts:297,415`; enum at `src/core/policy.schema.json:59`). There is no `kanbanos` host id.
- **Health and version:** `realm status` and `realm doctor` (`main.ts:155,187`); version 0.18.12. Policy is fail-closed by default: write and edit are refused with `REALM_NOT_ACTIVE` until the realm is up (`README.md:17`).
- **Build and runtime:**
  - `npm ci && npm run build` produces `dist/` (`README.md:30-35`). The package is private and never published (`:37`).
  - It needs Linux, cgroups v2, rootless Podman 5.x, and the OpenShell 0.1.5 CLI plus gateway (`README.md:23,44-48`). Linux is the only verified platform, while KanbanOS desktop targets Windows, macOS and Linux (`AGENTS.md`).
  - `src/autonogrammer/` and `src/desktop/` exist; their purpose is UNKNOWN.

## 7. KanbanOS extension seams the adapter must target (read, not changed)

- **Slash command shape:** `KanbanOSSlashCommand {name, description, inputHint?, source?: "builtin"|"custom"}` (`packages/shared/src/kanbanos-task-types-core.ts:428-434`).
  - Built-in names (`packages/shared/src/kanbanos-slash-command-help.ts:16-196`): `help, login, logout, compact, init, expert, effort, dwf, fork, locale, mcp, plugins, mode, model, new, resume, rewind, skill, goal, workflow`.
- **Discovery priority** (`apps/kanbanos-cli/docs/design/v2/extension-discovery-priority.md:17-50`):
  - Skill and command roots are ordered: configured, then `~/.kanbanos`, `~/.agents`, project, and finally enabled plugin-provided roots (last).
  - A duplicate command name is ignored, first wins, with a diagnostic (`:41`).
  - MCP map precedence is plugin < project < user < CLI (`:45-50`).
  - So a user file can shadow a connector command unless connector roots get a higher tier.
- **MCP config shape:** `McpServerConfig {type, url, command, args, env, headers, oauth…}` (`packages/shared/src/mcp.ts:30-39`); scopes are `common|user|workspace` (`:26`).
- **Plugin API:** types only, v1.4.0. `ctx.commands.register(...)` (`packages/plugin-api/README.md:25-27`, `package.json:3`).
- **User directories:** `~/.kanbanos/{skills,commands,agents}` (`packages/services/src/skill-sync/skillSyncService.ts:45`, `data-sync/commandDataSync.ts:80`).

## 8. Proposal

**8.1 Submodule paths.** Keep what is declared: `connectors/core`, `connectors/swarm`, `connectors/substrate`, `connectors/ultrathink`, `connectors/realm`. Core must be cloned `--recursive`.

**8.2 Pin policy.**

- Pin by gitlink SHA to the origin `main` tips in §0, not the local feature-branch checkouts. The swarm, substrate and realm local HEADs are unmerged branches.
- `.gitmodules branch = main` is for deliberate bumps only (`git submodule update --remote connectors/<n>`), never at install or in CI.
- Add `connectors/connectors.lock.json` with `{id, url, sha, version, license, entry, healthProbe}`. A script fails if a gitlink differs from the lock.
- Bumps land as separate PRs with the connector contract check.
- Never edit submodule contents (Core's own rule, `README.md:22`).
- Add `connectors/` to the oxlint, oxfmt, prettier, knip and architecture ignores.

**8.3 New package.** `packages/connectors`, with contracts in `packages/shared/src/connectors.ts` and the implementation in `packages/services/src/connectors/`. UI reads go through `packages/ui/src/hooks/`, per `AGENTS.md`.

```ts
type ConnectorId = "core" | "swarm" | "substrate" | "ultrathink" | "realm";
type ConnectorState = "ready" | "degraded" | "unavailable" | "starting";
interface ConnectorManifest {
  // static, from connectors.lock.json
  id: ConnectorId;
  displayName: string;
  submodulePath: string;
  pinnedSha: string;
  license: string;
  runtime: "python" | "bun" | "node";
  builtin: true;
  removable: false;
}
interface ConnectorStatus {
  state: ConnectorState;
  version?: string;
  reasons: string[]; // e.g. "podman missing"
  checkedAt: string;
  remediation?: string;
}
interface ConnectorSurface {
  // what it contributes, discovered not hand-listed
  slashCommands: KanbanOSSlashCommand[];
  skillRoots: string[];
  agentRoots: string[];
  mcpServers: Record<string, McpServerConfig>; // namespaced `connector-<id>-*`
}
interface ConnectorAdapter {
  readonly manifest: ConnectorManifest;
  prepare(ctx: { homeDir: string; stateDir: string; signal: AbortSignal }): Promise<void>; // idempotent build/projection
  surface(): Promise<ConnectorSurface>;
  start(): Promise<Disposable>; // spawn daemon/stdio child; no-op for pure projection
  health(signal: AbortSignal): Promise<ConnectorStatus>;
  stop(): Promise<void>;
}
```

Per-connector adapter plan:

- **Core:** `install.js --zcode --global --config-dir <kanbanos-managed-dir>` projection (reuses `ZCODE_CONFIG_DIR`), plus an optional `core_app.server` daemon and `gsd-mcp-server --no-prompts`.
- **Swarm:** stdio `swarm_mcp.py`, with a `SWARM_PURE_PYTHON=1` fallback when native is missing, plus agent and skill roots.
- **Substrate:** HTTP `bun run mcp` at 7410, health via `/healthz`.
- **Ultrathink:** stdio `ultrathink-connector`, plus the `commands/` and `skills/` roots.
- **Realm:** `node dist/src/cli/main.js mcp`, plus the `/realm-*` commands.

`removable: false` means no disable toggle in UI or config. `state` still reports `unavailable` honestly, for example Realm on macOS or Windows.

**8.4 Slash-command collision table.** Sources are §2-§6. All names are unique across connectors except the DUP rows.

| Name                                                                                       | Provided by                                                             | Status                                       |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- | -------------------------------------------- |
| `/gsd-*` (73, plus `/gsd-poteto`)                                                          | Core (`commands/gsd/*.md`, `omp-plugin/commands/gsd-poteto.md`)         | unique prefix                                |
| `/swarm`, `/swarm-status`, `/swarm-health`, `/swarm-results`                               | Swarm `index.ts:44-48`                                                  | unique                                       |
| `/realm`                                                                                   | Swarm `index.ts:50` and Ultrathink `commands/realm.md:2`                | **DUP** (both: Realm status/attach/detach)   |
| `/ultrathink-skills`                                                                       | Ultrathink `commands/ultrathink-skills.md:2` and `src/host/omp.ts:3169` | **DUP within one connector** (two surfaces)  |
| `/ultrathink-{on,off,status,track,skip,quick}`                                             | Ultrathink `commands/`                                                  | unique                                       |
| `/ultrathink-{ui,recall,swarm}`                                                            | Ultrathink omp host                                                     | unique                                       |
| `/substrate`                                                                               | Substrate `substrate-status.ts:17`                                      | unique                                       |
| `/realm-{retry,heal,down,up,off,on}`                                                       | Realm `plugin.ts:205-215`                                               | unique                                       |
| skills `swarm`, `poteto-autonomous`, `poteto-help` (Ultrathink) vs `/swarm`, `/gsd-poteto` | cross-connector word overlap, different kinds                           | WATCH                                        |
| KanbanOS built-ins (`/mcp /plugins /skill /workflow /goal /init /help …`)                  | `kanbanos-slash-command-help.ts`                                        | no collision today (connectors are prefixed) |

- First-wins dedupe is nearly silent (`extension-discovery-priority.md:41`).
- The Realm connector should own `/realm`. The Swarm and Ultrathink copies must be filtered in the adapter, because the submodules cannot be edited.
- MCP server names must be namespaced, because Realm's `exec/read/write/edit/list` and Substrate's `memory_*` would otherwise collide with built-ins. The KanbanOS built-in tool names are UNKNOWN.

## 9. Decisions needed from the operator

1. **Substrate remote.** Keep `.gitmodules` at `…/substrate.git` (the assignment's canonical name; the clone exists) even though the local origin is `agent-substrate.git`. **Default:** keep `substrate.git`, and verify the redirect with `git ls-remote` in CI.
2. **Pin target.** Pin to current origin `main` tips (§0) or to the local feature branches (swarm `feat/loop-state-machine`, substrate `docs/v116-deploy-record`, realm `feat/polyglot-sandbox-run-code`). **Default:** origin `main`; merge any local work you need first.
3. **What "non-disableable" means given runtime prerequisites** (Python 3.11/3.12, Bun, Node 22.13, Podman + OpenShell on Linux only). **Default:** always registered and shown, cannot be turned off, but `ConnectorStatus` may be `unavailable` or `degraded` with remediation; Realm gated to Linux.
4. **Prerequisite delivery.** System-installed runtimes or bundled bun/python. **Default:** detect system runtimes first, bundle bun for desktop later, and build connectors in CI into packaged resources.
5. **Slash-command ownership.** Realm owns `/realm`; suppress the Swarm and Ultrathink `/realm` and Ultrathink's duplicate `/ultrathink-skills`. **Default:** yes, filter in the adapter.
6. **Core install mechanism.** Reuse the gsd-core `--zcode --config-dir` projection (zero submodule edits) or write a KanbanOS-native reader of `commands/gsd/*.md`. **Default:** reuse the `--zcode` projection into a KanbanOS-managed dir. Also provide `~/.agents/gsd-core`, or rewrite the path in an adapter copy, for poteto's `@~/.agents/gsd-core/...` includes.
7. **Priority tier for connector skills, commands and MCP versus user files** (the doc puts plugin roots last). **Default:** add a builtin-connector tier ahead of user, so a user file cannot shadow `/gsd-*`, `/swarm` and so on.
8. **Realm host id.** Add `kanbanos` upstream (`policy.schema.json:59`, `runtimes.ts`, a Realm repo change) or project via MCP config only. **Default:** MCP-config projection now, upstream PR later.
9. **Secrets hygiene.** Confirm `claude-ultrathink` `root.key`, `root.pem` and `intermediate.pem` are not tracked on origin/main before pinning. **Default:** block the pin until `git ls-files` confirms.
10. **Substrate without Postgres or Greptime.** Accept degraded local mode (which tools work is UNKNOWN) or require a remote substrate URL and token. **Default:** configurable URL and token (`SUBSTRATE_TOKEN_<SURFACE>`), local spawn optional and degraded.

## 10. Proposed file ownership for an implementation lane

- `specs/connectors/**` first, per the `AGENTS.md` spec-first rule: contract, status states, collision policy.
- `.gitmodules`, `connectors/**` pins, and `connectors/connectors.lock.json` (gitlink changes only, no content edits).
- `packages/shared/src/connectors.ts`, plus its export in `packages/shared/src/index.ts`.
- `packages/services/src/connectors/**`: registry, five adapters, health supervisor, collision filter.
- `scripts/connectors-*.mjs` (init, build, verify-pins, health) and the root `package.json` script entries.
- Tooling excludes in `.oxlintrc.json`, `.oxfmtrc.json`, `.prettierignore`, `knip.json`, `architecture-policy.yaml` and `.architecture-baseline.json`: add `connectors/**` and a new module id.
- `packages/ui/src/hooks/` connector-status hook and UI list, only after the services contract lands. The `apps/kanbanos-cli/**` wiring path is UNKNOWN (`apps/kanbanos-cli/src` does not exist; the CLI uses `apps/kanbanos-cli/packages/*`).
- Not owned (other discovery lanes): provider porting from `oh-my-pi`, and auth.

---

**5-line summary**

1. **Blocked:** I could not write `connectors.md`; all writes were `POLICY_DENIED` and `yield` was withdrawn. The full document is above, ≈190 lines.
2. **Already on disk:** KanbanOS (`lane/connectors`) already has all five submodules at `connectors/{core,swarm,substrate,ultrathink,realm}`, with `.gitmodules` pointing at `swcstudiospace/{gsd-pstack,swarm,substrate,ultrathink,realm}.git` on `main`.
3. **Mismatches to resolve:** local Substrate origin is `agent-substrate.git`; the swarm, substrate and realm local checkouts are on unmerged feature branches; Ultrathink has key files in its checkout root.
4. **Embed paths:** Core runs a Tornado HTTP daemon plus `gsd-core` `--zcode --config-dir` projection, and `gsd-poteto` lives in `omp-plugin/`, not `gsd-core/`. Swarm, Ultrathink and Realm have stdio MCP; Substrate is HTTP `:7410`.
5. **Collisions:** `/realm` is registered by both Swarm and Ultrathink (Realm itself only registers `/realm-*`), and `/ultrathink-skills` is registered twice within Ultrathink. All five connectors are AGPL, compatible with KanbanOS (AGPL-3.0-only).Item 1 (connectors) could not be delivered as a file. I'm blocked on two things.

- **No write access:** every `write` and `edit` call, to `.planning/phases/00-discovery/connectors.md` and to two other probe paths, returned `POLICY_DENIED`. `bash`, `exec`, `list`, `status` and absolute-path `read` were refused too.
- **No `yield`:** the tool was withdrawn mid-run, so I cannot submit key 1.

The complete discovery document (about 190 lines, evidence-cited, with the five connector surfaces, collision table, proposed adapter interface, operator decisions and ownership list) is in my previous message. Main should save that body verbatim to the output path, or restore write access and I will write it.

The main findings are:

- **Submodules:** KanbanOS (branch `lane/connectors`) already has all five submodules populated under `connectors/{core,swarm,substrate,ultrathink,realm}`, pinned to the origin `main` tips listed in §0.
- **`gsd-poteto`:** it lives in `gsd-pstack/omp-plugin/` (`commands/gsd-poteto.md`, `skills/gsd-poteto/SKILL.md`), not under `gsd-core/`. Its `@~/.agents/gsd-core/workflows/autonomous.md` include depends on an installed gsd-core location, which `install.sh` does not install.
- **Slash-command duplicates:** `/realm` is registered by both Swarm (`omp/src/index.ts:50`) and Ultrathink (`commands/realm.md:2`). Realm itself only registers `/realm-*`. `/ultrathink-skills` is registered twice within Ultrathink.
- **Licences:** all five connectors are AGPL, compatible with KanbanOS (AGPL-3.0-only).
- **Risks:** the local Substrate origin is `agent-substrate.git`, not `substrate.git`. The Swarm, Substrate and Realm local checkouts are on unmerged feature branches. The Ultrathink checkout root holds `root.key`, `root.pem` and `intermediate.pem`; verify they are untracked before pinning.I'm blocked on item 1, and I can't submit it: `yield` is no longer available to me and every write is refused.

- **Writes refused:** `write` and `edit` to `.planning/phases/00-discovery/connectors.md` (and to `.planning/realm-staging/` and the workspace root as probes) all returned `POLICY_DENIED`, including a final retry just now. `bash`, `exec`, `list`, `status` and absolute-path `read` were refused as well.
- **Where the report is:** the full connectors document (about 190 lines, evidence-cited) is in my earlier message in this session, also reachable as `history://discovery-3`. Please save it verbatim to `.planning/phases/00-discovery/connectors.md`, or restore write access and I will write it.
- **Findings (full document above):**
  - KanbanOS (`lane/connectors`) already has the five submodules populated under `connectors/{core,swarm,substrate,ultrathink,realm}`.
  - All five connectors are AGPL, compatible with KanbanOS.
  - `gsd-poteto` lives in `gsd-pstack/omp-plugin/`, not `gsd-core/`.
  - `/realm` is registered by both Swarm and Ultrathink.Item 1 is blocked: I could not write `.planning/phases/00-discovery/connectors.md`, and I cannot submit it because `yield` is no longer available to me.

- **Writes refused:** every `write` and `edit` call returned `POLICY_DENIED`, including a final retry just now, and the earlier probes to `.planning/realm-staging/` and the workspace root. `bash`, `exec`, `list` and `status` were refused as well.
- **Where the report is:** the full ~190-line document is in my earlier message in this session, also reachable as `history://discovery-3`. Main needs to save it verbatim to the output path, or restore write access and I will write it.
- **Findings (full evidence in that document):**
  - KanbanOS on `lane/connectors` already has all five submodules populated under `connectors/{core,swarm,substrate,ultrathink,realm}`.
  - All five connectors are AGPL, compatible with KanbanOS (AGPL-3.0-only).
  - `gsd-poteto` lives in `gsd-pstack/omp-plugin/` (`commands/gsd-poteto.md`, `skills/gsd-poteto/SKILL.md`), not under `gsd-core/`.
  - `/realm` is registered by both Swarm and Ultrathink.
