# Built-in connectors: boot wiring

Owner module: `apps/kanbanos-cli/packages/bootstrap` (`src/connectors-boot.ts`). Contract: `specs/connectors/connectors-contract.md` (owner `@kanbanos/connectors`). This spec covers only how the CLI host registers the five connectors at agent startup and exposes their surfaces as default capabilities.

## Product rules

1. At protocol-agent startup (`runKanbanOSProtocolAgent`), the five connectors are registered from `connectors/connectors.lock.json` via `createConnectorAdapter` + `ConnectorRegistry`. Registration is synchronous and cheap; the first `registry.refresh()` runs in the background and never blocks startup. A slow, failing or missing connector degrades only itself.
2. Connectors root resolution, in order: explicit option (tests/hosts) → `KANBANOS_CONNECTORS_ROOT` env override (must contain `connectors/connectors.lock.json`) → walk up from the bootstrap module directory (the trusted install tree) to the first ancestor containing `connectors/connectors.lock.json` (dev checkout). The working directory is NEVER walked: resolved roots are registered as scope:"system" command/skill roots, so a lock planted in an untrusted workspace must not be adopted — a packaged build that fails to bundle `connectors/` degrades to `unavailable` rather than trusting whatever checkout the user opened. Joined root paths are containment-checked against the resolved connectors root (separator-aware, and on real paths when both exist, so symlinks cannot escape either) and escaping entries are skipped. If none resolves, boot continues with connectors `unavailable`: the handle reports the reason and the remediation ("set KANBANOS_CONNECTORS_ROOT to a KanbanOS checkout, or run from a source checkout; packaged builds must bundle the connectors/ tree"). No synthetic snapshot is fabricated in that state.
3. Connectors are always registered and cannot be disabled. Any disable attempt arriving via env (`KANBANOS_DISABLE_CONNECTORS`, `KANBANOS_CONNECTOR_<ID>_DISABLED`, `KANBANOS_DISABLE_<ID>`), CLI flags (`--disable-connector[=<id>]`, `--no-connectors`) or a caller-supplied config list is routed to `registry.requestDisable(id, source)`, which never honors it; the attempt is logged as `kanbanos.connectors.disable_attempt_ignored`. Unknown ids are reported as `unknown_connector_in_config`.
4. Per-connector state is logged once per refresh round: `info` when `ready`, `warn` otherwise, with state, reasons and remediation. Health gates capabilities, never application start (contract rule 3).
5. Connector markdown command directories (from the lock: Core `gsd-core/commands/gsd` + `omp-plugin/commands`, Ultrathink `commands`) become built-in command roots, and connector skill directories (`CONNECTOR_SKILL_DIRS` in `connectors-boot.ts`) become built-in skill roots. Roots carry `scope: "system"` and negative priorities (`CONNECTOR_ROOT_PRIORITY_BASE = -1000`, step 10, in `DEFAULT_PRECEDENCE` order), so they sort ahead of configured roots (priority 10+), user roots (30+) and project roots in the adapters' first-discovered-wins discovery: a user or project file cannot shadow a connector command such as `/gsd-poteto`, and same-name skills load the connector copy first.
6. Slash-command collisions between connectors resolve only through `aggregateSlashCommands` (ownership, then precedence; Swarm owns bare `/realm`). Connector commands never shadow a KanbanOS built-in: callers pass the built-in name set to `handle.aggregate(builtinNames)` and withheld names are reported in `shadowedBuiltins`.
7. The snapshot is exposed to the rest of the CLI only through the injected `ConnectorBootHandle` (`snapshot()`, `state()`, `ready`, `rootsReady`, `refresh()`, `commandRoots()`, `skillRoots()`, `aggregate()`). Session assembly (`kanbanos-protocol-entrypoint.ts`) awaits only `rootsReady` — the lock-derived roots, known before any health probe runs — and never `ready`, so probe latency cannot block session creation; it re-reads the roots per session and computes `aggregate()` over the current snapshot with the protocol's built-in command names. Once a snapshot exists, `commandRoots()`/`skillRoots()` health-gate: a connector whose latest state is `unavailable` or `version_mismatch` contributes no roots (before the first snapshot, roots register from the lock alone — registration is not a health claim). `packages/services` and `packages/ui` must not import CLI internals; they consume the snapshot through the protocol, not this module.

## State owners

- Pin truth: `connectors/connectors.lock.json` (unchanged).
- Runtime health truth: the `ConnectorRegistry` instance owned by the boot handle (single writer: its `refresh()`).
- Boot state truth: `ConnectorBootHandle.state()` — `starting` → `active` (registry exists; per-connector states live in the snapshot) or `unavailable` (no root / unreadable or invalid lock; carries reason + remediation).
- Command/skill root lists: derived from the lock manifests + `CONNECTOR_SKILL_DIRS` by the handle; not stored elsewhere.

## Acceptance scenarios (covered by `apps/kanbanos-cli/packages/bootstrap/tests/connectors-boot.test.ts`)

| # | Scenario | Test |
|---|---|---|
| 1 | Registry built from the lock with fake exec/fs deps; all five connectors `ready`; Core surface discovers `gsd-poteto` | connectors-boot.test.ts |
| 2 | `startConnectorBoot` returns immediately while a probe hangs; snapshot stays `starting`; startup is not blocked | connectors-boot.test.ts |
| 3 | Connector command/skill roots all carry priorities ahead of configured (10) and user (30) roots, Core first | connectors-boot.test.ts |
| 4 | `/realm` collision: Swarm owns the bare name by ownership, Ultrathink keeps `ultrathink:realm`; a KanbanOS built-in name is never shadowed | connectors-boot.test.ts |
| 5 | Disable attempts from env and flags are ignored, logged (`disable_attempt_ignored`), and every connector stays registered and `ready` | connectors-boot.test.ts |
| 6 | Missing connectors root (bad `KANBANOS_CONNECTORS_ROOT`) => boot state `unavailable` with remediation; no snapshot; startup does not throw | connectors-boot.test.ts |
| 7 | Root resolution: env override wins; otherwise the first ancestor containing the lock wins | connectors-boot.test.ts |

## Out of scope

Starting connector processes, MCP projection of connector tools, Realm session isolation, and threading the handle's roots into `createKanbanOSApp` session assembly (see follow-ups in the delivery notes). The roots are threaded into the standalone discovery entrypoints (`bootstrap/src/skills.ts`, `bootstrap/src/custom-commands.ts`) by this change.
