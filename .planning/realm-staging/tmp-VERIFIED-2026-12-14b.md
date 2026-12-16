# Verified addendum — 2026-12-14b (gsd-poteto re-run, inline discovery)

Method: realm read/grep/exec inside workspace only. No host, no git, no task tool (preflight BLOCKED depth). HITL `ask` tool failed repeatedly (empty-form loop, system halt) — questions recorded in tmp-HITL-DECISIONS.md addendum below, NOT asked interactively this session.

## Confirmed in this session

- `node scripts/check-workspace-freshness.mjs` FAILS: `spawn git ENOENT` (git fetch origin --prune). No git binary in realm exec (exit 127).
- No `pnpm` binary; `corepack pnpm --version` FAILS: mkdir '/sandbox/.cache/node/corepack/v1' ENOENT. `node_modules` absent. typecheck/lint/architecture:check NOT runnable here. No PR/CI/merge possible in realm.
- `package.json` parses (node JSON.parse): name=`autonogrammer`, license=`AGPL-3.0-only`, tail clean (ends license field). Prior "tail defect" NOT reproduced.
- LICENSE headings: sections 0–17 each once (grep). Prior E4 claim "§11 dup, §6 truncated" NOT reproduced on current file (sha256 0038da01…). Full canonical diff vs SPDX still owed on host (no network).
- LICENSE mismatch CONFIRMED: header grants "either version 3 … or any later version" (= AGPL-3.0-or-later) vs package.json `AGPL-3.0-only`. One must change to match. Holder line currently `Copyright (C) 2026 Autonogrammer Contributors` vs evidence `Spectrum Web Co (@swcstudiospace) ©2026` (gsd-pstack). HITL pending — do not guess legal holder.
- Icons STALE CONFIRMED: `public/logo/icons/512x512.png` md5 `2c7aed3a9dce899611a923794789b5c9` identical to `packages/desktop/build/icons/512x512.png`. All `public/logo/icons/*` dated at original checkout (Dec 14 05:27), i.e. pre-existing ZCode icons, NOT raster exports of `public/logo/autonogrammer-logo.svg`. E2 remains Partial; exports + desktop slots still owed (host rasterizer or node canvas pipeline).
- README.md head rebranded (title, banner img+alt) but body still ZCode prose, `ZCODE_*` env, `zcode` bin, `@zcode/*` filters, changelog lines. Per tmp-REBRAND-EXECUTION.md Steps 1–3 those classes are: prose→rename, changelog→keep justified, env/protocol/bin/package names→Step 2/3 migration decisions. Residual report (E1) still Blocked on host sweep.

## HITL questions owed (ask tool unavailable this session)

1. Legal holder exact LICENSE line: `Spectrum Web Co (@swcstudiospace) © 2026` (recommended, evidence-based) vs keep `Autonogrammer Contributors` vs other legal entity.
2. License variant alignment: `AGPL-3.0-only` (recommended, matches gsd-pstack + package.json; fix header "or any later") vs `AGPL-3.0-or-later` (match current header; change package.json).
3. Execution venue: host session with git+pnpm+network+task tool for Waves 3–9 PRs (recommended; 5/5 green-CI merge impossible in realm) vs realm-staged edits only.
4. Confirm adopted defaults Q5–Q12 (tmp-HITL-DECISIONS.md) stand — user long prompt reaffirms Q1/Q2/Q8 direction; no contradiction found.

## Poteto principles applied

- "Prove it against the real artifact": hash-compared icons, JSON-parsed package.json, grep-counted LICENSE sections instead of trusting tmp claims — changed E4/package-tail verdicts from Blocked-defect to mismatch-only.
- "Deletion/boring first": no LICENSE holder edit, no icon overwrite, no sweep edits made without HITL + host verification available.
