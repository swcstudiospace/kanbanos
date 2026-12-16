# Wave 3 Step 1 Plan — docs prose sweep (PR-1 staged, host-merge)

Phase discovery: ROADMAP.md Waves 1–9; W1–2 Done, W3 first incomplete (In progress). Workbook: discuss→plan→execute serialized inline (no task tool in session). Principles: name-the-data-shape-first (classification below frozen before any edit); prove-against-artifact (counts before/after, justified classes unchanged).

## Frozen replacement list (prose product name only)

README.md:

- `### ZCode 命令行版` ×2 → `### Autonogrammer 命令行版`
- `按下方“ZCode 命令行版”打包章节` → `按下方“Autonogrammer 命令行版”打包章节`
- `将 ZCode 拖入"应用程序"` → `将 Autonogrammer 拖入"应用程序"`
  README.en.md:
- `ZCode CLI distribution` ×3 (headings ×2 + ref) → `Autonogrammer CLI distribution`

## Explicit KEEP (not Step 1)

- 14+14 changelog `ZCode v…` lines (historical record).
- `ZCODE_*` env lines, `.zcode/` home, `zcode-plugins` repo, marketplace id (Step 3 compat).
- `@zcode/*`, `apps/zcode-cli`, `build:zcode`, `dist/zcode/`, `bin/zcode*`, `zcode.cjs`, bare `zcode` bin invocations, `/Applications/ZCode.app` path (Step 2/3 with bundle/bin rename + lockfile).

## Verified dry-run (2026-12-14, exec node, no writes)

- README.md: occurrences 1/2/1 exact. Lines: total 60→57, changelog 14, env 11, pkg 4, path 4 — all keep-classes UNCHANGED. (Ref line still contains `@zcode/cli`, so total drops 3, not 4.)
- README.en.md: occurrences 3 exact. Lines: total 58→56, changelog 14, env 11, pkg 4, path 4 — keep-classes UNCHANGED.
- Earlier plan totals (56/55) were wrong due to ref-line overlap; corrected totals are 57/56.

## Execution status — BLOCKED in realm on permissions

- Exec sandbox user cannot write workspace files: `EACCES` on README.md overwrite AND on new-file creation in root-owned dir. Write-tool route exists but README full content (12 KB) exceeds reliable realm-read reconstruction (elided middles) — whole-file rewrite from reads rejected as unsafe.
- Host applies in one step (assertions included):
  `node -e "const fs=require('fs');const jobs=[['README.md',[['按下方“ZCode 命令行版”打包章节','按下方“Autonogrammer 命令行版”打包章节',1],['### ZCode 命令行版','### Autonogrammer 命令行版',2],['将 ZCode 拖入\"应用程序\"','将 Autonogrammer 拖入\"应用程序\"',1]]],['README.en.md',[['ZCode CLI distribution','Autonogrammer CLI distribution',3]]]];for(const[f,reps]of jobs){let t=fs.readFileSync(f,'utf8');for(const[a,b,n]of reps){if(t.split(a).length-1!==n)throw new Error(f+' occ '+a);t=t.split(a).join(b)}fs.writeFileSync(f,t)}console.log('sweep ok')"`
  Then recount: totals 57/56, keep-classes 14/11/4/4 each; update tmp-RESIDUAL-REPORT.md.
- Host-only regardless: LICENSE canonicalize (q3 unconfirmed), icon raster exports (no rasterizer), Step 2 lockfile (no pnpm/git in realm), baselines + PR/CI 5/5.
