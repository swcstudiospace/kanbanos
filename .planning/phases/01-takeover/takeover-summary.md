# Takeover record — Omp → Muse continuation (2026-12-17)

The Omp /gsd-poteto session `01a27f3d` for this repo died on a 429 rate limit at
03:34 AEDT, 2026-12-17. Muse continued the session as a four-wave takeover
(tracked item `goal_3a6d26231364`). All coding went through the Realm muse-ssh
surface; the binding pre-flight for this workspace passed 7/7 (receipt
`kanbanos-binding-receipt-20261217-resume.json`: labelled muse-ssh probe
done/active, sandbox session p47963fa2f85d, tool totals 1830→1832).

Merge gate for every PR below: all CI checks green **and** ultrathink-review
5/5. Greptile is never invoked (standing policy). No owner exception was used.

## Wave 1 — connectors (done before the resume run)

- PR #2 merged to main at 5/5 + green CI; merge commit `b0f7a405`.
- Post-merge main CI: run 49852778973, completed success (all 5 jobs).
- Bootstrap runtime tests (verified in the resume run, deps built first):
  `tests/auth-login.test.ts` 25/25 pass;
  `tests/process-provider-registry-runtime.test.ts` initially inconsistent
  (36/37, then 10/12 — the failing case asserted the standalone runtime
  downloads remote Built-in releases). That behaviour was deliberately
  removed by the Wave 2 wiring; the test was rewritten to the bundled-only
  contract in PR #7 and now passes (see Wave 2). One case in the same file
  (file-update republication) is timing-sensitive under parallel load and
  passes on clean runs (12/12).

## Wave 2 — auth package + provider catalog + registry wiring

The original stack (branch `lane/auth-providers`, commits `2b45e6f5`,
`29f55bdb`, `e688cee7`) was opened as umbrella PR #3. Its diff was 7,233,279
bytes; ultrathink-review's Ember core hard-fails above 512 KiB
(`MAX_EMBER_DIFF_BYTES`), so every review round skipped. PR #3 was closed as
superseded (with an explanatory comment) and the stack landed as three
reviewable PRs:

- **PR #5 — @kanbanos/auth package.** Review rounds (head → score):
  45d3c431 → 3/5, 92ffec96 → 3/5, d8ae0859 → 4/5, 5556796a → 4/5,
  7ded6e72 → 3/5, 1d4a8125 → 3/5, 34de9084 → 3/5, b7a5745e → 4/5,
  b90cf5ab → 4/5, 792c996f → 3/5, 001bea70 → 4/5, afe3ea41 → 3/5,
  dad7bb7f → 4/5, 6de06ec5 → 4/5, 616b7430 → **5/5** (0 comments).
  Merged `8ca8d432`; post-merge main CI run 49885592233 completed success.
  Auth tests 81/81 and `tsc --noEmit` exit 0 at the final head. (One review
  run against a stale head scored 2/5 and was discarded.)
- **PR #6 — provider catalog.** The three generated JSONs (~7 MB) are
  excluded from review; review ran scoped via `--diff-file` (60–71 KB
  scoped diffs), and the generated files are verified by the generator's
  `--check`. Rounds: 352db3d9 → 4/5, 99f7bdac → 3/5, 8483f3e6 → 4/5,
  239cea77 → 3/5, 44811db5 → 3/5, 9d5f5bec → 3/5, a358b5f5 → **5/5**
  (0 comments). Merged `c3c3220d`; post-merge main CI run 49896137194
  completed success.
- **PR #7 — registry wiring completion.** The original wiring commit left
  stale tests and dead refresh callbacks; the PR grew to finish the
  bundled-only migration end to end (dead-callback removal, bundled-only
  test contracts, an upstream-snapshot correction for
  `tui-prompt-handler-runtime.ts`, background-check error sinks in
  services and bootstrap). Rounds: 6f90a84b → 3/5, 797d8969 → 4/5,
  6326bb99 → 4/5, 3753f3a3 → 4/5 (one result discarded: a stale-head run
  overwrote the JSON), 403b9856 → **5/5** (0 comments). Merged `8582c21f`;
  post-merge main CI run 49915314161 completed success.
  Local verification at the final head: bootstrap vitest 20/20 (cadence +
  registry-runtime files), CLI provider-runtime-env tests 4/4, repo
  typecheck exit 0, repo `oxfmt --check` exit 0 (10,385 files).

## Wave 3 — onboarding spec (PR open, gate-blocked, owner ruling needed)

- Spec extracted verbatim from the dead session's `OnboardAuthor.md`
  (lines 2–101; sha256 of the extraction
  `1927a2c2fcc7f50d1635fb2f5a7071aeefa7edc25d0d1d10a2e9b694a8e97f54`) and
  written via Realm to `specs/integrations/onboarding.md` on branch
  `lane/onboarding-spec` (commit `679d657e`; one formatting-only follow-up
  `be8e2bed` for `fmt:check` — wording unchanged). PR #4's CI is fully green.
- Review: round 1 (be8e2bed) → 3/5, round 2 (after the auth package landed
  on main) → 2/5. The findings are internal to the verbatim text: it
  describes non-existent code in the present tense (`packages/integrations`,
  `state-machine.ts`/`TRANSITIONS`, `deriveConnectionState`, …), cites
  acceptance tests that do not exist, contradicts itself on credential
  ownership (disconnect cannot delete MCP OAuth tokens held by
  `SharedKanbanOSCredentialStore`), and leaves the CodeRabbit key path
  undefined (stored key vs `CODERABBIT_API_KEY` env).
- The takeover brief requires the spec verbatim; the gate requires 5/5; no
  owner exception exists. PR #4 is therefore left **open and unmerged**
  pending the owner's ruling (amend the spec vs. accept it as a historical
  record). It was not silently rewritten and not merged below the gate.
- Cross-references in the spec that do not exist in the repo:
  `.planning/phases/00-discovery/onboarding.md`, `packages/integrations`,
  `packages/integrations/test/*`. `packages/auth/src/CONTRACT.md` exists
  (landed with PR #5).

## Wave 4 — Boot / Realm / Zai lanes (in progress)

The three author sessions (BootAuthor, RealmAuthor, ZaiAuthor) all died on
429s; their companion files were empty, so the lanes were re-run from the
original briefs under the owner's 2026-12-16 HITL decisions (recorded in the
briefs; not re-asked). Deliverables are drafted for all three lanes in the
strict FILE/EDIT/NOTES format and are being applied lane by lane, each as
its own gated PR, in the order Boot → Realm → Zai:

- **Boot (Lane F):** `specs/connectors/boot-wiring.md` +
  `connectors-boot.ts` + tests; disable attempts are collected inside the
  new module (no pre-existing config seam); follow-ups noted for threading
  the boot handle into app/server options.
- **Realm (Lane E):** new `packages/realm-client` (typed refusals,
  session-private sibling worktrees, lease reconciler, bypass guard) +
  `specs/realm/realm-isolation.md` + upstream requests UR-1…UR-9. Open
  fork: the pinned Realm has no stable one-shot CLI tool subcommand, so
  tool dispatch goes through an injected `RealmToolCaller` and refuses
  `tool_transport_unavailable` when absent (UR-8).
- **Zai (Lane I):** zcode.z.ai coupling removed (gateway rewrite, hosted
  OAuth constants, updater/CDN/rewards surfaces), GitHub Releases updater,
  legacy allowlist reduced by exactly the 8 verified paths.
  `packages/desktop/src/main/manifestUpdateProvider.ts` must be deleted
  manually at apply time (the FILE/EDIT format has no delete block).

## Tracker mirror

The Autonogrammer-upgrade ROADMAP above references Linear issues
(SPE-48372+) for that programme. This takeover has no Linear/Notion issues
of its own and the repo contains no live tracker-sync path for it; its
record is this file, `.planning/STATE.md`, the ROADMAP addendum, and the
tracked item `goal_3a6d26231364`.

## Unverified / open at the time of writing

- Wave 4 lanes not yet applied or gated (see above).
- PR #4 owner ruling outstanding (Wave 3).
- `apps/kanbanos-cli` full unit suite (`cli.unit.test.ts`) cannot run in
  this checkout: `@kanbanos/core` fails to build on mainline code
  (`src/tool/native-tools.ts` TS2741, pre-existing; PR #7 touches no core
  files). The suite's updated assertions were verified by inspection and
  by the passing targeted suites.
- The upstream-snapshot correction in PR #7 was applied host-side because
  the 1.5 MB JSON exceeds the Realm write size cap (1 MiB); the change is
  three lines and is disclosed in PR #7's commit message.
