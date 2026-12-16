# Wave 4–6 Host Execution Order [SPE-48434][SPE-48435]

Prereqs: Wave 3 host steps done (LICENSE canonical, exports, package.json tail fix, rebrand Steps 1–2), baselines green (typecheck/lint/architecture/OpenRouter mocked regression). New modules: register first via `pnpm architecture:adopt <id> --root <dir> --layer <l>` (per architecture-governance skill); fill contract.ts/CONTRACT.md before behavior. Ownership/import rules: tmp-FILE-OWNERSHIP.md. Seams: tmp-CONTRACT-TRACES.md.

## Wave 4 — Core foundation (single unit)

Root: packages/services/src/core-runtime/ (domain/app/adapters). Contracts: lifecycle registry (subsystems register in; Core imports none), config schema, structured redacted logging (reuse createServiceLogger scope pattern), error taxonomy, cancellation token propagated parent→session→tools→providers. Tests: import-cycle check, registry lifecycle, cancellation propagation. Gate Q8 (specs) — recovered contracts only; missing = HITL, no invented APIs.

## Wave 5 — runtime units (parallel, disjoint file sets)

1. Auth (no base provider): extend packages/provider/src/account-provider-\*.ts + credential-security bound stores (separate namespaces: provider / pairing / bot — never reuse). Remove ZCode entitlement default: PRESET_PROVIDER_SPECS coding-plan presets demoted to ordinary BYOK or deleted per Q7 host decision; delete .env.example `ZCODE_BASE_URL=https://zcode.z.ai` + `cdn-zcode.z.ai` defaults (base-provider service URLs) or repoint to unset. States: not-configured/unvalidated/validating/valid/invalid/expired/revoked/unreachable/distinct. Tests: per-provider connect/validate/disconnect/remove incl. failure states, dummy keys only.
2. Provider framework + OpenRouter continuity: packages/provider(+provider-node) contract; keep OPENROUTER_ATTRIBUTION_HEADERS behavior (rename title ZCode→Autonogrammer in packages/shared/src/openrouter-attribution.ts as part of sweep); mocked regression before+after.
3. Substrate deployment: packages/desktop/src/substrate/ state machine (not-deployed→checking→awaiting-confirmation→deploying→verifying→ready/upgrade/failed/rolled-back), idempotent, health-verified ready, rollback/quarantine, degraded single-session notice. Gate Q5 (resources/OS/permissions).
4. Pairing: packages/services/src/session/pairing/ user-approved authenticated pairing, heartbeat, bounded-backoff reconnect, revocable list, honest offline. Gate Q6.
5. Ultrathink uplift: native stage at UserPromptSubmit pipeline (apps/zcode-cli/packages/core runtime hooks seam), original preserved in local audit, failure→verbatim+visible warning, malformed/oversized rejected pre-uplift. Golden tests. Gate Q8.
6. Realm: packages/services/src/session/realm/ default session→Realm, isolation, flat-list fallback. Gate Q8.
7. Swarm: packages/services/src/session/swarm/ decomposition via session-control app layer, parent-cancel→zero orphans, aggregation, HITL propagation, sequential degradation. Gate Q8.
8. Poteto default: session-control workflow default discuss→plan→execute, STATE/ROADMAP updates, manual /gsd-poteto parity. Gate Q8.
9. USSR registry framework: apps/zcode-cli/packages/core/src/tool/registry.ts registration contracts, capability/permission metadata, deny-by-default side-effecting, audit entries. Tool implementations W6 (gate Q4).

## Wave 6 — adapters (parallel batches)

1. Legacy migration: packages/provider/src/migration/ copy-verify-commit, dry-run report, consent, originals preserved on any failure; AUTONOGRAMMER*\* primary env with ZCODE*\* fallback (mise.toml ZCODE_DATA_BASE_DIR + ~/.zcode-dev-home read-compat).
2. Omp providers: ONE BATCH PER PROVIDER after URL+licence confirmed (Q3): adapter per provider in packages/provider-node, config validation, auth-module credentials, mapped errors/timeouts/cancel/bounded retry, mocked tests; coverage matrix rows.
3. USSR tools: register inventoried tools (Q4) into core tool registry with contracts+permissions+invocation tests; reconciliation matrix zero-silent-absent.
4. Bot Mode foundation: packages/desktop/src/bot-mode/ + packages/shared/src/bot-mode.ts contract; disabled-by-default, isolated vault/profile/filesystem/session, audit log, always-available stop, honest unavailable. Existing Feishu bots.ts untouched (separate concept).

## Wave 7 — composition

Single composition-root unit: fresh-install walkthrough proves Realm default, uplift, Substrate agents, Swarm, Poteto default, registries live, Bot Mode disabled. Then Wave 8 matrices/evidence, Wave 9 tracker sync + ship per Q2 5/5 gate.
