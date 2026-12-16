# Wave Plan UT4 — n2–n8 (graph ut-2d2d53eee2-48b72295, degraded second-uplift)

## Clarifications q1–q4 (defaults adopted; correct in chat to settle)

- q1 License: **Draft placeholder for now** — LICENSE stays unfinalized draft; assumed values (AGPL-3.0-only, Spectrum Web Co (@swcstudiospace) ©2026) recorded as assumption only, excluded from any 5/5 claim. Governs over UT3 q1 assumption where they conflict.
- q2 Auth: **Fail-closed adapter first** — vendor-agnostic signed-out state machine, secure store only (existing credential-security pattern), no vendor/lifetime/recovery invented; local-only posture retained.
- q3 Omp+USSR: **Audit inventories only** — 18 Omp kinds + 42 USSR S1 (+swarm S2) inventoried prior; port nothing until pinned revision+licence confirmed host-side.
- q4 Contracts: **Fail closed until confirmed** — unavailable/degraded states shown honestly; no Core interface or Desktop deployment invented in realm.

## n2 Rebrand decompose [SPE-48757] → status vs prior specs

Gate-0 migration-before-rename adopted (tmp-REBRAND-EXECUTION.md Step 3 keep-readable + W6 copy-verify migration). Sweep by area: root README prose DONE (57/56, prose_left=0), docs pilot 1 file DONE, remainder host (docs/UI_PLUGIN/DESIGN/source identifiers Steps 1–2). Assets: SVG logo/banner draft landed (approval owed), raster exports owed. LICENSE: draft-held per q1. U7 legacy-brand CI gate: not built (host, seeded-violation required).

## n3 Native session design [SPE-48760] → status

Lifecycle spec adopted from tmp-WAVE45-EXECUTION.md + UT3 n4 slices: Core contract first (registry/version/health/timeout), journaled idempotent Substrate first-run per-user signed (UT3 q3), pairing with revocation, Realm-per-session fail-visible, Ultrathink uplift with original preserved + visible fallback, Swarm bounded with partial labelling, Poteto default + manual retained. All HOST-PENDING (no contracts implemented in realm; fail-closed per q4).

## n4 Providers+toolkit map [SPE-48759] → status

OpenRouter regression-first (host, mocked; live only with user key). Omp matrix 18 kinds INVENTORIED (tmp-OMP-PROVIDER-MATRIX.md), port order 3→6/1/2→8/9/7→4/5/12→agent-kinds, one PR per provider, provenance+MIT attribution. USSR: registry framework Wave 5 host unit; 42 S1 + swarm addendum inventoried; registration per-tool with permission/safety class. No silent base provider (fresh = not-configured).

## n5 Auth+Bot design [SPE-48758] → status

Auth: identity-only adapter, separate namespaces (identity/provider/pairing/bot), states incl. expired/revoked/offline, clear/sign-out wipes only Autonogrammer material; ZCode preset demotion host PR-A2. Bot Mode: contract-only foundation (UT3 q4), disabled-by-default, isolated vault/profile, audit log, stop control, no billing.

## n6 HITL blockers [SPE-48761] — register (15 questions → defaults)

License=draft-held · Omp=audit-only · USSR=audit-only · Five-project contracts=fail-closed/unavailable · Substrate=journaled idempotent per-user signed first-run (host audit) · Ultrathink fallback=visible degraded, original preserved, never silent · Migration=no rename without backup+rollback tests · Auth=fail-closed signed-out, secure store only · Bot platform/isolation=deny-by-default, no inherited creds · Bot monetisation=flag-only, nothing invented · Bot analogy=lifecycle concepts only · Brand=draft unapproved pending approver · Confidence/CI=no 5/5 claim without evidence bundle+green required checks · Linear/Notion=local artifacts authoritative, sync host-only, no duplicates · HITL channel=chat-recorded decisions in tmp-\* artifacts.

## n7 Verification [SPE-48762] — adopted strategy

Only n1-discovered commands verbatim (host): typecheck/lint/architecture:check/verify:pre-push + brand sweep w/ allowlist + OpenRouter mocked regression + failure-injection (Substrate partial/rollback, Realm fail, uplift fallback, Swarm partial/cancel, auth expiry/revocation, Bot isolation) + secret scan + a11y walkthrough. Gates that cannot run = Blocked, never passed. 5/5 only with full evidence bundle (adopted Q2 rubric).

## n8 Waves W1–W8 → ROADMAP mapping [SPE-48763]

W1 fact/HITL/manifests/fixture/draft-assets = ROADMAP W1–3 (root-done, host remainder). W2 HITL closure+plans = ROADMAP W1–2 artifacts (assumptions recorded). W3 rebrand/config/assets/LICENSE = ROADMAP W3. W4 Substrate/Ultrathink/Realm/Swarm/Core modules = ROADMAP W4–5. W5 auth/providers/USSR/Bot = ROADMAP W5–6. W6 unified session = ROADMAP W5/W7. W7 evidence suites = ROADMAP W8. W8 merge/audit/complete = ROADMAP W9. Ship BLOCKED in realm (exit 126 ×2 attempts, tmp-STATE-ADDENDUM-SHIP2.md).

## Assumptions (correct in chat if wrong)

q1–q4 defaults above; prior Q5–Q12 defaults; SVG draft acceptable pending approval; prior source locations authoritative pending host pin verification.
