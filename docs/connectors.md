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

## Packaged builds

Desktop installers ship the connectors in `resources/connectors` (macOS: `KanbanOS.app/Contents/Resources/connectors`): the files each connector reads at runtime, at the commits pinned in the lock, with their licence files. Runtimes are not bundled; install Python 3.12+, Node 24+ and Bun 1.4+ to run all five. Realm also needs the `realm` CLI on PATH, Linux and Podman. Swarm's Python scripts need PyYAML and its compiled native extension, which are not included.

Building packages requires the submodules (`git submodule update --init --recursive`). To check the staged files without building an installer:

```sh
node packages/desktop/scripts/connectors-package-assets.mjs stage --out /tmp/kbn/resources/connectors
node packages/desktop/scripts/connectors-package-assets.mjs verify /tmp/kbn/resources
```

## Boot states and toggles

The five connectors are the five tools under Settings → Behavior and tools. They start with the app without blocking the window: the local window Host reads the persisted switches and requests a toolkit snapshot (skipped in E2E runs). Each tool is probed on its own, so one that fails, is slow or is missing degrades only itself. Rules: `specs/five-tools-boot-runtime.md`, `specs/connectors/boot-wiring.md`.

| Settings shows               | Meaning                                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------------------- |
| Checking…                    | No snapshot yet.                                                                                |
| Starting…                    | The first probe has not settled; Settings re-reads every 2 s.                                   |
| Running                      | The probe passed.                                                                               |
| Turned off                   | Switched off in Settings.                                                                       |
| Turned off by `<source>`     | Switched off by an environment variable or flag; the switch is locked.                          |
| Not included in this build   | No connectors root, checkout missing or incomplete, or its commit does not match the lock file. |
| Needs `<prerequisite>`       | A runtime from [Runtime prerequisites](#runtime-prerequisites) is missing or too old.           |
| Credentials missing          | Substrate only: no `SUBSTRATE_TOKEN`.                                                           |
| Unsupported on this platform | Substrate only: Windows, or peer credentials cannot be read.                                    |
| Failed: `<reason>`           | The probe threw or timed out; it is retried.                                                    |

The connectors are re-probed every 30 s. While one is failed and retryable the next round runs after 2 s and the delay doubles up to 30 s.

A switch writes the `toolkitDisabledTools` setting, which the Host replays to every CLI process, so it survives restarts. A disabled connector is not probed, its commands stay listed as unavailable, and switching it on probes it again. Switching Swarm or Substrate also drives the supervision in [swarm-substrate.md](swarm-substrate.md).

Outside the UI a connector can be switched off with `KANBANOS_DISABLE_CONNECTORS` (list of ids), `KANBANOS_CONNECTOR_<ID>_DISABLED`, `KANBANOS_DISABLE_<ID>`, `--disable-connector <id>` or `--no-connectors`.

While Core is ready, a prompt that does not start with a slash command goes through Core's deterministic suite router; only a clear or explicitly named match adds routing context to the turn. A router failure leaves the prompt unrouted and never blocks it.
