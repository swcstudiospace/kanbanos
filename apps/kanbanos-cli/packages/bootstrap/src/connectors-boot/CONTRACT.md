# cli-connectors-boot — module contract

Owner module for KanbanOS's built-in connector boot wiring in the CLI host
(`apps/kanbanos-cli/packages/bootstrap`). Product rules live in
`specs/connectors/boot-wiring.md`; the typed contract is `contract.ts`;
the implementation is `index.ts`.

## What this module guarantees

- At protocol-agent startup the six connectors from
  `connectors/connectors.lock.json` are registered via
  `@kanbanos/connectors` (`createConnectorAdapter` + `ConnectorRegistry`;
  the Cosmo manifest is built through `createCosmoConnectorAdapter`, whose
  surface comes from the dispositioned served-tool roster).
- Registration is synchronous and cheap; the first refresh runs in the
  background and never blocks agent startup itself; the first session
  creation awaits the first round via `rootsReady` (bounded by the
  resolution deadline plus the per-connector probe timeout). A slow, failing, or missing
  connector degrades only itself.
- Connectors are always registered and cannot be disabled. Disable
  attempts from env, CLI flags, or caller-supplied config are collected
  (`collectConnectorDisableAttempts`) and applied as user toggles through
  `registry.setEnabled`, logging `kanbanos.connectors.toggle_applied`; the
  disabled connector is not probed and reports state `disabled`.
- Connector command and skill roots carry `scope: "system"` and negative
  priorities, ahead of configured/user/project roots, so connector
  commands and skills cannot be shadowed; `aggregate()` never shadows a
  KanbanOS built-in command name.
- Root resolution trusts only the CLI module's own tree (plus the
  explicit option / `KANBANOS_CONNECTORS_ROOT` override) — never the
  working directory, and never above the owning package's root when
  installed under `node_modules` — and joined root paths are containment-checked
  (separator- and symlink-aware). Roots are health-gated on the latest
  snapshot: only `ready`/`degraded` connectors contribute roots, and
  the aggregate's `shadowedBuiltins` are applied in session command
  discovery so a connector command never shadows a KanbanOS built-in.
- The boot handle re-probes in the background every `refreshIntervalMs`
  (default 30s) after the first round; later snapshots supersede earlier
  ones for subsequent sessions and per-call listings.
- `rootsReady` settles once the first refresh round has produced a
  snapshot (or when resolution fails); session assembly awaits
  `rootsReady`, so health gating is decided by observed state even for
  the first session. The wait is bounded by the per-connector probe
  timeout; later refresh rounds never block session creation.
- Protocol slash-command listings (session snapshot, workspace
  presentation, v4 workspace config) receive the handle's command roots
  and the aggregate's `shadowedBuiltins` through the server context's
  `connectorSlashCommandOptions` provider, evaluated per call.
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
