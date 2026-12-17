# cli-connectors-boot — module contract

Owner module for KanbanOS's built-in connector boot wiring in the CLI host
(`apps/kanbanos-cli/packages/bootstrap`). Product rules live in
`specs/connectors/boot-wiring.md`; the typed contract is `contract.ts`;
the implementation is `index.ts`.

## What this module guarantees

- At protocol-agent startup the five connectors from
  `connectors/connectors.lock.json` are registered via
  `@kanbanos/connectors` (`createConnectorAdapter` + `ConnectorRegistry`).
- Registration is synchronous and cheap; the first refresh runs in the
  background and never blocks startup. A slow, failing, or missing
  connector degrades only itself.
- Connectors are always registered and cannot be disabled. Disable
  attempts from env, CLI flags, or caller-supplied config are collected
  (`collectConnectorDisableAttempts`) and routed to
  `registry.requestDisable`, which never honors them and logs
  `kanbanos.connectors.disable_attempt_ignored`.
- Connector command and skill roots carry `scope: "system"` and negative
  priorities, ahead of configured/user/project roots, so connector
  commands and skills cannot be shadowed; `aggregate()` never shadows a
  KanbanOS built-in command name.
- Root resolution trusts only the CLI module's own tree (plus the
  explicit option / `KANBANOS_CONNECTORS_ROOT` override) — never the
  working directory — and joined root paths are containment-checked
  (separator- and symlink-aware). Roots are health-gated on the latest
  snapshot: only `ready`/`degraded` connectors contribute roots, and
  the aggregate's `shadowedBuiltins` are applied in session command
  discovery so a connector command never shadows a KanbanOS built-in.
- `rootsReady` settles when the root and lock manifests are known,
  before any health probe runs; session assembly awaits `rootsReady`,
  never `ready`, so probe latency never blocks session creation.
- If no connectors root resolves, boot continues in the `unavailable`
  state with a reason and remediation; no synthetic snapshot is
  fabricated.

## State owners

- Pin truth: `connectors/connectors.lock.json` (owned by `@kanbanos/connectors`).
- Runtime health truth: the `ConnectorRegistry` instance owned by the
  boot handle (single writer: its `refresh()`).
- Boot state truth: `ConnectorBootHandle.state()`.

## Dependencies

- `@kanbanos/connectors` for the registry, adapters, and lock parsing.
- `@kanbanos/contracts` for Logger and root types (via the kanbanos-cli
  workspace).
