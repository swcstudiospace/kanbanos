# Wave Plan UT3 — n2–n8 (graph ut-2d2d53eee2-845fb803, degraded second-uplift)

## Clarifications q1–q4 (blocking defaults adopted; ask tool unusable in harness — correct in chat to settle)

- q1 License [SPE-48619]: **ASSUMED AGPL-3.0-only, holder `Spectrum Web Co (@swcstudiospace) © 2026`** (evidence: gsd-pstack header). In-tree contradiction: LICENSE header `-or-later` wording + `Autonogrammer Contributors` holder. LICENSE untouched; U6 gated until user confirms exact holder/year/variant.
- q2 Renaming: **Rename with temp aliases** — matches adopted Step 3 (legacy `ZCODE_*`/protocol/marketplace ids keep-readable, `AUTONOGRAMMER_*` primary at migration, originals preserved).
- q3 Deploy: **Per-user signed deploy at first run** — refines prior first-run decision: per-user (not system-wide), signed integrity, backup/rollback, explicit pairing+revocation.
- q4 Bot Mode: **Contract-only first** — foundation contracts/isolation/audit/stop design, disabled by default, no billing/live provisioning (prior Q9).

## HITL-1..9 register (n2 [SPE-48619])

| ID                  | Status                                                                                                                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 License           | ASSUMED (q1 above), blocker for U6                                                                                                                                                                       |
| 2 Rename compat     | Adopted alias/migration default (q2); per-identifier map in tmp-RESIDUAL-REPORT.md (root docs), full map host                                                                                            |
| 3 Runtime sources   | Prior inventory tmp-SOURCE-INVENTORY-V2.md (oh-my-pi MIT 18 kinds; gsd-pstack 42; agent-swarm 30; realm/substrate/ultrathink roots); pinned commits host re-verify                                       |
| 4 Substrate install | Adopted q3 per-user signed first-run; targets/permissions host installer audit                                                                                                                           |
| 5 Auth/storage      | Adopted local-only identity-only, no tokens; store = existing credential-security pattern (prior trace), plaintext prohibited                                                                            |
| 6 Omp/USSR          | Inventoried (tmp-OMP-PROVIDER-MATRIX.md 18; tmp-USSR-MATRIX.md 42 + S2 addendum); ports/registrations host per-item                                                                                      |
| 7 Session semantics | Adopted: Realm-per-session, bounded phase-gated Swarm, default gsd-poteto + explicit retained                                                                                                            |
| 8 Bot Mode          | Adopted q4 contract-only                                                                                                                                                                                 |
| 9 External/gates    | .planning (tmp-\*) execution authority in realm, Linear tracking ids pre-created, Notion mirror host-only; 5/5 rubric = adopted Q2 (green CI + tests + review evidence + docs + licence/visual approval) |

## n3 Rebrand U0–U7 [SPE-48621] → status

U0 contract = tmp-REBRAND-EXECUTION.md + residual map (root slice done, full map host). U1 source renames host. U2 compat layer host (Step 2/3 specs). U3 docs/UI host (docs/ 1276 files). U4 assets: logo/banner SVGs landed (draft, approval owed), raster exports owed (no rasterizer), stale icons md5-verified. U5 README: root prose DONE this cycle (57/56), license line gated q1. U6 LICENSE gated q1. U7 brand CI gate not built (host, seeded-violation test required).

## n4 Runtime slices A–D [SPE-48620] → status

Spec tmp-WAVE45-EXECUTION.md (Core contract → Substrate deployer → pairing → Realm → Ultrathink → session pipeline → Swarm; auth PR-A1/A2; OpenRouter regression PR-P1). All HOST-PENDING: no git/pnpm/task in realm; contracts traced prior (tmp-CONTRACT-TRACES.md), no invented APIs.

## n6 Linear/Notion/PRs [SPE-48623] → local fallback ACTIVE

No Linear/Notion MCP in realm toolset → no sync claimed, no rows created by me. Ids SPE-48618…SPE-48682 (this graph) + SPE-48447… (prior) are trace keys in tmp-STATE\* artifacts. Host: reconcile/upsert-by-key, dry-run twice, PRs per slice to Main.

## n5 Providers/toolkit/defaults [SPE-48622] → status

OpenRouter continuity = regression-first host item. Omp 18 kinds inventoried only (port order 3→6/1/2→8/9/7→4/5/12→agents). USSR 42 S1 + swarm S2 inventoried; registry framework = Wave 5 host unit. Session defaults (uplift/Realm/Swarm/Poteto) host Wave 5/7 per spec.

## n7 Sequencing [SPE-48624] — adopted

HITL-gated, contracts-first, single-owner slices; reject big-bang/rebrand-only/runtime-only. Degradation rules per spec (Substrate/Realm fail-visible, Swarm partials labelled, provider/tool isolation, Bot disabled, sync local-authoritative).

## n8 Waves W1–W10 → ROADMAP.md Waves 1–9 mapping [SPE-48625]

W1 HITL/map/contracts = ROADMAP W1–2 Done(artifacts). W2 U1–U4+sync-tool = ROADMAP W3 (root U5-prose partial done; rest host). W3 U5/U6 = ROADMAP W3 license/README remainder. W4 U7 gate = ROADMAP W3/W8. W5 Core = ROADMAP W4. W6 Substrate+auth = ROADMAP W5. W7 USSR+Omp/OpenRouter = ROADMAP W5–6. W8 session defaults = ROADMAP W5/W7. W9 Bot = ROADMAP W6 foundation. W10 audit/ship = ROADMAP W8–9.
Ship: BLOCKED in realm (CLI exit 126, attempts in tmp-STATE-ADDENDUM-SHIP2.md). Host ship only.

## Assumptions summary (correct in chat if wrong)

q1 holder/variant; q2 aliases; q3 per-user signed first-run; q4 contract-only Bot; Q5–Q12 prior defaults; landed SVG draft acceptable pending approval.
