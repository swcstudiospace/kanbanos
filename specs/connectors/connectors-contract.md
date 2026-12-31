# Built-in connectors: contract and acceptance scenarios

Owner module: `packages/connectors` (`@kanbanos/connectors`). Design discovery: `.planning/phases/00-discovery/connectors.md`.

## Product rules
1. Six connectors are built in: Core (`connectors/core`, gsd-pstack), Swarm, Substrate, Ultrathink, Realm, Cosmo. They are vendored as git submodules pinned by SHA in `connectors/connectors.lock.json`.
2. A connector is always registered and cannot be disabled from UI, config, env or CLI flags. Attempts are ignored and reported (`disable_attempt_ignored`).
3. Health gates capabilities, not boot. A failed, missing or incompatible connector never prevents the app from starting; it is shown with state, reasons and remediation.
4. Slash commands from all connectors are exposed. Collisions resolve deterministically (ownership, then precedence) and nothing is silently shadowed; a connector never shadows a KanbanOS built-in.
5. Upgrades are deliberate: `pnpm connectors:bump` moves pins, `pnpm connectors:check` verifies gitlinks, lock and `.gitmodules`; a scheduled workflow opens a bump PR that is never auto-merged.
6. Submodule contents are never edited in this repository.
7. Desktop packages carry the connectors in `resources/connectors/`: a copy of `connectors.lock.json`, one directory per connector with the pinned commit's runtime file set (`packages/desktop/scripts/connectors-package-assets.mjs`), and `connectors.bundle.json` recording each commit, file count and content digest. Files come from the pinned commit's git objects, never from the working copy, so untracked files, local edits and line-ending conversion cannot reach a package. Packaging fails when a submodule is not checked out, an included path matches nothing, or the packaged tree does not match the receipt; it never ships without a connector. Runtimes (Python, Bun, Node) are not bundled.
8. Pin check: a connector directory with its own `.git` is compared by `git rev-parse HEAD`. Otherwise the bundle receipt decides: a recorded commit other than the pin is `version_mismatch`. The HEAD of an enclosing repository is never used. A copy with neither is not pin-checked.

## State owners
- Pin truth: `connectors/connectors.lock.json` (must equal gitlinks).
- Runtime health truth: `ConnectorRegistry.snapshot()` (single writer: `refresh()`).
- Slash-command table: derived by `aggregateSlashCommands(snapshot)`; not stored.

## Acceptance scenarios (covered by `packages/connectors/test`)
| # | Scenario | Test |
|---|---|---|
| 1 | Lock file lists exactly six connectors, valid SHAs, relative paths | `manifest.test.ts` |
| 2 | Missing submodule checkout => `unavailable` + remediation | `adapter.test.ts` |
| 3 | Checkout differs from pin => `version_mismatch` | `adapter.test.ts` |
| 4 | Some runtimes missing => `degraded`; all missing => `unavailable` | `adapter.test.ts` |
| 5 | A throwing or hung probe isolates to its connector; `refresh()` never rejects | `registry.test.ts` |
| 6 | Disable request from any source is not honored and is reported | `registry.test.ts` |
| 7 | `/realm` owned by Swarm; precedence fallback; built-in never shadowed | `collisions.test.ts` |
| 8 | Commands of an unavailable connector stay listed as unavailable with reason | `collisions.test.ts` |
| 9 | Lock-declared code commands still exist in the pinned sources | `submodule-contract.test.ts` |
| 10 | Bundled copy inside an unrelated git work tree, receipt matches the pin => `ready` | `adapter.test.ts` |
| 11 | Receipt records another commit => `version_mismatch` | `adapter.test.ts` |
| 12 | `resources/glm` and `resources/app.asar/out/main` resolve `resources` | `connectors-root.test.ts` |
| 13 | Staging takes only the pinned tree and fails on a missing submodule; verification fails on a missing, extra or altered file | `packages/desktop/test/connectors-package-assets.test.ts` |

## Out of scope for this module
Starting connector processes, MCP projection, Realm session isolation, Substrate attach, always-on Ultrathink and Poteto. They consume this contract in later work.
