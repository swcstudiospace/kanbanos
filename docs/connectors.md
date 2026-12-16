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

Python 3.11+ (Core, Swarm), Bun 1.1+ (Swarm, Substrate, Ultrathink), Node.js 22.13+ (Realm). A missing prerequisite shows the connector as `degraded` or `unavailable` with an install hint; it never blocks app start.
