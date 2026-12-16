# Wave 1 Baseline Refresh — n1 [SPE-48618] (graph ut-2d2d53eee2-845fb803)

Delta since tmp-BASELINE-WAVE1.md (UT2). Verified in-realm by exec node this turn. Kickoff: skill read via grep prior turns (fail-open: clarify tool unusable ×7 empty-form arrivals; Notion/Linear MCP absent in realm → skip Implementing/sync, never block; shell CLIs exit 126). No product code changed this wave; Wave 3 Step 1 README sweep was applied in prior turn-cycle (below).

## Current tree evidence (exec node, this turn)

- package.json parses: name=`autonogrammer`, license=`AGPL-3.0-only`.
- README.md sha `4b8cef4c`: total zcode lines 57, changelog 14, env `ZCODE_` 11, `@zcode/` 4, `zcode-cli` 4, omegacode 0.
- README.en.md sha `285c4f99`: total 56, same class counts, omegacode 0.
- CONTEXT.md sha `e0717488`: total 1 (justified `zcode-plugins-official`), omegacode 0.
- LICENSE: section headings 0–17 each once (grep); naive regex also matches §5 body list item `7.` — false positive, not a duplicate heading. Variant mismatch stands: header "or any later version" vs package.json `AGPL-3.0-only`; holder placeholder `Autonogrammer Contributors`.
- docs/: 1276/2631 files contain zcode (prior walk, unchanged — sweep applied to root READMEs only).

## Baseline commands / HEAD — NOT RUN (honest gaps vs n1 steps 1,4)

- git absent in realm exec (`spawn git ENOENT` on freshness script): HEAD SHA, branch, dirty-tree, submodule status UNKNOWN here — host must freeze. Branch `docs/pstack-discovery-waves` 8-ahead-of-main is host-nudge-reported only.
- pnpm absent, no node_modules: format/lint/typecheck/test/CI NOT RUN. Commands discovered (AGENTS.md/package.json): `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check --changed`, `pnpm verify:pre-push`, `pnpm test:engineering <file>`.
- Linear/Notion access in realm: NO MCP tools in this session toolset → access verdict = unavailable-in-realm; tracker rows pre-exist per ISSUES block (SPE-48618…SPE-48682 this graph). Sync/state moves NOT performed.
- OpenRouter/auth traces: prior evidence tmp-CONTRACT-TRACES.md (credential-security bound stores; ProviderRegistry seams) — unchanged, cited not re-traced.

## Migration map status (root docs slice)

- Safe/prose rename DONE for root README/README.en headings+refs (prose*left=0). Compat-sensitive classes KEPT readable: changelog 14×2, `ZCODE*\*`env 11×2,`@zcode/` 4×2, paths/bin (Step 2/3 host). Full map: tmp-RESIDUAL-REPORT.md.
