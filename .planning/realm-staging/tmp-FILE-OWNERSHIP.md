# Wave 2 — File Ownership Map + Contracts [SPE-48432]

Date: 2026-12-14. Source: `architecture-policy.yaml` module stanzas (verified via exec sed 115-170). `pnpm architecture:context <id>` BLOCKED in this realm: `ERR_MODULE_NOT_FOUND typescript` from scripts/architecture/policy.mjs (no node_modules in snapshot) — rerun on host before code.

## Existing modules (discovered contracts)

| Module id         | Root                             | Key contract/entry                                                                                      | Wave use                                                                          |
| ----------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| shared            | packages/shared/src              | zcode-protocol/, zcode-protocol-v4/, model-provider-types.ts, bots.ts, api.ts                           | Rebrand identifiers; provider ids; Bot contract (existing Feishu bots ≠ Bot Mode) |
| provider          | packages/provider/src            | registry.ts ProviderRegistry, resolver.ts, account-provider-\*.ts, config-service.ts                    | Provider framework (W5), auth migration (W6)                                      |
| provider-node     | packages/provider-node/src       | Node provider impls                                                                                     | Provider adapters                                                                 |
| services          | packages/services/src            | serviceLogger.ts (createServiceLogger)                                                                  | New managed submodules register here                                              |
| session           | packages/services/src/session    | contract.ts, taskIndexRepo.ts, automationRepo.ts … owner: conversation, requires: [shared]              | Realm/Swarm/Poteto session pipeline                                               |
| session-control   | packages/session-control/src     | contract.ts, application/{cli,app}/index.ts — managed:true                                              | Session commands; manual /gsd-poteto parity                                       |
| ui                | packages/ui/src                  | settings/model-provider-section/constants.ts (PRESET_PROVIDER_SPECS), store/, hooks/                    | Auth/provider UI, Realm/Swarm views                                               |
| desktop           | packages/desktop/src             | Electron main/host; electron-builder.config.js                                                          | Substrate deploy host, pairing, Bot Mode host boundary                            |
| client/server/rpc | packages/{client,server,rpc}/src | Agent SDK, HTTP/WS server, RPC framework                                                                | Session connection transport (existing remote-host patterns)                      |
| zcode-cli         | apps/zcode-cli                   | adapters/bootstrap/core/cli; provider kinds anthropic/openai/openai-compatible only (docs/model/README) | Omp provider port target contract                                                 |

## Proposed new managed modules (NOT created — gated Q1–Q9; register via `pnpm architecture:adopt` first per architecture-governance skill)

Disjoint roots, one owner each; lower layers never import higher:

| Unit                  | Proposed root                                                                          | May import                                           | Must NOT import                              |
| --------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------- |
| W4 Core               | packages/services/src/core-runtime/                                                    | shared                                               | provider, ui, desktop, any subsystem         |
| W5 Auth               | packages/provider/src/account-provider-\* (extend) + packages/ui/src/settings/account/ | core-runtime, provider contract (injected validator) | session, desktop concrete                    |
| W5 Substrate deploy   | packages/desktop/src/substrate/                                                        | core-runtime, desktop platform                       | session execution                            |
| W5 Pairing            | packages/services/src/session/pairing/                                                 | core-runtime, session contract                       | substrate deploy impl                        |
| W5 Ultrathink uplift  | apps/zcode-cli/packages/core/src/prompt-uplift/ (pure transform)                       | core interfaces only                                 | tools execution, UI                          |
| W5 Realm              | packages/services/src/session/realm/                                                   | session contract, substrate connection interface     | swarm executor                               |
| W5 Swarm              | packages/services/src/session/swarm/                                                   | session + tool registry interfaces, callbacks        | realm creation                               |
| W5 Poteto workflow    | session-control application layer                                                      | interfaces of all above                              | concrete providers                           |
| W5 Provider framework | packages/provider/src (+provider-node)                                                 | shared, core-runtime                                 | session, ui                                  |
| W5 USSR registry      | apps/zcode-cli/packages/core/src/tools/registry (existing tool system)                 | core interfaces                                      | realm/swarm internals                        |
| W6 Migration          | packages/provider/src/migration/ (legacy-read adapter)                                 | provider, shared                                     | deletes nothing; originals preserved         |
| W6 Bot Mode           | packages/desktop/src/bot-mode/ + packages/shared/src/bot-mode.ts (new contract)        | core-runtime only                                    | human credentials, pairings, browser profile |
| W3 Rebrand            | all roots above (sweep, not a module)                                                  | —                                                    | .planning artifacts, LICENSE/logo units      |
| W3 Logo/banner        | public/logo/, packages/desktop icon slots, README.md                                   | —                                                    | code roots                                   |

## Contracts traced vs Not Found

- Traced: ProviderRegistry/ModelSelection validation (registry.ts), preset provider specs, ZCode JWT resolver + coding-plan ids, session module publicEntrypoints, bots.ts delivery-target schema, Electron packaging.
- Not Found (HITL-gated, do not invent): Core lifecycle/config/logging contract (Q8), Substrate resource set + installer (Q5), pairing protocol (Q6), Realm/Swarm/Ultrathink specs (Q8), Omp provider list (Q3), USSR tool inventory (Q4), credential storage backend (safeStorage grep empty — trace on host in W2 remainder), CI check names (.github absent in snapshot).
- Freeze rule: legacy `ZCODE_*`/`zcode:` identifiers stay readable via migration adapter until W6 verified; no unit renames another unit's root files.
