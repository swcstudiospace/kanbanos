# Dual-Harness Wave 3 — Realm plugin (graduate @kanbanos/realm-client, close UR-8)

Programme: Dual-Harness — KanbanOS host, USSR stack plugins, Omega Prime peer (Space task 65).
Wave: 3 of 7. Branch: `lane/realm-plugin` (repo convention `lane/<topic>`, branched off `origin/main` `fac78718`; the brief's fallback `dual-harness/wave3-realm-plugin` was not used because the repo evidences `lane/*`).
Status: STEP 0 complete (this file opens with it). Build, conformance and UR-8 proof follow in the same PR; this section was committed before any build code.

## STEP 0 report (verify-first; §2.6)

### First-paragraph material divergences (repo/brief/contract; §2.0)

1. **Normative programme sources are not present in the accessible repo or host.** `CONTRACT.md` (programme, plugin contract v1.0.0), `plugin-manifest.schema.json`, `CENSUS.md` and `OWNERSHIP.md` do not exist anywhere under `/root/src/repos/kanbanos`, `/root/.agents`, `/root/.planning`, `/root/.gsd`, `/root/.omp`, `/root/src/repos/Omega-Prime`, `/root/src/repos/agent-swarm`, `/root/src/repos/pstack` or `/root/src/repos/gsd-pstack` (file-name search and content search). Linear holds the Wave 3 planning graph (`ut-3d040bb1ae-a2af1ef0`, issues SPE-52843 + SPE-52850…52856) but no contract/census/ownership document (`list_documents` queries return none). Notion is unavailable: `restricted_resource` — “Access to this workspace is limited because a payment failed.” Consequence: C-01's external schema validation cannot be run against the normative `plugin-manifest.schema.json`; this wave validates the copy-exact manifest with a structural validator in the plugin layer and records the missing external schema as a residue. The brief (which quotes the contract's shapes) plus the repo govern.
2. **Brief L4-i / §4.1 disable semantics are contradicted by the current repo (repo wins).** The repo made all five connectors user-toggleable in v2.0 (`specs/connectors/boot-wiring.md:9`, “owner ruling 2026-12-19; supersedes "cannot be disabled"”): `packages/connectors/src/contract.ts:4-8`, `registry.ts:136-174` (`setEnabled`), `connectors-boot/index.ts:209-250,376-400` (env/flag/config disable attempts become user toggles; log `kanbanos.connectors.toggle_applied`; disabled connector is never probed and reports `disabled` with the source), confirmed by tests (`packages/connectors/test/registry.test.ts:182-208`, `bootstrap/tests/connectors-boot.test.ts:224-245`). There is **no** `requestDisable`, **no** `kanbanos.connectors.disable_attempt_ignored`, and **no** `disable_attempt_ignored` warning. `specs/connectors/connectors-contract.md:7,26` is stale against the source. The plugin adds no new disable seam; it logs a `lifecycle.attempt` DISABLE_ATTEMPT event when the host's existing seams name `realm`, while the registry applies the repo's toggle.
3. **Pinned Realm vs live Realm drift.** The pinned submodule `connectors/realm` is at `b9ff3282c163a72d0275b321b01a914af748a2ae` (matches `connectors.lock.json`), package version **0.18.12**, **18 tools** (`tools.schema.json`: no `git`) and **no `dist/`** (so `RealmCliClient`'s hard-coded `<repoRoot>/connectors/realm/dist/src/cli/main.js` does not resolve in this checkout). The live CLI `/usr/local/bin/realm` wraps `/root/src/repos/agent-realm/dist/src/cli/main.js` (agent-realm **0.18.51**, HEAD `5eb302d4`), whose schema has **19 tools** — the pinned 18 plus `git`. The live `realm mcp` baseline reports `serverInfo {name:"agent-realm", version:"0.18.51"}`, 19 tools (matches the census count; version drifted from 0.18.20). The live `git` tool's 11 ops are `status, diff, log, branch_list, branch_create, checkout, add, commit, fetch, pull, push` (the brief §5.4 listed `show`/`worktree_list`/`rev-parse` instead of `fetch`/`pull`/`push`; live schema governs input validation).
4. **Host label / UR-6.** `kanbanos` is absent from `HOST_IDS` in both pinned and live `src/core/policy.schema.json` (23 ids: omp, claude, opencode, kilo, codex, copilot, antigravity, cursor, windsurf, augment, trae, qwen, hermes, codebuddy, cline, kimi, kimi-code, zcode, pi, muse-code, muse-ssh, prime-agent, grok-build). `realm host status kanbanos` → `realm host: unknown host: kanbanos` (exit 2). `muse-ssh` is present (`config-only`, `mcp-config`, `recipe: ready`, installed). The manifest's `surface.identity.host_label: "muse-ssh"` stands; UR-6 remains open.
5. **UR-9 (scratch sandbox, current line).** Receipt below: writes inside the sandbox fail (uid 1001 vs root-owned `/workspace` mode 755), git 2.39.5 is present, `.git` is absent in a non-git scratch workspace, `gh` is absent. The kanbanos workspace's sandbox session is active (`realm status --workspace /root/src/repos/kanbanos` → snapshot.state `active`, reason `container running`, sessionId `p47963fa2f85d`); the proof's `write`/`read` tools run host-side (root-owned mode 600 per §5.7), so UR-9's exec-write failure does not block §6.
6. **Draft vs merged realm-client tree.** All drafted files exist; six extra files are present: `src/CONTRACT.md`, `src/contract.ts`, `src/contract.example.ts`, `src/module.ts`, `src/ports-base.ts`, `src/ports-fs.ts` (ports.ts split for the repo source-size policy; contract/module files are architecture-governance artifacts). Initial commit `ad34d016` differs from HEAD only in `src/lease.ts`, `src/ports.ts`, `src/ports-fs.ts`, `test/lease.test.ts`, `test/ports.test.ts`, `scripts/check-realm-bypass.mjs` (review rounds 1–2, `19898353`/`169a341f`); the remaining drafted files are identical. Fresh baseline: `pnpm test` **5 files / 59 tests passed**, `pnpm typecheck` **exit 0** (draft-era claim 59 reconciled).
7. **Plugins section exists but is separate from connectors.** Settings → Plugins (user plugin store, `.kanbanos-plugin/plugin.json`, `<cliStorageRoot>/plugins`, CLI/protocol `plugins/*`, `UI_PLUGIN.md`) is the user-plugin surface; connectors are not listed there. Connector toggles live in Settings → Agent behavior (`ToolkitSettings` → `toolkit/toggle`). No plugin UI is added by this wave.

### O1 — realm-client baseline diff, tests, pin, frozen schema

Inventory vs drafted set (§2.1): drafted files all present; extras listed above. Classification (initial `ad34d016` → HEAD):

| File | Class | Summary |
|---|---|---|
| `specs/realm/realm-isolation.md`, `docs/realm-upstream-requests.md`, `packages/realm-client/{package.json,tsconfig.json,vitest.config.ts}` | identical | created in `ad34d016`, untouched |
| `src/{exec,errors,mode,state,client,worktree,index}.ts`, `test/{mode,client,worktree}.test.ts`, guard script + allowlist | identical | created in `ad34d016`, untouched |
| `src/lease.ts` | differs (behaviour) | `19898353`: skip worktree removal when `down` just failed |
| `src/ports.ts` | differs (behaviour) | `19898353`: refuse `env.base === "inherit"` as `unsupported_env` |
| `src/ports-fs.ts` | differs (behaviour) | `19898353`/`169a341f`: CRLF idempotence; truncated read → `too_large`; `createParents` refused; range validation; single-segment list names |
| `src/{CONTRACT.md,contract.ts,contract.example.ts,module.ts,ports-base.ts,ports-fs.ts}` | extra | package contract/governance artifacts + ports split |
| `test/{lease,ports}.test.ts`, `scripts/check-realm-bypass.mjs` | differs (tests/guard) | review rounds 1–2 |

Named surfaces verified: `RealmToolCaller { call(call: RealmToolCall): Promise<RealmToolOutcome> }`; `RealmToolCall` union = `exec | read | write | edit | list`; `RealmToolOutcome` = `done {outcome,tool,value}` | `refused {outcome,tool: RealmToolName|null,code,retryable,reason?}`; `RealmCliClientOptions.toolCaller?`; `callTool` throws `RealmRefusal(tool_transport_unavailable)` without a caller; `RealmRefusalCode` has 17 members; `mapDaemonState` present; `index.ts` exports match. Ports layer: **no operation routes through `edit`**; `writeTextFile` calls `{tool:"write", ...}` (`ports-fs.ts:375`).

Baseline: `cd packages/realm-client && pnpm test` → 5 files, 59 tests passed (12.5 s); `pnpm typecheck` → exit 0.
Pin: `git -C connectors/realm rev-parse HEAD` = `b9ff3282c163a72d0275b321b01a914af748a2ae` = lock `pinnedSha`. Frozen copy: the five `RealmToolCall` shapes match the pinned `tools.schema.json` (which has 18 tools); live 0.18.51 adds `git` (19). Drift reported, not reconciled by editing `connectors/realm`.

### O2 — connectors contract reconciliation, plugins section, registry, seams

`specs/connectors/connectors-contract.md` (32 lines) vs the plugin contract shape:
- (a) agrees: five built-in ids fixed (`CONNECTOR_IDS`), always registered / non-removable, health gates capabilities never boot, deterministic slash-command collisions (ownership then precedence), built-ins never shadowed, submodule contents never edited.
- (b) repo refines: user-toggleable override model (`defaultEnabled`/`userToggleable`, `setEnabled`, `overrides()`), `disabled` state/code/toggleSource, warning protocol `toggle_applied|toggle_refused|unknown_connector_in_config`, 30 s background re-probe (+ 2 s exponential retry backoff to 30 s), boot-handle `rootsReady`/`sessionSurfaces`/collision maps, toolkit-state mapping, atomic snapshot generation guard.
- (c) contradicts brief: L4-i/§4.1 non-disableability (see divergence 2); no `requestDisable`/`disable_attempt_ignored`; connector manifest comes only from `connectors.lock.json` (no manifest pointer; `builtin/removable/defaultEnabled/userToggleable` hardcoded by `parseConnectorLock`) so the plugin manifest cannot live inside `connectors/realm`; connectors are not part of the user Plugins section.

Confirmed from source: `CONNECTOR_IDS` (`contract.ts:11`); `createConnectorAdapter` (`adapter.ts:102`); `ConnectorRegistry` (`registry.ts`): constructor requires all five adapters, `refresh()` concurrent, shared signal-less in-flight round, never rejects, `snapshot()` single writer, `setEnabled(id, enabled, source)`, `isEnabled`, `overrides()`; cadence 30 s + 2 s doubling retry backoff in boot handle, per-round log event `kanbanos.connectors.state`; `parseConnectorLock` (`manifest.ts:76`) and realm entry fields (`connectors.lock.json:114-156`: id, displayName, submodulePath, url, license, runtimes, checkoutMarker, codeCommands, commandDirs, pinnedSha, runtimeMinimums, requiredPaths — no manifest pointer); `ConnectorBootHandle` surface (`index.ts`): `snapshot()`, `state()`, `ready`, `rootsReady`, `refresh()`, `close()`, `connectorsRoot()`, `commandRoots()`, `skillRoots()`, `aggregate(builtinNames)`, `qualifiedNamesByRoot`, `withheldNamesByRoot`, `sessionSurfaces`, `setEnabled`.

Disable seams (existing; no new seam added): env `KANBANOS_DISABLE_CONNECTORS` (bulk), `KANBANOS_CONNECTOR_<ID>_DISABLED`, `KANBANOS_DISABLE_<ID>`; flags `--no-connectors`, `--disable-connector=<id>`, `--disable-connector <id>`; caller `ConnectorBootOptions.disabledConnectors`; slash `/realm-off` etc. are Realm sandbox commands (Swarm owns bare `/realm`), not host toggles; host toggles are `toolkit/toggle` + Host preference replay.

Boot seam: registration at `runKanbanOSProtocolAgent` (`kanbanos-protocol-entrypoint.ts:143`; `startConnectorBoot` at `:252`); per-session assembly `createKanbanOSApp` (`app/create-app.ts:188`) via the entrypoint wrapper (`:452-499`); port injection seam at `create-app.ts:605-641`.

Plugins section: Settings → Plugins (`packages/ui/src/settings/{PluginsSection.tsx,PluginStorePage.tsx,PluginStoreListView.tsx}`, `settingsPageConfig.ts:111-115`), manifest `plugin.json` (`.kanbanos-plugin`/`.claude-plugin`/`.codex-plugin`), storage `<cliStorageRoot>/plugins` + `installed_plugins.json`, CLI/protocol `plugins/*`; `UI_PLUGIN.md` at repo root documents KanbanOS UI plugins (not connectors). Connectors are absent from it; no UI added by this wave.

### O3 — UR-6 and UR-9 receipts

UR-6: see divergence 4. Pinned + live `policy.schema.json` and `HOST_IDS` (`connectors/realm/src/host/types.ts:12-39`) agree on 23 ids; `kanbanos` absent; `muse-ssh` present (`tier: config-only`, `homeVerified: true`, `recipe: ready`); `realm host list` includes muse-ssh; `realm host status muse-ssh` → installed. `realm host status kanbanos` → unknown host.

UR-9 (scratch workspace `/root/src/ur9-scratch-1797777244`, session `p131c74a735dc`, created + downed + removed host-side after the probe; host dir mode 755 owner 0:0):
- `realm up --workspace <scratch>` → snapshot `active` / `container running`, boundRoot `<scratch>`.
- Held session: `realm ssh-session --workspace <scratch> -- /bin/sleep 240`; broker appeared at `/run/user/0/realm-0/realm-broker-p131c74a735dc`; MCP `realm mcp --workspace <scratch> --host muse-ssh` settled in 2 s (`status` → `done`).
- `exec` argv `["sh","-c", "id; pwd; ls -ld /workspace; stat …; printf 'ur9-proof' > /workspace/ur9-proof.txt; …; test -d /workspace/.git; git --version; gh --version"]` → exit 127:
  - `uid=1001(sandbox) gid=1001(sandbox) groups=1001(sandbox)`
  - `pwd` = `/workspace`; `/workspace` = `drwxr-xr-x 2 root root`, mode `755`, owner `0:0`
  - write attempt: `sh: 1: cannot create /workspace/ur9-proof.txt: Permission denied` (write_exit=2) → **FAIL**
  - `.git`: `no_git`; `git version 2.39.5` → **git present, .git absent**; `gh: not found` (exit 127) → **gh absent**
- Cleanup: scratch dir removed; `realm down --workspace <scratch>` exited 0 (session unbound); leftover broker dir removed after abrupt ssh-session kill.

### O7 — provider catalog overlap

Provider catalog is generated to `config/provider/*.json` by `scripts/gen-provider-catalog.mjs`; runtime lives in `packages/provider` / `packages/provider-node`. No provider/template id equals any of `core, ultrathink, swarm, substrate, realm` (only incidental substrings). No overlap; no collision machinery needed for providers. Connector ownership/collision logic governs slash commands only.

### §2.5 live `realm mcp` catalogue baseline (one-shot, no tool call)

`realm mcp --workspace /root/src/repos/kanbanos` + JSON-RPC `initialize` (protocolVersion `2025-11-25`) and `tools/list`:
- `serverInfo`: `{ name: "agent-realm", version: "0.18.51" }`
- tools (**19**): `exec, run_code, read, write, edit, list, status, retry, checkpoint_create, checkpoint_restore, checkpoint_list, rollback, heal, skills_list, skills_read, lessons_search, lessons_read, kb_search, git`
- input schemas recorded to the evidence pack (`/tmp/step0-baseline.json`, copied into the completion evidence).
- Labelled boot without a held session: `realm mcp --workspace /root/src/repos/kanbanos --host muse-ssh` exits 1, stderr `SCHEMA_INVALID: The input does not match its published schema.` — the C-09 negative proof shape.
- Delta vs census (19 tools, 0.18.20): tool count equal; version 0.18.51. Delta vs pinned (0.18.12): pinned lacks `git` (18 tools).

### STEP 0 decisions (builder decisions §9)

- **D1 placement:** the plugin layer lives with the package: generic, Realm-agnostic contract machinery in `packages/realm-client/src/plugin/contract/` (manifest validation, sha256-canon-v1 fingerprint, envelope, receipt/event writer, taxonomy types) and the Realm wrapper + held MCP transport in `packages/realm-client/src/plugin/`; the single manifest is `packages/realm-client/plugin-manifest.json` (copy-exact §3.2; the lock entry has no manifest pointer and `connectors/realm` is never edited). Boot wiring sits in the CLI bootstrap (`connectors-boot` handle / protocol entrypoint + `createKanbanOSApp` option); package dependency edges updated with architecture-governance registration as needed.
- **D2 host label:** `muse-ssh` stays (UR-6 absent, divergence 4).
- **D3 discovery session dependency:** discovery rides the held labelled connection; registration-time discovery cannot settle without a designated session, so the plugin honestly sits in `SESSION_REQUIRED` until the first held session (no unlabelled runtime discovery; the registry can represent registered-but-undiscovered as connector state/probe + plugin record).
- **D4 pre-call taxonomy:** client-side pre-call refusals map to `GATE_REFUSAL` with the verbatim client code in `detail` (per §4.5 mapping table).
- **D5 ACP:** declared in the manifest (`transports: ["mcp","acp"]`), not wired this wave; MCP carries the proof.
- **D6 drift/refusal induction:** scripted fake MCP server fixture (`test/fixtures`) exercising the plugin's real boot/discovery/drift paths; live proof separately for §6.
- **D7 receipt/event sink:** receipts and events go to the host logger via event records (`kanbanos.plugin.receipt`, `kanbanos.plugin.event.*`) plus a host-supplied sink callback on the plugin (no parallel state store); the proof harness supplies a sink capturing the evidence pack.
