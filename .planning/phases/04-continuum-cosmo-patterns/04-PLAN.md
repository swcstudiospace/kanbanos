# Phase 04 Plan — KanbanOS Design Patterns: Graph Phase Continuum, FSMs, Cosmo Connector, UI Redesign

Programme: `kanbanos-continuum-cosmo-patterns-2026-12-30`, commissioned #gsd-poteto
2026-12-30 08:11 AEDT. Step 0: host-drive uplift stopped at a runtime flag on the
stage payload (flagged output discarded unread per the standing flag rule);
proceeding on the ORIGINAL prompt per the owner's 2026-12-30 06:38 ruling — see
UPLIFT-ATTEMPT-1.md in the programme folder. This plan is the coordinator's
decomposition of the prompt's substance, honestly labelled; it is NOT an uplift.

Tracking: Kanban parent goal_f05334f2fe00 (+ 7 wave children); Agent Tasks Space
task 164 (follow 000-000-148); Plane project KANBANOS (reused), parent
KANBANOS-32 + W1–W7 sub-issues. Gate law for this commission: questions take
defaults; Decisions via HITL cards; PRs skip Muse Code Actions, all-green
CI, no review score claimed.

Repo baseline at scaffold: kanbanos HEAD == origin/main == `8643a1a1a`
(PR #143 v2-closeout merge). Milestone v2.0 shipped 2026-12-29.

## Waves

- **W1 — Census & baseline (record-only).** Session Provider verification
  (owner's statement: it has been developed into this application — locate it,
  quote its contract, live vs partial); loop census (270 setInterval+rAF sites
  at baseline, each classified replace/event-driven/keep-transport/remove);
  implicit state-machine census; UI inventory (old patterns named for removal);
  Cosmo surface mapping (105-tool served roster → connector subset, following
  the existing connectors/ shape); dual-harness sequencing record. Lands as
  `04-CENSUS.md` via docs PR.
- **W2 — Graph Phase Continuum core + FSM kernel.** Five phases
  (proposed/active/gated/held/landed), the recorded transition set only, LAND
  evidence-gated, gates never self-approved, append-only transition record;
  typed FSM kernel underneath; no new runtime dependency by default.
- **W3 — Loops → continuums migration.** Census REPLACE rows converted in
  dependency order; replaced, not renamed; KEEP-TRANSPORT rows named with
  reasons.
- **W4 — FSM introduction.** Session lifecycle, provider login chain, bridge
  link, task/dispatch lifecycle as explicit FSMs on the W2 kernel.
- **W5 — Cosmo Connector.** connectors/cosmo shaped like core/realm/
  substrate/swarm/ultrathink; calls Cosmo's SERVED roster through the
  connector boundary; boot + Settings wiring; honest degraded state.
- **W6 — Complete UI redesign.** New design language wholesale; continuum
  phases first-class; old visual patterns removed (W1 checklist); a11y bar.
- **W7 — Integration, workflow proof & closeout.** End-to-end proofs against
  the running app; Session Provider regression; FLIP-PROOF package for
  production-only rows; write-backs; parent closes last.

## Sequencing against the dual-harness programme (Space 65, 4/7 ticked)

Dual-harness KanbanOS-side builds execute in Omp (W3 Realm plugin, W4 Core +
Ultrathink plugins, W5 Substrate + Swarm plugins, W6/W7 remainders). Collision
surfaces: `connectors/`, `packages/realm-client`, the bridge service/endpoint,
`packages/ui`. Rules for this programme: (1) no parallel edits to those
surfaces — each build lane checks live branches/PRs first and records what it
found; (2) W5's connectors/ work orders itself against dual-harness W4/W5
plugin landings as recorded in the W1 census; (3) W6 starts from a recorded
main baseline and rebases per PR; (4) bridge-link FSM work (W4) sequences
against the dual-harness bridge remainders per W1's ordering.

## Per-lane house rules

Fresh Realm PASS for the kanbanos workspace before coding (receipt in
~/workspace/programmes/sota-realm-bound/evidence/; never carried forward);
governor advisory acquire + log; Texas /data scratch clones, canonical
reconcile the same run (HEAD == origin/main, tree accounted); no hand-made
worktrees; workflow proof end-to-end — unit tests + green CI are the floor.

## Progress

- W1 Census & baseline — LANDED (PR #144, merge 9049f684). Record: 04-CENSUS.md.
- W2 Graph Phase Continuum core + FSM kernel — LANDED. New package
  packages/continuum (@kanbanos/continuum): typed FSM kernel + the continuum
  expressed on it, evidence-gated LAND, no self-approved gates, append-only
  record with replay. 28 unit tests green, typecheck clean. Record:
  04-W2-CONTINUUM.md.
- W3 Loops → continuums migration — LANDED (PR #146, merge dc992b025).
  Census REPLACE queue converted:
  shared clock for 23 UI tickers, task-output/session-idle event waits,
  Supervisor state-change notification + event readiness waits, fs.watch
  status/config/swarm waits, WebRemoteControl event subscriptions,
  zustand-subscribe session-ready wait, MutationObserver retries
  (code-viewer, LexicalChatInput). W4-bound login-chain waits and the
  held set (event source verified absent) recorded in 04-W3-RESULT.md.
- W4 FSM introduction — PR #148 OPEN (built and locally proven;
  merge blocked on the estate-wide GitHub runner provisioning failure;
  facts in 04-W4-FSM-INTRODUCTION.md and the programme W4 continuation
  result). Four machines
  on the W2 kernel in packages/continuum: login-chain (device polling,
  interactive follower, snapshot waiter and the UI polling projection
  wired onto it), session-lifecycle (v4 SessionPhase vocabulary),
  bridge-link (R3 second branch; kill switch as a guard) and
  dispatch-lifecycle (Session Provider vocabulary + the continuum
  alignment map as data). Continuum 80/80 tests, auth 143/143,
  architecture:check 0 violations.
