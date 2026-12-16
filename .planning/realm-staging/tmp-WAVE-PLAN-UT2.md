# Wave Plan — n2–n8 (graph ut-2d2d53eee2-f2cb8d48, degraded second-uplift: treat boilerplate parts unverified)

## Clarifications resolved (kickoff fail-open: clarify unavailable → blocking defaults, stated here)

- q1 Sources [SPE-48450]: **Discovered, block missing.** Prior evidence (tmp-SOURCE-INVENTORY-V2.md): oh-my-pi MIT 18 API kinds; gsd-pstack 42 tools AGPL-3.0-only © Spectrum Web Co (@swcstudiospace); agent-swarm 30 agents AGPL; agent-realm/agent-substrate/claude-ultrathink roots located prior session. In THIS realm external paths are permission-denied (exec cat denied; grep-readable only) — re-verification + pinned commits owed host. Missing evidence per subsystem stays a blocker, never invented.
- q2 Auth [SPE-48450]: **Local-only, no account.** Direct user evidence: no base provider, Autonogrammer issues no tokens, BYO provider keys. Secure store = existing OS-backed credential-security pattern (prior trace); plaintext fallback prohibited.
- q3 License [SPE-48450]: **ASSUMPTION (unconfirmed): AGPL-3.0-only, holder `Spectrum Web Co (@swcstudiospace) © 2026`.** Contradicting evidence in-tree: LICENSE header says "or any later version", holder line reads `Autonogrammer Contributors`, package.json says `AGPL-3.0-only`. No LICENSE edit made. User: correct holder/variant in chat to settle; until then R5 stays gated (spec LICENSE_UPGRADE hold point).
- q4 Substrate [SPE-48451]: **First-run deployment**, journaled/idempotent/health-verified (n6 default; installer audit host-side may revisit only with atomicity+rollback evidence).

## n3 Rebrand decompose [SPE-48449] → existing execution spec

- Gate 0 backup/restore (host, scratch profile) blocks R1/R3. File-disjoint units R1 source, R2 docs, R3 installer/config, R4 assets, R5 LICENSE, R6 read-only audit — full spec: tmp-REBRAND-EXECUTION.md Steps 0–4 + tmp-RESIDUAL-REPORT.md. Logo/banner finals gated on user approval (landed SVGs = draft).

## n4 Runtime+sessions decompose [SPE-48451] / n5 Auth+providers+tools [SPE-48448] → existing execution spec

- Wave 4 Core contract → Wave 5 parallel units (auth, provider framework/OpenRouter continuity, Substrate deployer, pairing, Ultrathink uplift, Realm, Swarm, Poteto default, USSR registry) → Wave 6 adapters (migration, 18 Omp ports one-batch-per-provider, USSR tools, Bot Mode foundation disabled-by-default) → Wave 7 composition. Full spec: tmp-WAVE45-EXECUTION.md. Omp matrix: tmp-OMP-PROVIDER-MATRIX.md (18 kinds INVENTORIED). USSR: tmp-USSR-MATRIX.md (42 S1) + tmp-USSR-S2-ADDENDUM.md.

## n6 Risk comparison [SPE-48452] — adopted defaults (prior graph Q5–Q12, tmp-HITL-DECISIONS.md)

- First-run Substrate > install-time (failure recovery). Local-only auth > account. Native Omp port > wrap (wrap = pinned HITL exception only). Tiered degradation: Core/Realm fail-visible, Ultrathink/Swarm/Substrate named safe fallbacks. Bot Mode foundation-only, disabled, no billing until HITL.

## n7 Quality gates [SPE-48453] — 5/5 rubric (adopted Q2)

- 5/5 = green required CI + proportionate automated tests (mocked externals) + review evidence on PR/tracker issue + docs-in-same-PR + licence/visual approval where relevant. No partial credit; inventory-only evidence = Blocked (tmp-EVIDENCE-REGISTER.md E1–E21). One reviewable PR per unit; mechanical rename separated from behaviour.

## n8 Execution waves [SPE-48454] — mapping to ROADMAP.md

- n8 W1 baseline/HITL/trackers = ROADMAP W1–2 (Done, artifacts tmp-\*). Gate 0 + n8 W3 (R1/R4/R5) = ROADMAP W3 (In progress, host steps owed). n8 W4 (R2/R3/Core) + W5 (Substrate/auth) = ROADMAP W4–5. n8 W6–13 (pairing/Realm/A2/Ultrathink/OpenRouter/Omp×18/USSR/session-defaults/Swarm/BotMode) = ROADMAP W5–7. n8 W14–15 audit/ship = ROADMAP W8–9.
- Ship assessment: **BLOCKED in realm** — no git/PR/reviewer/CI tooling; ultrathink-ship external exec denied (same class as kickoff). Host ship only, 5/5 evidence rule above. Linear state moves: not performed (no Linear MCP tool in this session); identifiers SPE-48447…SPE-48511 per ISSUES block are the trace keys for host sync.

## Assumptions requiring user correction if wrong

1. q3 holder/variant above. 2. Q5–Q12 defaults (tmp-HITL-DECISIONS.md) still stand. 3. Landed logo/banner SVGs acceptable as draft pending approval. 4. Prior-graph source locations (oh-my-pi etc.) still authoritative.
