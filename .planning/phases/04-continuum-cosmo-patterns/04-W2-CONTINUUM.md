# 04-W2 — Graph Phase Continuum core + FSM kernel (record)

Wave 2 of the KanbanOS design-patterns programme (Plane KANBANOS-34).
Built on the W1 census: §3.1 named `packages/auth/src/state-machine.ts` the
pattern donor, and R5 placed W2 on new modules with no collision surface.

## Placement

New package **`packages/continuum`** (`@kanbanos/continuum`), mirroring
`packages/auth`'s shape exactly: `package.json` with `#continuum/*` imports,
`tsconfig.json`, `vitest.config.ts`, `src/` + `test/`, `src/CONTRACT.md`.
Zero runtime dependencies — no FSM library adopted (a library would be a
Decision; none was taken). The root `typecheck` script now includes
`pnpm --filter @kanbanos/continuum typecheck` alongside auth and
session-control, and `pnpm-lock.yaml` gained the package's importer entry.

## Public API

- `kernel.ts` — `defineMachine({ states, events, terminal?, transitions, enterActions?, exitActions? })`.
  A transition definition is data: `from`, `event`, a target (`to`, or
  `resolveTo` computed from the machine's carried data), an optional `guard`,
  an optional `updateData`, an optional `action` tag. `transition(snapshot, event, ctx)`
  is pure: it returns `{ from, event, to, actions, snapshot }` where `actions`
  is the ordered tag list (exit actions of the source, the transition action,
  entry actions of the target); the kernel returns tags, never executes them.
  Unlisted pairs throw `IllegalTransitionError`; a guard returning `false` or
  a reason string throws `GuardRefusedError`; a guard-thrown `ContinuumError`
  propagates. Invalid definitions (duplicate pair, transition out of a
  terminal state, target outside the state list, both/neither of
  `to`/`resolveTo`) throw at `defineMachine` time. A refused transition
  changes nothing.
- `continuum.ts` — `CONTINUUM_PHASES` (`proposed`, `active`, `gated`, `held`,
  `landed`), `CONTINUUM_EVENTS` (`ACTIVATE`, `GATE`, `LAND`, `HOLD`, `BLOCK`,
  `GATE_APPROVE`, `GATE_REJECT`, `RESUME`, `REPROPOSE`), `continuumMachine`
  (the transition set as data on the kernel), `describePhase`, and the
  `Continuum` record class: `addNode`, `recordArtefact`, `send`, `phaseOf`,
  `snapshotOf`, `hasNode`, `nodeIds`, `entries`, `resolvesEvidence`; plus the
  pure `replayContinuum(entries)` export.
- `errors.ts` — `ContinuumError` with codes `illegal_transition`,
  `guard_refused`, `evidence_required`, `evidence_unresolved`,
  `self_approval`, `unknown_node`, `duplicate_node`, `duplicate_artefact`,
  `invalid_definition`; `IllegalTransitionError` echoes state/event only when
  allow-listed, matching the auth donor.

## The law, as implemented

- Transition set ONLY: proposed-ACTIVATE→active; active-GATE→gated;
  active-LAND→landed; active-HOLD/BLOCK→held; gated-GATE_APPROVE→active;
  gated-GATE_REJECT→held; gated-HOLD/BLOCK→held; held-RESUME→the phase
  recorded as `heldFrom` at HOLD/BLOCK time (GATE_REJECT records
  `heldFrom: gated`); held-REPROPOSE→proposed. `landed` is terminal.
- LAND evidence rule: the `evidenceRef` must resolve in the continuum's own
  record for the same node — the id of an earlier entry (`entry-<seq>`) or an
  artefact id registered earlier via `recordArtefact`. Missing ref →
  `EvidenceRequiredError`; unresolvable ref (including a bare assertion
  string, or another node's entry) → `EvidenceUnresolvedError`.
- No self-approval: `GATE` records `gateRequester`; `GATE_APPROVE` /
  `GATE_REJECT` throw `SelfApprovalError` when the approver equals it. A
  HOLD/BLOCK from gated preserves the gate, so the rule still binds after a
  RESUME back to gated.
- Record: append-only; one entry per accepted transition plus creation and
  artefact entries (seq, id, kind, nodeId, from, event, to, actor, evidence
  ref where applicable, timestamp from the injected clock). Refusals append
  nothing. `replayContinuum` re-checks every entry against the same law
  (transitions, evidence, self-approval, recorded fields), so a record
  violating the law throws instead of reconstructing. It is not
  tamper-evidence for actor/timestamp on its own — actors are replay input
  and timestamps have no external anchor, so a legal re-attribution
  reconstructs; passing the producing `clock` to replay makes timestamps
  compare and throw on mismatch. (Review round 1 also added: artefact
  evidence must be registered by a different actor than the lander,
  artefact ids cannot collide with the `entry-<seq>` namespace, blank
  actor/node/artefact ids are refused, and `authenticateActor` lets callers
  verify/canonicalise actor labels — actor authentication itself remains
  the caller's layer.)

## Proofs

`pnpm --filter @kanbanos/continuum test` — 45 tests, all passing
(`test/kernel.test.ts` 15, `test/continuum.test.ts` 30; the executor's 28
plus the review fix loop's hardening tests, kept after verification — the
loop's commits repeatedly broke typecheck/format and the executor repaired
them; one loop round changed the evidence law itself (entry-level actor
separation, mandatory replay authenticator) and that round's semantic
changes were reverted to the PRD rule while its robustness fixes were kept;
see the programme folder's W2-RESULT for the full bot-commit disposition): the full 5×9
(phase, event) table (legal targets, and every illegal pair refused with
state and record unchanged); LAND without evidence / with an unresolvable
string / citing another node's entry refused, citing an own earlier entry or
a registered artefact accepted; self-approval refused for both gate events,
distinct approver accepted; HOLD from active and BLOCK from gated with
RESUME returning to the correct origin each time; GATE_REJECT → held →
RESUME → gated; REPROPOSE from held; landed terminal for all nine events;
record shape and injected-clock timestamps; replay reconstructs multi-node
state exactly and refuses tampered records; the handed-out record is a copy.

`pnpm --filter @kanbanos/continuum typecheck` — clean.

## For W3 / W4 (consumers)

- W4's machines (session lifecycle, provider login chain, bridge link,
  dispatch lifecycle) are expressed as `defineMachine` definitions; per
  census §3.1 the auth machine itself is NOT rewritten — the kernel
  generalises its shape.
- A machine whose target depends on carried data uses `resolveTo` +
  `updateData` (the continuum's RESUME is the worked example).
- Board columns (§3.7: backlog≈proposed, running≈active, blocked≈gated/held,
  done≈landed) can derive from `Continuum.phaseOf` / snapshots; nothing in
  this package imports UI, transport, or storage code.
