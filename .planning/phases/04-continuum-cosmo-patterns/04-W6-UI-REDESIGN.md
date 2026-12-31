# 04 — Wave 6: UI redesign (pattern removal + continuum phase language)

Date: 2026-12-31. Lane: `feat/ui-redesign-w6-a` from `origin/main` d31c0e3.
Seat: kanbanos-w6 continuation seat 74959526 (first W6 seat ended without a
report and left no commits or edits in the clone — verified by git status/log
before work began; the redesign was built from base).

Gate law for this commission: PRs skip Muse Code Actions; merge on
all-green CI; no review score claimed. Realm is OFF by owner ruling
2026-12-31 03:51 (supersedes the plan's fresh-PASS house rule for this wave).
Owner stamp: main chat 2026-12-31 13:24 AEDT — "Unblock — process the
kanbanos-w6-ui clone".

## The eight census patterns — dispositions

1. **Dual design generations — ABSORBED.** One token set now governs both
   layers: the vendor stratum's values were folded into `@theme` (light) and
   `.dark` in `packages/ui/src/styles.css`, and the rewritten DESIGN.md is
   the single design law for the flat layer and `src/v4/`. No third
   generation was created; the flat layer (most of the app) was not deleted.
2. **Vendor-named theme strata — REMOVED.** `.theme-zai-light` /
   `.theme-zai-dark` are gone from styles.css; the fold changed no rendered
   colour (139 light / 140 dark values carried over; the stratum's values
   were already the applied defaults because preferences were normalised to
   them). `Theme = "light" | "dark" | "system"`; `normalizeThemePreference`
   migrates stored `zai-*` preferences on read; boot code in web, web-share
   and desktop applies only the `dark` class. A `.theme-scope-light` scope
   class carries the light token set for subtrees that must render light
   (document previews) — scoped application of the same tokens, not a theme.
   Two boundaries keep the legacy names as **their own wire contracts**:
   the Rewards web app URL/bridge value (`packages/shared/src/rewardsEmbedded.ts`)
   and the embedded coding-plan website's `kanbanos-theme` localStorage
   (`CodingPlanEmbeddedTheme`) — the app maps its resolved theme at those
   boundaries. Recorded in DESIGN.md "Theme Modes".
3. **Ambient/decorative canvases — REMOVED.** Deleted:
   `v4/highspeed/HighSpeedDiffusionCanvas.tsx` (+ `highSpeedDiffusion.ts`),
   `components/ui/floating-particles.tsx`,
   `onboarding/OnboardingMeshBackground.tsx`, `onboardingMeshRenderer.ts`,
   `onboardingLogoSweep.css`. The highspeed composer keeps its phase machine
   and callback contract (500ms delay, 1400ms diffusion, model switch at
   0.8, handoff at 0.84, transitionend + 1000ms fallback) on a CSS gradient
   layer (`kanbanos-highspeed-diffusion`) and a static radial-gradient
   particle dot field; reduced motion fires the callbacks immediately, as
   the canvas did. The onboarding hero is now its static surface.
4. **Wall-clock tickers — ALREADY LANDED BY W3 (verified, no W6 change).**
   `packages/ui/src/lib/shared-clock.ts` + `hooks/useSharedNow.ts` exist;
   the workflow-graph ticker rides the shared clock; remaining `setNow`
   calls are event-driven state updates. W6 documents the rule in
   DESIGN.md "Motion".
5. **Phase pills — REPLACED by the continuum phase language.** New module
   `packages/ui/src/components/continuum/phase.ts` (the single translation
   table: board columns per 04-CENSUS §3.7, workflow step statuses, workflow
   run statuses) + `ContinuumPhaseMark.tsx` (phase-token dot, phase name as
   real text, `describePhase` summary as tooltip, `data-continuum-phase`).
   Tokens `--color-phase-{proposed,active,gated,held,landed}` added for
   both themes. Run-status dots/text in `run-status-presentation.ts` are
   re-expressed on phase tokens.
6. **Board columns as colour buckets — REPLACED.** `COLUMN_CONTINUUM_PHASE`
   (re-exported from `board/columnLabels.ts`); BoardMainView renders a
   `ContinuumPhaseMark` in every column header and carries
   `data-continuum-phase` on the section; workflow spine stations and
   agent pills carry the same attribute. Columns are phases with names,
   not colour buckets.
7. **Layout-compensation hacks — RECLASSIFIED, retained as named
   exceptions.** `components/ui/menuLayoutShiftGuard.ts` is a mis-click
   safety guard (swallows clicks on menu items that moved within 400ms
   after async content shifts them; E2E depends on `data-layout-settling`)
   — retained; DESIGN.md records the by-construction rule for new menus
   (async menu content must reserve space). The double-rAF sites in
   `v4/ConversationTimeline.tsx` (scroll-memory restore: correction frame
   - guard-release frame) and `v4/SessionPane.tsx` (imported-share bottom
     request after async mount) are one-shot, cleanup-cancelled scroll
     coordination — retained and documented as the controlled exceptions,
     not a pattern to copy.
8. **Hand-rolled motion loops — REMOVED where decorative.**
   `ChatLoadingOrbs`' rAF sphere→glyph morph is replaced by the CSS
   `kanbanos-dot-wave` keyframe wave over the static glyph (reduced-motion
   renders the glyph still). `components/ui/smooth-metric-value.tsx` was
   dead code (no importers) — deleted. The CLI TUI's `app-motion.tsx`
   (apps/, outside this wave's package scope) is named as a remainder.

## Verification

- `packages/ui/test/continuum-phase.test.ts` (new, registered in
  `scripts/engineering-test-files.json`): 5 tests green, together with
  W3's `shared-clock.test.ts` (5 tests) — vitest engineering project.
- Repo-wide grep: no `theme-zai` selectors remain; residual `zai-light` /
  `zai-dark` strings exist only in the two external contracts above, the
  preference-migration code, the Rewards bridge, and desktop e2e fixtures
  (see follow-up).
- Typecheck / lint / full CI: see the PR for this wave.

## Scope note and follow-ups

- The fold necessarily touched `packages/shared` (remote-control theme
  seed normaliser) and the desktop renderer's boot/resource-manager code
  beyond the stamp's named packages (ui, design-runtime, web): leaving
  them would have left the stratum alive at those surfaces.
- `packages/design-runtime` needed no changes: it holds no theme strata,
  canvases or tickers (its clock is the agent-loop heartbeat).
- Follow-up (not this wave): ~120 desktop e2e test files still pass
  `zai-*` theme values into presentation helpers. Stored values migrate
  at boot, so behaviour is correct; the literals should be swept to
  `light` / `dark` in a dedicated test-hygiene change.
- Registry note: the node's lease still names the earlier coordinator;
  tc.py has no transfer verb and the engine refused a lease re-issue to
  this seat (HOLD→RESUME recorded in the ledger 13:30–13:31 AEDT). The
  land proceeds under the owner's stamp; if the lease expires first, the
  reconciler hold is cleared by a plain resume.
