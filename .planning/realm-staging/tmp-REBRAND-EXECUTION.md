# Rebrand Execution Spec (host) — W3 sweep [SPE-48433]

Prereqs: host checkout with git+pnpm, clean tree, branch per PR. Inventory/classes: tmp-REBRAND-INVENTORY.md. Order = smallest blast radius first; each step its own PR, green CI + 5/5 (Q2) to merge.

## Step 0 — baselines (before any rename)

1. `pnpm install` (regenerates lockfile store link), record green baselines: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check --changed`, OpenRouter mocked regression (`pnpm provider:regression` with dummy keys).
2. Fix known realm defects first: LICENSE canonicalize (curl SPDX AGPL-3.0-only.txt; keep header above 'GNU AFFERO' line; replace legal holder placeholder), `git diff package.json` revert tail line(s) to HEAD keeping name/license edits, icon raster exports into public/logo/icons + packages/desktop/build slots.

## Step 1 — docs prose sweep (PR-1, no code identifiers)

- Root docs already done in realm: README.md, README.en.md (heads), CONTEXT.md (title/L10), banner+logo assets.
- Remaining docs: `rg -i zcode docs UI_PLUGIN.md UI_PLUGIN.en.md NOTICE.md DESIGN.md` — rename prose occurrences of product name; KEEP historically justified changelog lines and upstream Z.AI attribution in NOTICE.md/THIRD-PARTY-NOTICES.md. Verify: `rg -i zcode docs | wc -l` only justified remainders (record in residual report).

## Step 2 — package/bin rename (PR-2, lockfile)

- `@zcode/*` → `@autonogrammer/*` (40+ package.json names + all import sites), root name already `autonogrammer`, CLI bin `zcode` → `autonogrammer`, `dist/zcode/` → `dist/autonogrammer/`, install paths `~/.zcode` → `~/.autonogrammer` (write side only; read-compat in Step 3).
- `pnpm install` regen lockfile; `pnpm typecheck && pnpm lint && pnpm architecture:check --changed` must pass (module ids in architecture-policy.yaml may need adopt/update — never hand-edit baseline without review).

## Step 3 — legacy identifiers + migration read-compat (PR-3)

- KEEP readable: `ZCODE_*` env vars (fallback when `AUTONOGRAMMER_*` unset), `zcode:` protocol channels, `zcode-artifact://` scheme, `.zcode/` data dir, marketplace id `zcode-plugins-official`, persisted session/config keys.
- Add `AUTONOGRAMMER_*` as primary for new writes; migration module (W6) copies legacy→new with consent, never deletes originals. Tests: env fallback both ways, legacy session load, migration preserves originals on failure.

## Step 4 — residual report + verification (PR-4/docs)

- `rg -i zcode` over tracked files; publish residual-reference report classifying every remainder (justified: changelog, NOTICE upstream, legacy-compat identifiers, vendored third-party/).
- Acceptance: zero unjustified hits; logo contrast/legibility evidence at 16px + light/dark; README render check.

Rollback: each PR is independently revertible; Step 2 is the only lockfile-touching step — revert restores @zcode/\* names wholesale.
