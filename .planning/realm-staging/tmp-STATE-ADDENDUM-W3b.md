# STATE Addendum W3b — Step 1 dry-run verified, application permission-blocked

Append to tmp-STATE.md + tmp-STATE-ADDENDUM-W3.md.

- Exec realm restored (read-only for sandbox user). Dry-run of frozen Step 1 replacements (tmp-WAVE3-STEP1-PLAN.md, corrected): README.md occ 1/2/1 exact, total 60→57; README.en.md occ 3 exact, total 58→56; changelog/env/pkg/path keep-classes unchanged (14/11/4/4 per file).
- Application BLOCKED in realm: exec write EACCES (root-owned workspace files/dir); write-tool whole-file rewrite rejected (12 KB READMEs not reliably reconstructable from elided realm reads). No files modified (grep confirms headings still present).
- Host: run one-liner in tmp-WAVE3-STEP1-PLAN.md, recount (57/56, 14/11/4/4), update tmp-RESIDUAL-REPORT.md, then PR-1 with green CI per Q2.
