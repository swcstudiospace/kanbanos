# Built-in connectors

Public entrypoints: `@kanbanos/connectors` (`index.ts`) and the type-only `contract.ts`.

KanbanOS ships five connectors as git submodules under `connectors/`: Core (gsd-pstack), Swarm, Substrate, Ultrathink and Realm. Pins live in `connectors/connectors.lock.json` and must equal the submodule gitlinks (`node scripts/check-connectors-lock.mjs`).

- **Always registered, never disableable.** `ConnectorRegistry` requires all five adapters at construction and has no disable, unregister or replace API. `requestDisable(id, source)` (used for UI, config, env and CLI-flag attempts) returns `{ honored: false }` and reports `disable_attempt_ignored`.
- **Health gates capabilities, not boot.** `refresh()` never rejects. A probe that throws or exceeds `probeTimeoutMs` yields `unavailable` with a reason and leaves the other connectors untouched. States: `starting`, `ready`, `degraded` (some runtime prerequisites missing), `unavailable` (checkout or a required nested path missing, or all prerequisites missing), `version_mismatch` (checkout differs from the pin).
- **Slash commands.** `aggregateSlashCommands` returns every command under a unique `<connector>:<name>` key plus a bare alias only for the winner of a collision. Precedence: core, ultrathink, swarm, substrate, realm; `/realm` is owned by Swarm (Realm registers only `realm-*`; the Ultrathink copy stays reachable as `ultrathink:realm`). A connector command never shadows a KanbanOS built-in. Commands of an unavailable connector are listed as unavailable with the reason.
- **Not in this module:** starting connector processes, MCP projection, Realm session isolation and Substrate attach. Those are boot-wiring work that consumes this contract.
