# v2 desktop E2E case catalog

WebdriverIO + Electron cases for the v2.0 Phase 8 scenario families. E2E is not part of PR CI; attach the run output as evidence. Paths are relative to `packages/desktop`.

| Case     | Scenario                                                                                | Spec                               | File                                                                 |
| -------- | --------------------------------------------------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------- |
| ONB01    | First boot shows the provider step; skip records `skipped`                              | `specs/provider-onboarding.md`     | `test/e2e/settings/providers/provider-onboarding-first-boot.test.ts` |
| ONB02    | No-result search; saving a local endpoint records `completed` and persists the provider | `specs/provider-onboarding.md`     | same                                                                 |
| BOOT01   | One built-in tool (Ultrathink) fails, the other four are ready, the window opens        | `specs/five-tools-boot-runtime.md` | `test/e2e/settings/general/toolkit-boot-degradation.test.ts`         |
| TOGGLE01 | Toolkit switch off survives a restart, then back on                                     | `specs/five-tools-boot-runtime.md` | `test/e2e/settings/general/toolkit-toggle-round-trip.test.ts`        |
| BOARD01  | Empty board                                                                             | `specs/agentic-kanban-board.md`    | `test/e2e/ui-shell/navigation/board-states.test.ts`                  |
| BOARD02  | Large board (300 cards), last card opens                                                | `specs/agentic-kanban-board.md`    | same                                                                 |
| BOARD03  | Stale overlay without a column change                                                   | `specs/agentic-kanban-board.md`    | same                                                                 |
| BOARD04  | Pending interaction goes to Blocked                                                     | `specs/agentic-kanban-board.md`    | same                                                                 |
| BOARD05  | Task with no issue links shows the empty Issues state                                   | `specs/agentic-kanban-board.md`    | same                                                                 |
| BOARD06  | Loading before the first sessions-index snapshot                                        | `specs/agentic-kanban-board.md`    | same                                                                 |

## Fixtures

- Connectors: `test/e2e/helpers/v2-connectors-fixture.ts` builds an offline connectors root from `connectors/connectors.lock.json`; submodules, Python and Bun are not needed. `TMPDIR` must be outside any git repository.
- Launch environment: `test/e2e/helpers/v2-app-env.ts` wraps the Electron binary for the next restart. POSIX only; BOOT01 and TOGGLE01 skip on Windows.
- BOARD06 pauses the app's own agent processes (`SIGSTOP`) and reloads the window; it skips on Windows.
- Board cards are injected into the renderer task tree through the E2E store bridge.

The desktop board always uses the Linear/Notion issue source, so the `nullTaskIssueSource` "not connected" text is not reachable from the UI. BOARD05 covers the reachable equivalent: a task with no linked issues.

## Running

From the repository root:

```bash
TMPDIR=$HOME/.t KANBANOS_E2E_SPEC=./test/e2e/ui-shell/navigation/board-states.test.ts xvfb-run -a pnpm test:e2e
```

Replace `KANBANOS_E2E_SPEC` with the file of the case to run. Add `KANBANOS_E2E_SKIP_BUILD=1` to reuse an existing E2E build.

## Not covered here

`packages/kanbanos-cua/test/phase8-scenarios.test.ts` is seam-level and runs only in the local `kanbanos-cua` Vitest project; it is not in `scripts/engineering-test-files.json` because the engineering project cannot resolve `@kanbanos/bootstrap/*`.
