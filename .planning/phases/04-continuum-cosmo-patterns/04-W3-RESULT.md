# W3 Result — Loops → continuums migration (KANBANOS-35)

Branch `feat/loops-to-continuums-w3` off `557b75d8` (W2 merge). Census basis:
04-CENSUS.md §2 (270 interval/rAF sites; REPLACE queue adjudicated at
`557b75d8` by the W3 seats — 91 queue rows re-verified in code).

## Converted (11 census items)

1. **Shared clock for 23 wall-clock tickers** (`packages/ui`): new
   `src/lib/shared-clock.ts` — one refcounted interval per cadence, immediate
   first reading `{nowMs, perfNowMs}` — and `src/hooks/useSharedNow.ts`
   (`useSharedNow(intervalMs, active)`, `useSharedPerfNow`). Converted:
   BotsDialog (250ms bind-code countdown), WorkspaceLastActivity,
   SidePaneTabOverview, WorkflowRunPhaseList, BoardMainView `useNowMs`,
   CodingPlanQuotaResetDialog, `use-now-ticker.ts` (reimplemented on the
   clock), useCodingPlanQuotaResetUi, RemoteConnectionProgressSection,
   RemoteConnectionConnectingStep, GlobalDatabaseStartupLoading,
   MemorySettingsViewer, SourceServerManagementPanel, ConversationStatusPanel,
   WorkflowNotificationHoleRow, WorkflowNotificationToolRow,
   V4ComposerToolbar HighspeedCountdown, ConversationTimeline,
   chat-loading (perf channel), reasoning, contextUsage countdown,
   useRunningBackgroundTaskElapsedClock (rewritten on `useSharedNow`).
   Tests: `packages/ui/test/shared-clock.test.ts` (5).
2. **task-output.ts** (`apps/kanbanos-cli` core): the 100ms `waitForTask`
   poll is replaced by `RuntimeTaskRegistry.waitForTerminal(taskId, {signal})`
   raced against the caller's deadline via a forwarding AbortController; on
   timeout the handler returns the current snapshot (the poll's final-read
   semantics). Poll constant and `delay()` removed.
3. **session-flow.ts** (`apps/kanbanos-cli` bootstrap): `waitForSessionIdle`
   is event-driven — an `isIdle()` predicate re-checked on every
   `runtime.subscribeEvents` event plus once after subscribing; the 5s
   deadline timer throws `V4SessionIdleTimeoutError`. The 25ms poll remains
   only as the fallback when `subscribeEvents` is absent (the
   workflow-driver-concurrency.ts pattern).
4. **Supervisor state-change notification** (`packages/kanbanos-server-cli`):
   `Supervisor.state` is now a private field behind accessors that notify
   `onStateChange` subscribers (19 assignment sites verified; no external
   reads existed). `waitForUpdateReady(readState, timeoutMs, onStateChange?)`
   and cli `waitForSupervisorReady` are event-waits with deadline timeouts;
   the 50ms poll remains only for doubles without the notification surface.
5. **Status-file waits → fs.watch**: new `runtime/dirWatch.ts`
   (`createDirectoryWake`). cli `waitForPersistedStatus` and
   `runtime/shutdownWait.ts` `waitForServerStopped` wake on run-directory
   changes and re-check; deadlines and error contracts unchanged; a timed
   safety re-check remains as the fallback if watching fails.
6. **personal-provider-config-repository.ts** (`packages/provider-node`):
   fs.watch on the config file's directory (atomic-rename writes) triggers
   the already revision-idempotent `#pollOnce`; events arriving mid-poll
   coalesce into one re-poll. The interval runs only when the watch cannot
   be installed or errors. `dispose()` closes the watcher.
7. **swarm-supervision.ts** (`packages/connectors`): fs.watch on the
   connectors root (lock-file directory) and the checkout directory
   (recursive) triggers `triggerReconcile()` with in-flight coalescing
   (`apply()` is state-idempotent). The 30s interval remains only as the
   watch-failure fallback and as the bridge until the watch installs.
8. **WebRemoteControl ×2** (`packages/ui`): `useWebRemoteControlStatus` drops
   its 1s interval whenever `platform.onWebRemoteControlStatusChanged`
   exists (interval kept as fallback for platforms without the event);
   `WebRemoteControlDialog` subscribes to the same event via an extracted
   `applyStatus`, poll only as fallback.
9. **useRemoteWorkspaceHistory.ts**: `waitForRemoteWorkspaceSessionReady`
   subscribes to `useRemoteWorkspaceSessionStore` and re-checks on every
   store change plus once after subscribing; the 3s deadline and its
   `remote-connection-timeout` error are unchanged. The 50ms poll is gone.
10. **code-viewer.tsx**: the focus-scroll retry is driven by
    MutationObservers on the viewer root and all shadow roots (the
    `observeRoot`/`walkShadowRoots` pattern already in the file),
    rAF-coalesced; `scrollToFocusedLine` reports success and the original
    45-attempt cap remains as the give-up bound.
11. **LexicalChatInput.tsx**: the 100ms bridge-attach retry interval is
    replaced by a MutationObserver on `document.body` (childList + subtree);
    it disconnects on attach and on cleanup.

## Reclassified — no change (evidence in code at `557b75d8`)

scheduler.ts:72 (await-paced Promise.race), subagentRuntimeConfig.ts:143
(re-awaits settle() promises), useWorkflowRunArtifactData.ts:132/:140
(cursor pagination drains), useBuiltinAgentCli.ts:296/:330 (progress
simulation, no external state), official-auth.ts:391 (stream-reader pump),
botsService.ts:3261 (typing-indicator keepalive), task-reveal.ts:80
(already observer-driven), markdown-table.tsx:784/:791 (observers present;
bounded documented 800ms rAF window), performanceTimelineCleanup.ts:13
(DEV-only housekeeping), dev-docs App.tsx:1142 (mock-replay generator).

## W4-bound — named as W4's first inputs (login-chain FSM)

oauth-interactive.ts:225, mcp.ts:216 (`waitForOAuthAuthorizationSnapshot`),
device.ts:157, provider-login-credential-entry.ts:174,
useRootOAuthEffects.ts:247. W4 starts from W3's merged HEAD; PRD evidence
semantics `d900e3809` bind W3/W4.

## Held — event source verified absent (recorded, not fabricated)

- BotsDialog :188/:227/:294/:456 + useBotGroupMemberNames:36 — IBotsService
  is request/response RPC only; missing a bots-service change feed (the
  Feishu poll is server-dictated device-flow).
- botsService privateRecoveryTimer :9983 — missing provider-runtime
  connection-state events.
- Substrate attach waits server.ts :400/:602/:630 + useSubstrateSession.ts:52
  — missing an attach-change subscription.
- McpSettingsSection:1014, ToolkitSettings:157, tui app-mcp-status:27,
  useSessionDebug:53, debug App.tsx:1060 — missing a status-change push on
  the snapshot RPC channel.
- background-tasks.ts:374 — missing a subscribe capability in the
  lifecycle-provider contract.
- Desktop scheduler index.ts:431 — missing a change feed on automation CRUD.
- autoArchiveScheduler.ts:101 — missing a nextArchiveCrossing repository query.
- provider-config-runtime.ts:121 — TTL/failure maintenance, no single event source.
- connectors-boot/index.ts:343 — the external-process health probe IS the
  detection mechanism.
- server-cli waitForControlReady:943 — missing a readiness event channel.
- avd.ts:139/:163 — missing an adb track-devices streaming client.
- webAuthService.ts:303 — remote protocol poll.
- cuaPermissionRestartVerify.ts:44 — query-only OS state.
- useOffPeakTaskNotifications:76, AutomationsSection:808,
  AutomationEditView:1403 — missing a host→UI task/run event feed.
- useBackgroundBashOutput:59 — missing per-work events on the session feed.
- NetworkSection:44 / ResourceManagerApp:89 — getSnapshot only; periodic
  sampling by nature.
- marketingTouchPoller:56 — remote pull-only HTTP.
- dev-docs App:1110 — pull-only dev tap-proxy.
- useDeveloperToolsVisibility:29 — no in-app writer/emitter for the keys.

## Proof

- New tests: `packages/ui/test/shared-clock.test.ts` (5/5),
  `packages/kanbanos-server-cli/test/supervisor-event-waits.test.ts` (5/5 —
  real Supervisor driven starting → ready by a fake Core over IPC;
  waitForUpdateReady resolves on notification with 3 state reads, proving no
  poll; waitForServerStopped resolves on the fs.watch wake),
  `packages/provider-node/test/personal-provider-config-repository-watch.test.ts`
  (1/1 — an external atomic-rename write surfaces via the watcher against a
  60s poll cadence), `packages/connectors/test/swarm-supervision-watch.test.ts`
  (1/1 — a checkout change triggers reconcile + drain in <1s instead of the
  30s interval).
- Existing suites: core `task-output-tool.test.ts` 40/40; connectors
  `swarm-supervision.test.ts` 3/3. (Connectors phoenix-supervisor /
  substrate-client process tests fail identically at baseline in this
  sandbox — verified by stash comparison; bootstrap package tests fail to
  load identically at baseline in this sandbox — same check. Both are
  environment failures, not regressions; CI is the adjudicator.)
- Typecheck: root chain for provider-node / kanbanos-server-cli / ui /
  connectors clean; `turbo run typecheck --cwd=apps/kanbanos-cli` 34/34.
- Lint: `pnpm run lint` 0 errors. Format: oxfmt clean on all changed files.
  Architecture tests: pass. Full engineering suite in this sandbox:
  185/199 files pass; the 11 failing files are desktop/web vite-config and
  toolchain tests failing on node-22 `.ts`-extension loading plus 30s
  timeouts under extreme host load — the one in-package case
  (server-cli packaging stageRelease) reproduces identically at baseline
  with all W3 changes stashed. CI is the adjudicator for those files.
