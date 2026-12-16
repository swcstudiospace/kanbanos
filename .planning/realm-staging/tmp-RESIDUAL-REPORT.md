# Residual ZCode Reference Report — Wave 3 Step 4 (partial, realm 2026-12-14b)

Method: `grep -i -c zcode` + per-class `grep -c` in realm exec, root docs only. Full-repo sweep + `docs/` + `UI_PLUGIN*.md` + `DESIGN.md` owed on host (E1 remains Blocked until sweep executes there). Classes per tmp-REBRAND-EXECUTION.md Steps 1–3.

## Counts (lines containing match; classes overlap, do not sum to total)

| File         | Total `zcode` (i) | Changelog `ZCode v` | `ZCODE_` env | `@zcode/` pkg | `zcode-cli` path |
| ------------ | ----------------- | ------------------- | ------------ | ------------- | ---------------- |
| README.md    | 57 (was 60)       | 14                  | 11           | 4             | 4                |
| README.en.md | 56 (was 58)       | 14                  | 11           | 4             | 4                |
| CONTEXT.md   | 1                 | 0                   | 0            | 0             | 0                |

Step 1 prose sweep APPLIED 2026-12-14 (tmp-WAVE3-STEP1-PLAN.md): README.md sha 4b8cef…, README.en.md sha 285c4f…; prose_left=0 both; keep-classes unchanged verified by exec node recount.

Docs pilot APPLIED 2026-12-14: docs/ui/settings-command-source-filter.md sha b5ede213… → d19626bc… (3 prose `ZCode Agent` → Autonogrammer; `zcodeAgent` identifier lines 5 + `.zcode/` paths preserved; capital-ZCode prose now 0). Method: staged-hash verified before apply (same as READMEs). Remaining docs/ files: 1275 of 2631 still contain zcode — per-file classification host-side (pilot proves method, not coverage).

Docs batch 2 APPLIED 2026-12-14 (same staged-hash method, occurrences asserted): docs/mcp-image-payload-test-server.md 9e600f6c… → 512afaca… (3 prose; server-name/config-path identifiers kept, total-i lines 3); docs/mcp-unreachable-test-server.md 63badc7c… → 593dfc36… (3 prose; test server/command identifiers kept, total-i 4); docs/ui/message-link-context-menu.md ec1359c5… → 52919221… (在 ZCode 中打开 ×2 + Open in ZCode ×1 → Autonogrammer; total-i 0, fully clean). Capital-ZCode prose now 0 in all three. Note: link-menu doc now ahead of UI code strings — Step 2 must rename code copy to match.

## Classification of README.md remainder (~27 lines after named classes, overlap caveat)

- JUSTIFIED KEEP: 14 changelog lines (`更新至 ZCode v…`) — historical version record per Step 1. Same 14 changelog lines in README.en.md (identical class counts 14/11/4/4; remainder ~25 lines, same Step 1/2/3 classes).
- STEP 3 LEGACY-COMPAT KEEP READABLE: 11 `ZCODE_*` env lines (+ `.zcode/` home, `ZCODE_DATA_BASE_DIR` examples) — remain readable fallback; `AUTONOGRAMMER_*` primary added at W6 migration, originals preserved.
- STEP 2 PENDING (pnpm lockfile): 4 `@zcode/` filter lines, 4 `zcode-cli` path lines, `build:zcode`, `dist/zcode/`, `bin/zcode(.mjs)`, `zcode.cjs` — rename requires package/bin rename + `pnpm install` regen; NOT done in realm (no pnpm/git).
- STEP 1 PROSE PENDING: `ZCode` product-name prose/headings (`ZCode 命令行版`, `ZCode.app`, `将 ZCode 拖入…`), bare `zcode` bin invocations in prose, `zcode-plugins` PR reference — rename prose to Autonogrammer at host PR-1; bin-invocation lines change only with Step 2 bin rename. UPDATE: root README/README.en prose headings+refs renamed (prose_left=0); `/Applications/ZCode.app` path and bare bin invocations remain Step 2/3 by design.
- CONTEXT.md sole hit: marketplace id `zcode-plugins-official` — JUSTIFIED KEEP (Step 3 persisted/marketplace identifier).

## Docs scope sizing (2026-12-14b, node fs walk)

- `docs/`: 1276 of 2631 files contain `zcode` (case-insensitive). Host Step 1/4 sweep must classify per file: prose product name vs env/protocol/bin/lockfile identifiers vs historical/changelog vs vendored. README.en.md banner wiring verified (`autonogrammer-banner.svg` img + alt, line 4).

## Acceptance (host)

Zero unjustified hits after Steps 1–3 PRs; this report regenerated host-side over all tracked files (`rg -i zcode`) with every remainder classified. Current verdict: E1 Blocked (partial census only).
