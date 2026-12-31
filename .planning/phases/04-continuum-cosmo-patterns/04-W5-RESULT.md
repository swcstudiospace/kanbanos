# Wave 5 — the Cosmo connector: result

Status: built and landed by PR (see the programme state file for the PR number and merge commit).
Gate law for this commission: PRs skip Muse Code Actions; merge on all-green CI; no review
score claimed.

## What landed

- **Pin.** `connectors/cosmo` submodule added at Cosmo main `f02176aafada91b92ca15537a38ea7f7ab1220c7`
  (the current main at build time, including the 2026-12-31 brand-kit regeneration), with the
  matching entry in `connectors/connectors.lock.json` (checkout marker
  `cosmo_host/lib/cosmo_host/tool_catalogue.ex`; `node scripts/check-connectors-lock.mjs` passes
  with 6 connectors pinned). Desktop bundle file set added in
  `packages/desktop/scripts/connectors-package-assets.mjs` (licence + README + the two served-tool
  contract sources; the host itself is remote and is not bundled).
- **Roster (`packages/connectors/src/cosmo-roster.ts`).** The census §5.3 dispositions re-derived
  against the current served roster (134 tools, roster of record: the custom.cosmo connector doc):
  58 read-first (incl. `dispatch`, exposed as a command, not a chat surface), 40 approval-gated
  (the current roster's approval-required count — stricter than the census's original 26, and the
  stricter reading wins), 2 second-tranche (`ast_edit`, `substrate_solana_anchor_construct`),
  1 degraded (`web_search`), 33 deferred/fail-closed. `omega_command` and `qua_greptile_review`
  are never exposed. Counts are pinned by `cosmo-roster.test.ts` (58+40+2+1+33 = 134, disjoint,
  exhaustive).
- **Client (`cosmo-client.ts`).** Allowlist-only: deferred, second-tranche, never-exposed and
  unknown names are refused before the transport (no generic proxy-through). Approval-gated calls
  require an explicit per-call approval confirmation from the caller; only then is
  `approved: true` forwarded — the connector never originates it (proven by
  `cosmo-client.test.ts`: a gated call without confirmation never reaches the transport). Host
  refusals render as `degraded` with the host's reason; transport failures as `unavailable`;
  `web_search` surfaces degraded without sending. Transports: an injectable interface, an
  MCP-over-HTTP implementation (caller-supplied bearer at runtime; nothing persisted), and an
  honestly-unavailable default. The host binds the estate server's loopback only and its token
  never enters the app, a settings file or a log.
- **Adapter (`cosmo-adapter.ts`).** Generic checkout/pin/runtime probe; the slash surface is the
  98 v1 exposed tools as code commands, approval-gated ones labelled with their gate. Boot wiring
  (`connectors-boot`) builds the Cosmo manifest through this adapter; `CONNECTOR_SKILL_DIRS.cosmo`
  is empty (Cosmo's skills are served by the host via `skill_read`, not vendored markdown roots).
- **Registry / toggles / Settings.** `cosmo` added to `CONNECTOR_IDS`, `DEFAULT_PRECEDENCE`
  (last), the shared toolkit ids + strict snapshot record, and the Settings toolkit labels
  ("Cosmo") — the connector is registered, enabled by default and user-toggleable exactly like
  the other five. Specs and module contracts updated from five to six connectors.

## Verification (local, Node 24.22.1 / pnpm 10.33.2)

- `pnpm --filter @kanbanos/connectors test` — 23 files, 203 passed / 20 skipped (skips are the
  pre-existing submodule-checkout-gated cases for the other connectors, not checked out in the
  build clone; CI checks out submodules recursively).
- `pnpm --filter @kanbanos/connectors typecheck` — clean.
- Bootstrap: `tests/connectors-boot.test.ts` 12/12, `tests/toolkit-protocol.test.ts` 22/22,
  `typecheck` clean. Shared: `packages/shared/test/toolkitProtocol.test.ts` 9/9.
- `pnpm run fmt:check` — all files correctly formatted. `node scripts/check-connectors-lock.mjs` — ok.

## FLIP-PROOF (deferred to Wave 7 — not run, not claimed)

The connector's **live workflow proof cannot run yet**: at build time the Cosmo host was down
mid-flip (the Continuum Harness flip). The client is built and unit-proven against the served-tool
contracts only. Wave 7's FLIP-PROOF package must include, against the flipped live host: a
read-first call round-trip (e.g. `lead_roster_status`), an approval-gated call refused without a
confirmation and completed with one, a host-refusal rendered as degraded, and the Settings toggle
round-trip for the Cosmo tool. Until that proof lands, no live behaviour is claimed for this
connector.
