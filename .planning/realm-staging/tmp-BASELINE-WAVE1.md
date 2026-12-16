# Wave 1 Baseline — n1 [SPE-48447] (graph ut-2d2d53eee2-f2cb8d48)

Consolidation of repository evidence verified in-realm 2026-12-14/14b. Prior detailed traces cited, not duplicated. Kickoff: skill read via grep (external exec denied); clarify tool unusable in this harness → blocking defaults adopted per kickoff line 102, assumptions listed in tmp-WAVE-PLAN-UT2.md. No product code edited this wave.

## Stack / entry points

- pnpm workspace monorepo, Node >=24 (package.json engines, mise.toml), packageManager pnpm@10.33.2. Root name already `autonogrammer`, license `AGPL-3.0-only` (JSON.parse verified).
- Packages: desktop (Electron main/host/renderer), web/server, ui (React+Zustand), services, rpc, shared (protocol/platform), client SDK, apps/zcode-cli (Agent CLI/runtime). Authority: AGENTS.md repo rules.

## Discovered commands (not run — see Baseline results)

- `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check --changed`, `pnpm verify:pre-push`, `pnpm test:engineering <file>` (AGENTS.md; package.json scripts).

## Baseline results — NOT RUN in realm (honest Blocked)

- `node scripts/check-workspace-freshness.mjs` → FAIL `spawn git ENOENT`. git absent (exit 127), pnpm absent, corepack mkdir '/sandbox/.cache/node/corepack/v1' ENOENT, no node_modules. Build/test/lint/typecheck/CI evidence: **Blocked**, host-only. Pre-existing failures: unknown until host baseline.

## Outstanding milestones / phases

- No .planning/ in realm (denied). Root ROADMAP.md Waves 1–9 (Ultrathink graph ut-026acdbc5d-8af00c64): W1-2 Done, W3 In progress, W4 Pending, W5 Pending, W6 Blocked-on-inputs→evidence-resolved, W7-9 Pending. This graph n8 Waves 1–15 map onto ROADMAP Waves 1–9 (see tmp-WAVE-PLAN-UT2.md).

## OpenRouter / auth / session traces (prior evidence, cited)

- Contract seams: tmp-CONTRACT-TRACES.md (ProviderRegistry, credential-security bound stores, session-control). Credential pattern verified prior: packages/shared/src/credential-security/ (systemCredentialCipher, bound store) — E16 Partial.
- No-base-provider rule: user directive + spec. ZCode preset demotion/removal is Wave 5 unit PR-A2 (host), not done in realm.

## Rebrand inventory (verified this session)

- README.md: 60 zcode lines (14 changelog-keep / 11 ZCODE\_-compat / 4 @zcode/ / 4 zcode-cli; ~27 prose/bin remainder). README.en.md: 58, identical classes. CONTEXT.md: 1 justified (`zcode-plugins-official`).
- docs/: 1276 of 2631 files contain zcode (i). Full classification host-side. Detail: tmp-RESIDUAL-REPORT.md.
- LICENSE: §§0–17 each once; header `AGPL-3.0-or-later` wording vs package.json `AGPL-3.0-only` MISMATCH; holder placeholder `Autonogrammer Contributors`. Canonical SPDX diff owed host (no network).
- Assets: logo/banner SVGs landed + wired in README.md/README.en.md (alt text verified). public/logo/icons/\* are STALE original icons (512 md5 = packages/desktop/build/icons/512x512.png), not new-logo exports.

## HITL / licence flags carried to n2

- q3 holder+variant unconfirmed by user in chat (see assumptions). Logo direction: SVG landed prior session, user approval of final direction still owed (spec BRANDING_ASSETS APPROVAL gate) — treat merged SVGs as unapproved draft pending user acceptance.
