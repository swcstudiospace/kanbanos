# Connectors

KanbanOS vendors its five built-in connectors as git submodules under `connectors/`:

| Connector                           | Path                    | Upstream                                     |
| ----------------------------------- | ----------------------- | -------------------------------------------- |
| Core (GSD, `/gsd-*`, `/gsd-poteto`) | `connectors/core`       | https://github.com/swcstudiospace/gsd-pstack |
| Swarm                               | `connectors/swarm`      | https://github.com/swcstudiospace/swarm      |
| Substrate                           | `connectors/substrate`  | https://github.com/swcstudiospace/substrate  |
| Ultrathink                          | `connectors/ultrathink` | https://github.com/swcstudiospace/ultrathink |
| Realm                               | `connectors/realm`      | https://github.com/swcstudiospace/realm      |

## Clone

```sh
git clone --recurse-submodules https://github.com/swcstudiospace/kanbanos.git
# or, in an existing clone:
git submodule update --init --recursive
```

Core contains nested submodules; `--recursive` is required. CI checks out with `submodules: recursive`.

## Upgrade a connector

```sh
pnpm connectors:bump            # all connectors, or: node scripts/bump-connectors.mjs realm
pnpm connectors:check           # gitlinks == connectors.lock.json == .gitmodules, plus contract tests
git commit -am "chore(connectors): bump pins" && open a PR
```

Review the upstream diff and licenses before merging. A weekly workflow (`connector-bump.yml`) opens the same PR automatically and never merges it. Set the `CONNECTOR_BUMP_TOKEN` secret so the PR triggers the required checks.

Never edit files inside `connectors/*`; propose changes upstream.

## Runtime prerequisites

Minimum versions are declared per connector in `connectors/connectors.lock.json` (`runtimeMinimums`): Core needs Python 3.11 and Node 24, Swarm Python 3.12 and Bun 1.1, Substrate Bun 1.4, Ultrathink Bun 1.2, Realm Node 22.13. A missing or too-old runtime shows the connector as `degraded` (some runtimes missing) or `unavailable` (all missing) with an install hint; it never blocks app start.
