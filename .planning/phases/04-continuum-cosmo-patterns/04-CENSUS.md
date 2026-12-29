# 04-CENSUS — KanbanOS Design Patterns, Wave 1: Census & Baseline

Programme: `kanbanos-continuum-cosmo-patterns-2026-12-30` · Wave 1 (record-only) ·
Plane KANBANOS-33 · Parent KANBANOS-32.

**Measured at:** repo `swcstudiospace/kanbanos`, HEAD == origin/main ==
`8643a1a1a12d2daa2c34c4c4ab45b8679b14deb2` (PR #143 v2-closeout merge),
re-verified in the canonical checkout and in the executing scratch clone at
census time (2026-12-30 ~08:20 AEDT). Every count below was measured in-repo
at this head; nothing is inherited from the scaffold estimates. Realm
pre-flight for the workspace passed fresh for this lane (receipt
`kanbanos-binding-receipt-2026-12-30-w1-census.json`, probe-attributed
`muse-ssh` attach + tool-call evidence).

**Method in one paragraph.** Source scope for code censuses:
`packages/*/src`, `apps/*/src`, and the shipped CLI workspace
`apps/kanbanos-cli/packages/*/src` (labelled `cli:` below), excluding
`dist/`, `node_modules/`, and test files/directories. Detectors were run
mechanically, then every non-KEEP verdict below was hand-judged against the
site's code and enclosing symbol; KEEP verdicts carry a reason code (§2.5).
Detector notes and exclusions are in the Appendix.

---

## 1. Session Provider — verification of the owner's statement

**Owner's statement:** the Session Provider has been developed into this
application. **Verdict: PARTIAL — true of the architecture, with one precise
gap.** The provider adapter is LIVE and conformance-proven on the Muse side;
the bridge connection surface is LIVE in KanbanOS main; the endpoint the
bridge dials is LIVE; but a registered in-app plugin consuming the provider
from inside KanbanOS's connector framework is ABSENT at this head — that is
dual-harness W7 remainder work, still riding the Omp-side builds.

### 1.1 The provider adapter (Muse side) — LIVE

- Source of truth: `~/workspace/session-provider/` — implementation
  `src/muse_session_provider/` (`provider.py`, `server.py`, `flow.py`,
  `ledger.py`, `store.py`, `hitl.py`, `receipts.py`, `seat_contract.py`,
  `events.py`, `health.py`, `auth.py`, `config.py`, `runtime.py`,
  `xml_hooks.py`); contracts in `contracts/` (`provider-manifest.json`,
  `CONFORMANCE.md`, `SEAT-CONTRACT.md`); deployed form:
  `~/workspace/harness/kanbanos-bridge/` (`bridge.py`), unit
  `harness-kanbanos-bridge.service` — **active/running at census time**
  (ActiveEnterTimestamp 2026-12-29T20:56:11Z).
- Descriptor served live at census time: `tools/host.py provider` →
  HTTP 200, `{provider_id: "muse-session-provider", kind: "session",
async: true, semantics: "store-and-forward", contract_version: "1.0.0"}`.
- **The contract** (`contracts/provider-manifest.json`, id
  `muse-session-provider`, v1.0.0): exactly one invocable tool,
  `session.dispatch` (pinned; capabilities mode `discovered`, on drift
  `refuse-and-rediscover`, TTL 900 s); async jobs with
  `report-stage-state` timeout semantics; receipts required on every call
  with fields `correlation_id, caller, plugin_id, tool, outcome,
duration_ms, error_code, detail`; emits `health.changed`,
  `invocation.receipt`, `job.stage`; identity is the **bridge-token
  principal** (token-derived server-side, never caller-supplied);
  degraded modes declared (either data plane unreachable → DEGRADED,
  durable writes fail closed).
- **Blocked surfaces** (manifest, refuse-and-report):
  `session.dispatch.sync` (a live synchronous app-pool endpoint cannot
  exist) and `session.dispatch.wonder.unreasoned` (Wonder is
  escalation-only; an unreasoned wonder dispatch is a `GATE_REFUSAL`).
- **Single-writer enforcement** (adapter gates, CONFORMANCE C-08): kill
  switch (dispatch + claim), in-flight bound 3, hourly bound 10,
  wonder-without-reason refusal, **first-claim-wins**, claimant-only event
  posting — all refused _before_ any session work, all receipted
  `GATE_REFUSAL`.
- **Conformance** vs the dual-harness `CONTRACT.md` §13 checklist
  (C-01..C-16), run 2026-12-21, recorded in `contracts/CONFORMANCE.md`:
  PASS — C-01, C-06 (vacuous), C-08, C-10, C-11, C-12, C-15, C-16;
  PASS in adapted form — C-13; ADAPTED (host-side half owed) — C-02, C-03,
  C-14; NOT-APPLICABLE by design — C-04, C-05, C-07, C-09.
- **End-to-end proof from the KanbanOS side** (dual-harness §8, closed
  2026-12-22): KanbanOS-invoked dispatch round trip — invoke →
  invoke.result → event stream → terminal `job.stage` COMPLETED
  (dispatch `dsp-599c03bbf5a3`, Databend-verified). The §8 forced-drop and
  kill-switch drills remain open as separate coordinated steps.

### 1.2 The KanbanOS-side consumer in this repo — PARTIAL

LIVE in main (phase 03, PR #64, merged 2026-12-20):

- Shared protocol: `packages/shared/src/kanbanos-protocol/muse-bridge.ts`
  — wire methods `museBridge/status | connect | verify | disconnect`;
  status shape `KanbanOSMuseBridgeStatus {connected, endpoint?,
verifiedAt?}` (strict, no token field); failure reasons
  `token_rejected, unreachable, timeout, not_configured, not_connected,
invalid_endpoint, unexpected_response`. Spec: `specs/muse-bridge.md`.
- CLI port: `apps/kanbanos-cli/packages/bootstrap/src/muse-bridge-port.ts`
  — `createMuseBridgePort(...)`; active verification only (an endpoint
  must accept the token before anything is saved); credential keys
  `muse-bridge:token`, `muse-bridge:endpoint`, `muse-bridge:verified_at`
  in the shared KanbanOS credential store; endpoint validation (https/wss
  for non-loopback, no userinfo); on connect it invokes the provider login
  chain's materializer for `muse` templates (`materializeLoginProvider`,
  `apps/kanbanos-cli/packages/bootstrap/src/provider-login-port.ts`) —
  absence of a template is not an error.
- UI: `packages/ui/src/settings/MuseAiBridgeSection.tsx`, mounted in
  Settings → Muse AI bridge and in the first-boot
  `ProviderOnboardingForm`; desktop Tailscale probe in
  `packages/desktop/src/main/tailscaleStatus.ts` (target peer `muse`).

LIVE as the endpoint (in the pinned substrate submodule):

- EmbedStandby listener, `connectors/substrate/infra/vps/embed-standby/standby.py`
  (submodule `connectors/substrate` pinned at
  `62fe0c7f0d4f2c9afdaeda603480ce1ecf49abf9` in
  `connectors/connectors.lock.json`): Option A gate — bare WebSocket
  upgrade on `/bridge/v1`, token validated in the first frame
  (`link.hello`, constant-time, whitespace-stripped), bad hello → close
  1008 generic; `BRIDGE_KILL_SWITCH=1` refuses all hellos; loopback-only
  `POST /bridge/dispatch` injector (id-correlated `link.dispatch.result`
  replies, 503/504 semantics). Deployed on the VPS dev endpoint and the
  Mac prod endpoint per `specs/muse-bridge.md`; link UP first recorded
  2026-12-21T02:59:03Z and §8-proven 2026-12-22.

ABSENT in this repo at this head:

- **No registered in-app plugin/connector for the session provider.**
  Grep at `8643a1a` finds zero references to `muse-session-provider` or
  `session.dispatch` in `packages/`, `apps/`, `connectors/`, `specs/`.
  `packages/connectors`' `ConnectorRegistry` knows exactly the five
  submodule connectors (core, swarm, substrate, ultrathink, realm — §5).
  The dual-harness W7 KanbanOS-side remainder — the session-provider
  plugin inside KanbanOS, the CoWork acceptance scenario, the two-face
  divergence drill — has not landed; per the dual-harness state file it
  rides the Omp builds (W3 brief authored, build in Omp; W4/W5 pending).
  This programme's W5 does **not** duplicate it: W5 is the Cosmo
  connector (§5); the session-provider plugin stays dual-harness W7's.

Also in-repo, and not to be confused with the Session Provider:

- `packages/provider` — the model-provider registry/config layer
  (`registry.ts`, `registry-service.ts`, `resolver.ts`,
  `account-provider-*`, config schemas). It manages _model_ providers.
- `packages/session-control` — KanbanOS's own session-control contract
  (`@kanbanos/session-control`, `src/CONTRACT.md`): factories returning
  CLI 8 / App 13 methods, all `(trustedContext, input)`, wait feeds with
  same-epoch strictly-increasing revisions. This is the in-app session
  layer the W4 session FSM builds on (§3.2); it is not the Session
  Provider.

**Live observation at census time** (recorded, not a blocker): the bridge
log shows a repeating `link: unparseable stream message … left unacked
for redelivery` cycle (deliveries 1–5) on the JetStream link consumer at
2026-12-30 08:15–08:16 AEDT — a poison-message redelivery pattern on the
link plane. The service and the `/provider` descriptor are unaffected.
Noted for W7 / bridge follow-up.

---

## 2. Loop census

Constructs counted: `setInterval`, `setTimeout` (all sites; chains —
self-rescheduling callbacks — flagged), `requestAnimationFrame`,
polling/retry `while` loops, and `for (;;)` loops. Ordinary iteration
(398 `while` sites over collections/inputs with no delay, deadline, or
retry semantics) was excluded by the rule in the Appendix; every retained
site is classified below as **REPLACE-WITH-CONTINUUM** (state advancement
by polling that belongs to a lifecycle — W3 converts),
**EVENT-DRIVEN** (polls a condition whose owner emits, or should emit, an
event), **KEEP-TRANSPORT** (transport/engine mechanics, named reason), or
**REMOVE**. W3 re-verifies each REPLACE/EVENT site's event source before
converting it; a classification here is a census verdict, not a proof the
event source exists today.

### 2.1 Counts (measured, this census)

| Construct             |   Sites | REPLACE-WITH-CONTINUUM | EVENT-DRIVEN | KEEP-TRANSPORT | REMOVE |
| --------------------- | ------: | ---------------------: | -----------: | -------------: | -----: |
| setInterval           |      95 |                     11 |           37 |             47 |      0 |
| setTimeout            |     579 |                      5 |            8 |            566 |      0 |
| requestAnimationFrame |     118 |                      0 |            6 |            112 |      0 |
| while-loop            |      84 |                      4 |           15 |             64 |      1 |
| for-loop              |      61 |                      2 |            3 |             56 |      0 |
| **Total**             | **937** |                 **22** |       **69** |        **845** |  **1** |

By scope: packages 728, cli-workspace 204, apps 5.

`setInterval` + `requestAnimationFrame` = 213 sites in this scope — the scaffold baseline of 270 (unstated scope) is superseded by this measured count.

### 2.2 REPLACE-WITH-CONTINUUM — the W3 work queue (22 sites)

| Site                                                                                                  | Construct   | Enclosing symbol                    | Reason                                                                                                                               |
| ----------------------------------------------------------------------------------------------------- | ----------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/kanbanos-cli/packages/adapters/src/mcp/oauth-interactive.ts:225`                                | while-loop  | `followAuthorization`               | followAuthorization deadline poll — OAuth/login chain wait (W4 FSM target)                                                           |
| `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol-v4/commands/handlers/session-flow.ts:414` | setTimeout  | `while`                             | IDLE_POLL loop waits for session idle inside a while — the session-control wait feed is the event source for exactly this            |
| `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol/mcp.ts:216`                               | while-loop  | `waitForOAuthAuthorizationSnapshot` | waitForOAuthAuthorizationSnapshot deadline poll — login chain wait (W4 FSM target)                                                   |
| `apps/kanbanos-cli/packages/core/src/tool/executor/background-tasks.ts:374`                           | setInterval | `if`                                | background-task timer — task lifecycle supervision belongs to the continuum/session feed                                             |
| `apps/kanbanos-cli/packages/core/src/tool/handlers/task-output.ts:271`                                | while-loop  | `waitForTask`                       | waitForTask deadline poll over task state — task lifecycle; the session-control wait feed is the event source                        |
| `apps/kanbanos-cli/packages/core/src/workflow/scheduler.ts:72`                                        | while-loop  | `while`                             | workflow scheduler main loop — workflow run state advancement; W3/W4 continuum target                                                |
| `packages/auth/src/oauth/device.ts:157`                                                               | for-loop    | `for`                               | device-code flow polling loop — provider login chain (W4 FSM target)                                                                 |
| `packages/auth/src/provider-login-credential-entry.ts:174`                                            | for-loop    | `for`                               | credential-entry retry loop in the provider login chain (W4 FSM target)                                                              |
| `packages/connectors/src/swarm-supervision.ts:160`                                                    | setInterval | `if`                                | periodic recheck of swarm supervision state — supervision state belongs to the continuum record, not a timer recheck                 |
| `packages/desktop/src/scheduler/index.ts:431`                                                         | setInterval | `if`                                | scheduler poll tick: polls for due scheduled work — state advancement by polling; W3 converts the scheduler to continuum transitions |
| `packages/services/src/bots/botsService.ts:9983`                                                      | setInterval | `if`                                | privateRecoveryTimer — bot service recovery cycle over connection state                                                              |
| `packages/services/src/project/autoArchiveScheduler.ts:101`                                           | setInterval | `start`                             | periodic scan for archivable projects — lifecycle scan over project state                                                            |
| `packages/ui/src/BotsDialog.tsx:188`                                                                  | setInterval | `pollBindResult`                    | pollBindResult — polls bot bind operation state (operation lifecycle)                                                                |
| `packages/ui/src/BotsDialog.tsx:227`                                                                  | setTimeout  | `pollStatus`                        | pollStatus self-rescheduling poll (2 s) over bot status — operation lifecycle state                                                  |
| `packages/ui/src/BotsDialog.tsx:294`                                                                  | setInterval | `pollActivationState`               | pollActivationState — polls bot activation state (operation lifecycle)                                                               |
| `packages/ui/src/BotsDialog.tsx:456`                                                                  | setInterval | `—`                                 | pollRegistration interval — polls bot registration state (operation lifecycle)                                                       |
| `packages/ui/src/hooks/useOffPeakTaskNotifications.ts:76`                                             | setInterval | `tick`                              | ticks to poll off-peak task state — task lifecycle state                                                                             |
| `packages/ui/src/hooks/useSubstrateSession.ts:52`                                                     | setTimeout  | `if`                                | poll() chain over substrate session state — session state belongs to the session event feed / continuum                              |
| `packages/ui/src/lib/codingPlanQuotaResetCoordinator.ts:221`                                          | setInterval | `if`                                | status poll coordinator for quota-reset state — provider/account state polling                                                       |
| `packages/ui/src/root/useRootOAuthEffects.ts:247`                                                     | setInterval | `if`                                | OAuth completion poll inside the provider login chain — W4 login-chain FSM owns this wait                                            |
| `packages/ui/src/settings/McpSettingsSection.tsx:1014`                                                | setTimeout  | `scheduleNextRefresh`               | scheduleNextRefresh poll while MCP servers start — server lifecycle state                                                            |
| `packages/ui/src/settings/ToolkitSettings.tsx:157`                                                    | setTimeout  | `ToolkitSettings`                   | STARTING_POLL_MS poll over toolkit startup state — connector/toolkit lifecycle state                                                 |

### 2.3 EVENT-DRIVEN — the W3 work queue (69 sites)

| Site                                                                                        | Construct             | Enclosing symbol               | Reason                                                                                                                                |
| ------------------------------------------------------------------------------------------- | --------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/dev-docs/src/App.tsx:1110`                                                            | setInterval           | `if`                           | periodic refresh of external/service state — the owning service's events replace the interval (W3 verifies the event source per site) |
| `apps/dev-docs/src/App.tsx:1142`                                                            | setInterval           | `if`                           | periodic refresh of external/service state — the owning service's events replace the interval (W3 verifies the event source per site) |
| `apps/kanbanos-cli/packages/adapters/src/mcp/official-auth.ts:391`                          | while-loop            | `while`                        | deadline poll (await+delay until a condition/deadline) — the condition's owner emits an event (W3 verifies per site)                  |
| `apps/kanbanos-cli/packages/android-emulator-plugin/src/providers/avd.ts:139`               | while-loop            | `waitForStartedDevice`         | deadline poll (await+delay until a condition/deadline) — the condition's owner emits an event (W3 verifies per site)                  |
| `apps/kanbanos-cli/packages/android-emulator-plugin/src/providers/avd.ts:163`               | while-loop            | `waitForReadyTarget`           | deadline poll (await+delay until a condition/deadline) — the condition's owner emits an event (W3 verifies per site)                  |
| `apps/kanbanos-cli/packages/bootstrap/src/connectors-boot/index.ts:343`                     | setTimeout            | `scheduleNextRefresh`          | scheduleNextRefresh chain over connector boot rounds — a probe round completes as an event                                            |
| `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol/server.ts:400`                  | while-loop            | `isTrustedNow`                 | polls substrate attachStatus until trusted — attach state is emitted by the substrate client                                          |
| `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol/server.ts:602`                  | while-loop            | `reloadBounded`                | waits out substrate reverify-in-flight by polling — reverify completion is an event                                                   |
| `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol/server.ts:630`                  | while-loop            | `if`                           | waits out substrate reverify-in-flight by polling — reverify completion is an event                                                   |
| `apps/kanbanos-cli/packages/debug/src/App.tsx:1060`                                         | setTimeout            | `scheduleRefresh`              | scheduleRefresh poll in the debug surface — state refresh on events                                                                   |
| `apps/kanbanos-cli/packages/tui/src/app-mcp-status.ts:27`                                   | setTimeout            | `scheduleRefresh`              | scheduleRefresh poll over MCP status — status changes are events                                                                      |
| `packages/desktop/src/renderer/src/performanceTimelineCleanup.ts:13`                        | setInterval           | `if`                           | periodic refresh of external/service state — the owning service's events replace the interval (W3 verifies the event source per site) |
| `packages/kanbanos-server-cli/src/cli.ts:866`                                               | while-loop            | `facts`                        | deadline poll (await+delay until a condition/deadline) — the condition's owner emits an event (W3 verifies per site)                  |
| `packages/kanbanos-server-cli/src/cli.ts:943`                                               | while-loop            | `waitForControlReady`          | deadline poll (await+delay until a condition/deadline) — the condition's owner emits an event (W3 verifies per site)                  |
| `packages/kanbanos-server-cli/src/cli.ts:960`                                               | while-loop            | `waitForSupervisorReady`       | deadline poll (await+delay until a condition/deadline) — the condition's owner emits an event (W3 verifies per site)                  |
| `packages/kanbanos-server-cli/src/runtime/shutdownWait.ts:36`                               | while-loop            | `waitForServerStopped`         | deadline poll (await+delay until a condition/deadline) — the condition's owner emits an event (W3 verifies per site)                  |
| `packages/kanbanos-server-cli/src/runtime/updateReadiness.ts:14`                            | while-loop            | `waitForUpdateReady`           | deadline poll (await+delay until a condition/deadline) — the condition's owner emits an event (W3 verifies per site)                  |
| `packages/provider-node/src/personal-provider-config-repository.ts:192`                     | setTimeout            | `write`                        | #pollingTimer polls the personal provider config file — filesystem watch is the event source                                          |
| `packages/provider-node/src/provider-config-runtime.ts:121`                                 | setInterval           | `—`                            | polls provider config for changes — filesystem watch is the event source                                                              |
| `packages/services/src/bots/botsService.ts:3261`                                            | setInterval           | `if`                           | periodic refresh of external/service state — the owning service's events replace the interval (W3 verifies the event source per site) |
| `packages/services/src/subagents/subagentRuntimeConfig.ts:143`                              | while-loop            | `completed`                    | do-while spin until no config scope is busy — scope-idle is an event                                                                  |
| `packages/ui/src/BotsDialog.tsx:160`                                                        | setInterval           | `—`                            | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/LexicalChatInput.tsx:1320`                                                 | setInterval           | `if`                           | retry loop waiting for the editor bridge to attach — attach is an event, not a 100 ms poll                                            |
| `packages/ui/src/WorkspaceHeaderSections/WorkspaceLastActivity.tsx:11`                      | setInterval           | `WorkspaceLastActivity`        | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/app-shell/SidePaneTabOverview.tsx:130`                                     | setInterval           | `if`                           | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/app-shell/WorkflowRunPhaseList.tsx:186`                                    | setInterval           | `—`                            | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/board/BoardMainView.tsx:41`                                                | setInterval           | `useNowMs`                     | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/browser-use/useBrowserScreenshotSurfaceReady.ts:149`                       | requestAnimationFrame | `run`                          | frame-retry until the screenshot surface is ready — readiness is an event                                                             |
| `packages/ui/src/chat-input-toolbar/contextUsage.tsx:416`                                   | setInterval           | `expired`                      | periodic refresh of external/service state — the owning service's events replace the interval (W3 verifies the event source per site) |
| `packages/ui/src/components/ai-elements/chat-loading.tsx:200`                               | setInterval           | `tick`                         | periodic refresh of external/service state — the owning service's events replace the interval (W3 verifies the event source per site) |
| `packages/ui/src/components/ai-elements/markdown-table.tsx:784`                             | requestAnimationFrame | `if`                           | per-frame rect-watch poll — ResizeObserver is the event source                                                                        |
| `packages/ui/src/components/ai-elements/markdown-table.tsx:791`                             | requestAnimationFrame | `if`                           | per-frame rect-watch poll — ResizeObserver is the event source                                                                        |
| `packages/ui/src/components/ai-elements/reasoning.tsx:140`                                  | setInterval           | `updateDuration`               | periodic refresh of external/service state — the owning service's events replace the interval (W3 verifies the event source per site) |
| `packages/ui/src/components/coding-plan-quota-reset/CodingPlanQuotaResetDialog.tsx:165`     | setInterval           | `if`                           | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/components/coding-plan-quota-reset/CodingPlanQuotaResetOpportunity.tsx:51` | setInterval           | `if`                           | periodic refresh of external/service state — the owning service's events replace the interval (W3 verifies the event source per site) |
| `packages/ui/src/components/marketing-touch/marketingTouchPoller.ts:56`                     | setTimeout            | `if`                           | self-rescheduling refresh poll — marketing-touch state arrives as service events                                                      |
| `packages/ui/src/components/ui/code-viewer.tsx:769`                                         | requestAnimationFrame | `if`                           | frame-retry until the focused line can scroll — layout event replaces the retry                                                       |
| `packages/ui/src/components/ui/code-viewer.tsx:775`                                         | requestAnimationFrame | `if`                           | frame-retry until the focused line can scroll — layout event replaces the retry                                                       |
| `packages/ui/src/components/workflow-graph/use-now-ticker.ts:19`                            | setInterval           | `useNowTicker`                 | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/hooks/useBackgroundBashOutput.ts:59`                                       | setTimeout            | `request`                      | poll() while a background bash run is 'running' — run output/completion is a stream event                                             |
| `packages/ui/src/hooks/useBotGroupMemberNames.ts:36`                                        | setInterval           | `refresh`                      | 60 s refresh of bot group membership — membership changes are service events                                                          |
| `packages/ui/src/hooks/useBuiltinAgentCli.ts:296`                                           | while-loop            | `while`                        | waits on built-in agent CLI install state — install completion is an event                                                            |
| `packages/ui/src/hooks/useBuiltinAgentCli.ts:330`                                           | while-loop            | `while`                        | progress<100 poll over CLI download/install progress — progress is emitted by the installer                                           |
| `packages/ui/src/hooks/useCodingPlanQuotaResetUi.ts:711`                                    | setInterval           | `if`                           | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/hooks/useDeveloperToolsVisibility.ts:29`                                   | setInterval           | `handleStorage`                | periodic refresh of external/service state — the owning service's events replace the interval (W3 verifies the event source per site) |
| `packages/ui/src/hooks/useRunningBackgroundTaskElapsedClock.ts:13`                          | setInterval           | `if`                           | periodic refresh of external/service state — the owning service's events replace the interval (W3 verifies the event source per site) |
| `packages/ui/src/hooks/useSessionDebug.ts:53`                                               | setTimeout            | `refresh`                      | self-rescheduling debug refresh — debug state can refresh on session events                                                           |
| `packages/ui/src/hooks/useWebRemoteControlStatus.ts:83`                                     | setInterval           | `syncStatus`                   | polls web-remote-control status — connection state has an event source in the transport                                               |
| `packages/ui/src/hooks/useWorkflowRunArtifactData.ts:132`                                   | for-loop              | `if`                           | retry loop fetching workflow-run artefact data — fetch completion/retry belongs to the query layer's event model                      |
| `packages/ui/src/hooks/useWorkflowRunArtifactData.ts:140`                                   | for-loop              | `if`                           | retry loop fetching workflow-run artefact data — fetch completion/retry belongs to the query layer's event model                      |
| `packages/ui/src/project-sidebar/RemoteConnectionProgressSection.tsx:30`                    | setInterval           | `useNow`                       | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/project-sidebar/task-reveal.ts:80`                                         | requestAnimationFrame | `schedule`                     | frame-retry until the task row exists — render/mutation event replaces the retry                                                      |
| `packages/ui/src/remote-connection/RemoteConnectionConnectingStep.tsx:342`                  | setInterval           | `—`                            | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/resource-manager/NetworkSection.tsx:44`                                    | setTimeout            | `refresh`                      | self-rescheduling refresh (500 ms) over network state — service events are the source                                                 |
| `packages/ui/src/resource-manager/ResourceManagerApp.tsx:89`                                | setInterval           | `refresh`                      | periodic refresh of resource state — resource manager has service events                                                              |
| `packages/ui/src/root/GlobalDatabaseStartupLoading.tsx:33`                                  | setInterval           | `GlobalDatabaseStartupLoading` | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/root/useRemoteWorkspaceHistory.ts:1267`                                    | setInterval           | `for`                          | polls remote workspace history — remote session events are the source                                                                 |
| `packages/ui/src/settings/AutomationEditView.tsx:1403`                                      | setInterval           | `if`                           | periodic refresh of external/service state — the owning service's events replace the interval (W3 verifies the event source per site) |
| `packages/ui/src/settings/AutomationsSection.tsx:808`                                       | setInterval           | `delay`                        | periodic refresh of external/service state — the owning service's events replace the interval (W3 verifies the event source per site) |
| `packages/ui/src/settings/MemorySettingsViewer.tsx:49`                                      | setInterval           | `MemorySettingsViewer`         | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/settings/SourceServerManagementPanel.tsx:332`                              | setInterval           | `—`                            | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/settings/cuaPermissionRestartVerify.ts:44`                                 | for-loop              | `for`                          | verify-by-retry loop after CUA permission restart — permission state change is an OS event                                            |
| `packages/ui/src/v4/ConversationStatusPanel.tsx:835`                                        | setInterval           | `SubagentStatusSection`        | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/v4/ConversationTimeline.tsx:709`                                           | setInterval           | `if`                           | periodic refresh of external/service state — the owning service's events replace the interval (W3 verifies the event source per site) |
| `packages/ui/src/v4/WorkflowNotificationHoleRow.tsx:71`                                     | setInterval           | `WorkflowNotificationHoleRow`  | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/v4/WorkflowNotificationToolRow.tsx:178`                                    | setInterval           | `WorkflowNotificationBaseRow`  | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/v4/composer/V4ComposerToolbar.tsx:140`                                     | setInterval           | `HighspeedCountdown`           | wall-clock display ticker (setNow(Date.now())) — one shared clock/event source replaces per-component tickers                         |
| `packages/ui/src/web-remote-control/WebRemoteControlDialog.tsx:248`                         | setInterval           | `pollWebRemoteControlStatus`   | pollWebRemoteControlStatus — connection status poll; transport emits state changes                                                    |
| `packages/web/src/auth/webAuthService.ts:303`                                               | while-loop            | `while`                        | deadline poll (await+delay until a condition/deadline) — the condition's owner emits an event (W3 verifies per site)                  |

### 2.4 REMOVE (1 site)

- `apps/kanbanos-cli/packages/core/src/repl/executors.ts:55` (while-loop) — comment text describing a while(true) hazard — not a construct; detector false positive, no code to migrate

No other site met the REMOVE bar at census time: removal requires proof of deadness (a dead-code pass is W3's job). Named REMOVE _candidates_ for W3 adjudication keep their §2.2–§2.3 census classification meanwhile (REMOVE candidacy does not reclassify them KEEP): `packages/desktop/src/renderer/src/performanceTimelineCleanup.ts:13` is EVENT-DRIVEN (browser buffer housekeeping); in `packages/ui/src/BotsDialog.tsx`, `:160` is EVENT-DRIVEN (the wall-clock display ticker) and `:188`, `:227`, `:294`, and `:456` are REPLACE-WITH-CONTINUUM (the `pollBindResult`, `pollStatus`, `pollActivationState`, and `pollRegistration` state polls) — all five are W3 work-queue sites in §2.2–§2.3; only `packages/desktop/src/main/armsBrowserPerfLoadNudge.ts:22,53` (self-rescheduling telemetry nudge) are classified KEEP-TRANSPORT.

### 2.5 KEEP-TRANSPORT — full site listing by surface (845 sites)

Reason codes: **K1** one-shot `setTimeout` (timeout guard / debounce / deferred work / single backoff step — not a repeat loop) · **K2** frame scheduling or render loop (`requestAnimationFrame`) · **K3** transport heartbeat / keepalive / ack-window timer · **K4** telemetry sampling / flush / diagnostics timer · **K5** stream/message pump or async work loop (iteration is the transport) · **K6** synchronous scan/parse/walk loop (terminates on input; not time-based) · **K7** periodic mechanics (supervision / process / transport upkeep; no app-state lifecycle polled) · **K8** deadline guard / sleep helper / bounded retry-backoff timer (chain-flagged by the detector, one-shot semantics).

#### Surface: `auth`

- `packages/auth/src/lock.ts` — L288 for-loop·K7
- `packages/auth/src/oauth/http.ts` — L49 for-loop·K5, L91 setTimeout·K1
- `packages/auth/src/oauth/loopback.ts` — L93 setTimeout·K1, L209 setTimeout·K1
- `packages/auth/src/util.ts` — L28 setTimeout·K1

#### Surface: `cli:adapters`

- `apps/kanbanos-cli/packages/adapters/src/auth/browser.ts` — L75 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/browser/index.ts` — L460 setTimeout·K8
- `apps/kanbanos-cli/packages/adapters/src/browser/page-command.ts` — L290 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/commands/roots.ts` — L80 while-loop·K5, L90 while-loop·K5
- `apps/kanbanos-cli/packages/adapters/src/context/index.ts` — L245 while-loop·K5
- `apps/kanbanos-cli/packages/adapters/src/device/cli-device-mid.ts` — L223 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/device/process-probe.ts` — L158 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/exec/bash-file-output.ts` — L68 setInterval·K3, L107 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/exec/bash-progress-poller.ts` — L20 setInterval·K3
- `apps/kanbanos-cli/packages/adapters/src/exec/execution-utils.ts` — L51 setTimeout·K8
- `apps/kanbanos-cli/packages/adapters/src/exec/node-execution-adapter-lifecycle.ts` — L240 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/exec/node-execution-adapter-process.ts` — L212 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/exec/node-execution-adapter-run.ts` — L264 setTimeout·K1, L404 setTimeout·K1, L409 setInterval·K3
- `apps/kanbanos-cli/packages/adapters/src/exec/process-tree.ts` — L22 setTimeout·K1, L69 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/fs/index.ts` — L1096 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/http/index.ts` — L80 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/http/response-body.ts` — L48 while-loop·K5
- `apps/kanbanos-cli/packages/adapters/src/logging/retention.ts` — L111 setTimeout·K8
- `apps/kanbanos-cli/packages/adapters/src/mcp/index.ts` — L3036 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/mcp/oauth-interactive.ts` — L487 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/mcp/pool.ts` — L122 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/mcp/process-tree.ts` — L70 setTimeout·K1, L238 while-loop·K5
- `apps/kanbanos-cli/packages/adapters/src/mcp/resource-telemetry.ts` — L16 setInterval·K3, L52 setInterval·K3, L145 setInterval·K3
- `apps/kanbanos-cli/packages/adapters/src/mcp/timeout.ts` — L95 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/memory-diagnostics/index.ts` — L126 setInterval·K3
- `apps/kanbanos-cli/packages/adapters/src/model/anthropic-stream-compat.ts` — L285 for-loop·K6
- `apps/kanbanos-cli/packages/adapters/src/model/bedrock-converse-fetch.ts` — L729 for-loop·K5, L851 for-loop·K5, L1011 for-loop·K5
- `apps/kanbanos-cli/packages/adapters/src/model/model-execution.ts` — L1261 for-loop·K5, L1882 for-loop·K5, L2444 setTimeout·K1, L2597 for-loop·K5, L2740 for-loop·K5
- `apps/kanbanos-cli/packages/adapters/src/model/runner-debug.ts` — L450 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/model/runner-retry.ts` — L127 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/model/runner-stream.ts` — L371 while-loop·K5, L1084 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/model/stream-idle-timeout.ts` — L117 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/model/vertex-kiro-fetch.ts` — L54 for-loop·K5, L401 for-loop·K5, L713 for-loop·K5, L767 for-loop·K5, L1334 for-loop·K5, L1455 for-loop·K5
- `apps/kanbanos-cli/packages/adapters/src/model/wire-readers.ts` — L18 for-loop·K5
- `apps/kanbanos-cli/packages/adapters/src/plugins/helpers.ts` — L100 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/plugins/marketplace.ts` — L264 setTimeout·K8, L631 setTimeout·K1, L1997 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/skills/roots.ts` — L80 while-loop·K5, L91 while-loop·K5
- `apps/kanbanos-cli/packages/adapters/src/storage/session-store/migration-runner.ts` — L75 for-loop·K5, L81 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/storage/workspace-hook-trust-store.ts` — L324 while-loop·K5, L567 setTimeout·K1
- `apps/kanbanos-cli/packages/adapters/src/watch/watched-source.ts` — L40 setTimeout·K1, L401 setTimeout·K1

#### Surface: `cli:android-emulator-plugin`

- `apps/kanbanos-cli/packages/android-emulator-plugin/src/lib/run.ts` — L47 setTimeout·K1
- `apps/kanbanos-cli/packages/android-emulator-plugin/src/providers/avd.ts` — L203 setTimeout·K1
- `apps/kanbanos-cli/packages/android-emulator-plugin/src/providers/screenshot.ts` — L45 setTimeout·K1

#### Surface: `cli:bootstrap`

- `apps/kanbanos-cli/packages/bootstrap/src/app/official-plugin-cache-fs.ts` — L56 while-loop·K5
- `apps/kanbanos-cli/packages/bootstrap/src/app/official-plugin-seed-lock.ts` — L29 while-loop·K5
- `apps/kanbanos-cli/packages/bootstrap/src/app/script-workflow-meta.ts` — L86 while-loop·K5, L102 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/app/session-facade.ts` — L781 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/app/workflow-concurrency-governor.ts` — L156 setTimeout·K1, L413 for-loop·K6
- `apps/kanbanos-cli/packages/bootstrap/src/app/workflow-driver-concurrency.ts` — L392 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/app/workflow-driver-helpers.ts` — L244 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/app/workspace-hook-review-supervisor.ts` — L26 while-loop·K5
- `apps/kanbanos-cli/packages/bootstrap/src/auth-login.ts` — L83 setTimeout·K8, L112 setTimeout·K8
- `apps/kanbanos-cli/packages/bootstrap/src/cli-session-control/module.ts` — L742 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/connectors-boot/index.ts` — L229 for-loop·K6, L250 setTimeout·K8, L257 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol-entrypoint.ts` — L516 setTimeout·K1, L597 setTimeout·K1, L657 setTimeout·K8, L661 setTimeout·K1, L873 setTimeout·K1, L1482 setTimeout·K1, L1621 setTimeout·K1, L1687 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol-v4/commands/handlers/session-flow.ts` — L399 while-loop·K6
- `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol-v4/interaction-registry.ts` — L340 setTimeout·K1, L357 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol-v4/local-ttft-clock.ts` — L11 setInterval·K3
- `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol-v4/sessions-index-fanout-throttle.ts` — L29 setTimeout·K8
- `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol-v4/v4-gateway.ts` — L857 setInterval·K3, L1071 setTimeout·K1, L3753 for-loop·K6, L3857 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol/mcp-ui/appTools.ts` — L90 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol/mcp-ui/samplingCalls.ts` — L67 setTimeout·K8
- `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol/mcp.ts` — L249 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol/plugin-reference-catalog.ts` — L188 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol/runtime-cleanup.ts` — L34 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol/server.ts` — L401 setTimeout·K8, L426 setTimeout·K1, L558 setTimeout·K8, L606 setTimeout·K8, L632 setTimeout·K1, L720 setTimeout·K8, L737 setTimeout·K1, L1665 setTimeout·K1, L1704 setTimeout·K8
- `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol/storage-startup.ts` — L71 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol/toolkit.ts` — L381 setTimeout·K1, L426 setTimeout·K8, L511 setTimeout·K1, L579 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol/transport.ts` — L168 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol/v4-bridge.ts` — L822 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/muse-bridge-port.ts` — L124 setTimeout·K8, L200 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/plugin-startup-budget/module.ts` — L56 setTimeout·K1
- `apps/kanbanos-cli/packages/bootstrap/src/process-resource-sampler.ts` — L44 setInterval·K3, L80 setInterval·K3, L81 setInterval·K3, L188 setInterval·K3

#### Surface: `cli:cli`

- `apps/kanbanos-cli/packages/cli/src/env.ts` — L68 while-loop·K6
- `apps/kanbanos-cli/packages/cli/src/headless-workflow.ts` — L322 setTimeout·K1, L323 while-loop·K5
- `apps/kanbanos-cli/packages/cli/src/internal-search/embedded-search-cli.ts` — L289 setTimeout·K1
- `apps/kanbanos-cli/packages/cli/src/protocol-lifecycle.ts` — L40 setTimeout·K8, L43 setTimeout·K8
- `apps/kanbanos-cli/packages/cli/src/shutdown.ts` — L87 setTimeout·K1, L116 setTimeout·K1, L134 setTimeout·K1
- `apps/kanbanos-cli/packages/cli/src/tui-workspace-git.ts` — L70 setTimeout·K1

#### Surface: `cli:core`

- `apps/kanbanos-cli/packages/core/src/hooks/runner-helpers.ts` — L57 setTimeout·K1
- `apps/kanbanos-cli/packages/core/src/hooks/runner.ts` — L434 setTimeout·K1
- `apps/kanbanos-cli/packages/core/src/hooks/workspace-hook-review-flow.ts` — L230 setTimeout·K1
- `apps/kanbanos-cli/packages/core/src/permission/broker.ts` — L131 setTimeout·K1
- `apps/kanbanos-cli/packages/core/src/repl/node-repl-session.ts` — L168 setTimeout·K8, L184 setInterval·K3
- `apps/kanbanos-cli/packages/core/src/runtime-task/workflow-blocked-reminder.ts` — L68 setTimeout·K1
- `apps/kanbanos-cli/packages/core/src/runtime/helpers/project-memory-agent.ts` — L139 for-loop·K5
- `apps/kanbanos-cli/packages/core/src/runtime/helpers/project-memory-extraction.ts` — L104 setTimeout·K1
- `apps/kanbanos-cli/packages/core/src/runtime/methods/compact-active.ts` — L292 while-loop·K6, L341 while-loop·K6
- `apps/kanbanos-cli/packages/core/src/runtime/methods/streaming-tool-coordinator.ts` — L430 setTimeout·K1
- `apps/kanbanos-cli/packages/core/src/runtime/methods/subagent-stall-reminder.ts` — L25 setTimeout·K1
- `apps/kanbanos-cli/packages/core/src/runtime/methods/target-completion-verification.ts` — L365 setTimeout·K1
- `apps/kanbanos-cli/packages/core/src/runtime/methods/tools.ts` — L96 while-loop·K5
- `apps/kanbanos-cli/packages/core/src/runtime/methods/turn-loop.ts` — L73 while-loop·K7
- `apps/kanbanos-cli/packages/core/src/runtime/methods/turn-model-step.ts` — L466 setTimeout·K1
- `apps/kanbanos-cli/packages/core/src/runtime/methods/turn.ts` — L582 setInterval·K3
- `apps/kanbanos-cli/packages/core/src/runtime/off-peak/model-binding.ts` — L96 while-loop·K5, L109 while-loop·K5, L121 while-loop·K5
- `apps/kanbanos-cli/packages/core/src/subagent/message-steering.ts` — L66 setTimeout·K1
- `apps/kanbanos-cli/packages/core/src/subagent/runner.ts` — L1098 setTimeout·K1, L1985 setTimeout·K1
- `apps/kanbanos-cli/packages/core/src/tool/executor/background-tasks.ts` — L194 setTimeout·K1
- `apps/kanbanos-cli/packages/core/src/tool/executor/permission-flow.ts` — L164 while-loop·K6
- `apps/kanbanos-cli/packages/core/src/tool/executor/timeout.ts` — L79 setTimeout·K1
- `apps/kanbanos-cli/packages/core/src/tool/handlers/bash-git-runtime-safety.ts` — L53 for-loop·K6, L95 for-loop·K6
- `apps/kanbanos-cli/packages/core/src/tool/handlers/bash-readonly-policy-argv-io.ts` — L77 for-loop·K6
- `apps/kanbanos-cli/packages/core/src/tool/handlers/task-output.ts` — L283 setTimeout·K1

#### Surface: `cli:debug`

- `apps/kanbanos-cli/packages/debug/src/App.tsx` — L506 setTimeout·K1, L686 requestAnimationFrame·K2, L688 requestAnimationFrame·K2, L1128 setTimeout·K1

#### Surface: `cli:dynamic-workflow`

- `apps/kanbanos-cli/packages/dynamic-workflow/src/analysis/assign.ts` — L266 while-loop·K6
- `apps/kanbanos-cli/packages/dynamic-workflow/src/analysis/causality-order-bindings.ts` — L247 for-loop·K6
- `apps/kanbanos-cli/packages/dynamic-workflow/src/analysis/domain.ts` — L517 while-loop·K6
- `apps/kanbanos-cli/packages/dynamic-workflow/src/analysis/fanout-cardinality.ts` — L33 for-loop·K6

#### Surface: `cli:dynamic-workflow-runtime`

- `apps/kanbanos-cli/packages/dynamic-workflow-runtime/src/harness.ts` — L442 setTimeout·K1

#### Surface: `cli:ios-simulator-plugin`

- `apps/kanbanos-cli/packages/ios-simulator-plugin/src/lib/run.ts` — L36 setTimeout·K1

#### Surface: `cli:kanbanos-site-plugin`

- `apps/kanbanos-cli/packages/kanbanos-site-plugin/src/ui/main.tsx` — L123 setTimeout·K1, L196 setTimeout·K1, L395 setTimeout·K1

#### Surface: `cli:telemetry`

- `apps/kanbanos-cli/packages/telemetry/src/otlp-exporter.ts` — L286 setTimeout·K1

#### Surface: `cli:tui`

- `apps/kanbanos-cli/packages/tui/src/app-motion.tsx` — L128 setInterval·K3, L142 setInterval·K3
- `apps/kanbanos-cli/packages/tui/src/app-shiki-highlighter.ts` — L144 setTimeout·K1

#### Surface: `client`

- `packages/client/src/webRemoteControlAcknowledgedRelayDeadline.ts` — L42 setTimeout·K1
- `packages/client/src/webRemoteControlAcknowledgedRelayProtocol.ts` — L339 setTimeout·K1
- `packages/client/src/webRemoteControlRelayProtocol.ts` — L85 setTimeout·K1

#### Surface: `connectors`

- `packages/connectors/src/phoenix-supervisor.ts` — L208 setTimeout·K8, L215 setTimeout·K1, L1277 setTimeout·K1
- `packages/connectors/src/registry.ts` — L209 setTimeout·K1, L251 setTimeout·K1
- `packages/connectors/src/substrate-attestation.ts` — L215 setTimeout·K1
- `packages/connectors/src/substrate-client.ts` — L56 setTimeout·K8, L150 setTimeout·K1
- `packages/connectors/src/substrate-session.ts` — L180 setTimeout·K1
- `packages/connectors/src/substrate-supervision.ts` — L263 setTimeout·K1, L294 setTimeout·K1, L464 setTimeout·K8

#### Surface: `design-runtime`

- `packages/design-runtime/src/pageRuntime.ts` — L188 requestAnimationFrame·K2, L215 while-loop·K6

#### Surface: `desktop`

- `packages/desktop/src/extension-host/registry.ts` — L72 setTimeout·K1, L225 setTimeout·K1
- `packages/desktop/src/host/browserControlMainBridge.ts` — L252 setTimeout·K1
- `packages/desktop/src/host/cronRunLifecycle.ts` — L44 setInterval·K7
- `packages/desktop/src/host/database-startup/hostDatabaseStartup.ts` — L36 setTimeout·K1
- `packages/desktop/src/host/database-startup/storagePreparationProcesses.ts` — L45 setTimeout·K1, L123 setTimeout·K1
- `packages/desktop/src/host/hostMemoryDiagnosticsLog.ts` — L32 setInterval·K4, L54 setInterval·K4, L93 setInterval·K4
- `packages/desktop/src/host/hostNetworkTelemetry.ts` — L43 setInterval·K4
- `packages/desktop/src/host/hostShutdownPhases.ts` — L34 setTimeout·K1
- `packages/desktop/src/host/remoteWorkspacePreparation.ts` — L56 setTimeout·K1
- `packages/desktop/src/host/serverRemoteDuplexTransport.ts` — L12 setTimeout·K1
- `packages/desktop/src/host/sourceServerConnectionManager.ts` — L577 setTimeout·K1, L1808 setTimeout·K1, L1867 setTimeout·K1
- `packages/desktop/src/host/sourceServerManagementService.ts` — L153 for-loop·K5
- `packages/desktop/src/host/startupDiskSampler.ts` — L17 for-loop·K5, L99 setInterval·K4
- `packages/desktop/src/host/substrateAttachBridge.ts` — L31 setTimeout·K1
- `packages/desktop/src/host/swarmSupervisionBridge.ts` — L22 setTimeout·K1
- `packages/desktop/src/host/windowHostSessionsIndexObserver.ts` — L112 setTimeout·K8, L268 setTimeout·K1
- `packages/desktop/src/host/windowRemoteConnectionRegistry.ts` — L742 setTimeout·K1, L1024 setTimeout·K1
- `packages/desktop/src/main/armsBrowserPerfLoadNudge.ts` — L22 setTimeout·K8, L53 setTimeout·K8, L54 setTimeout·K1
- `packages/desktop/src/main/autoUpdater.ts` — L2262 setInterval·K7
- `packages/desktop/src/main/browserView/browserCommandPageHandlers.ts` — L142 while-loop·K5, L163 setTimeout·K1
- `packages/desktop/src/main/browserView/browserCommandState.ts` — L51 setTimeout·K1
- `packages/desktop/src/main/browserView/browserGuestManager.ts` — L2099 setTimeout·K1, L2222 setTimeout·K1, L2296 setTimeout·K1, L3247 setTimeout·K1, L3654 setTimeout·K1, L4479 while-loop·K5, L4481 setTimeout·K1, L4634 setTimeout·K1, L4725 setTimeout·K8, L4737 for-loop·K5
- `packages/desktop/src/main/browserView/browserPlaywrightExecutor.ts` — L125 for-loop·K5, L131 setTimeout·K1
- `packages/desktop/src/main/browserView/browserPlaywrightLocatorExecutor.ts` — L291 for-loop·K5, L503 for-loop·K5, L529 for-loop·K5, L591 requestAnimationFrame·K2, L592 setTimeout·K8, L752 setTimeout·K8, L1097 setTimeout·K8
- `packages/desktop/src/main/browserView/browserRestoreBootstrapProtocol.ts` — L23 setTimeout·K1
- `packages/desktop/src/main/browserView/browserScreenshotActivityController.ts` — L388 setTimeout·K1, L450 setTimeout·K1
- `packages/desktop/src/main/browserView/browserScreenshotSurfaceCoordinator.ts` — L111 setTimeout·K1, L273 setTimeout·K1
- `packages/desktop/src/main/browserView/browserVirtualClipboard.ts` — L107 for-loop·K5, L121 setTimeout·K1, L133 for-loop·K5
- `packages/desktop/src/main/browserView/chromeExtension/chromeExtensionBridgeServer.ts` — L136 setTimeout·K1
- `packages/desktop/src/main/browserView/chromeExtension/chromeExtensionBrowserBackend.ts` — L456 setTimeout·K1
- `packages/desktop/src/main/browserView/chromeExtension/chromeExtensionConnection.ts` — L80 setInterval·K7, L146 setTimeout·K1
- `packages/desktop/src/main/browserView/chromeExtension/chromeExtensionTabView.ts` — L174 setTimeout·K1
- `packages/desktop/src/main/browserView/electronBrowserWebmRecorder.ts` — L78 setTimeout·K1, L177 setInterval·K7
- `packages/desktop/src/main/chromeLocalStorageManager.ts` — L133 setTimeout·K1, L382 setTimeout·K1
- `packages/desktop/src/main/cuaAccessibilitySettings.ts` — L397 setTimeout·K1, L407 while-loop·K5
- `packages/desktop/src/main/cuaPermissionDragPanel.ts` — L116 setInterval·K7
- `packages/desktop/src/main/desktopCaptureBrowserGuestPage.ts` — L102 setTimeout·K1, L123 setTimeout·K1
- `packages/desktop/src/main/desktopCommandHandlers.ts` — L147 setTimeout·K1
- `packages/desktop/src/main/desktopCrashCapture.ts` — L339 setTimeout·K1
- `packages/desktop/src/main/desktopCronScheduler.ts` — L230 setTimeout·K8
- `packages/desktop/src/main/desktopCuaPermissionIpc.ts` — L121 setTimeout·K1, L196 setTimeout·K1
- `packages/desktop/src/main/desktopHostProcess.ts` — L882 setTimeout·K1, L943 setTimeout·K1
- `packages/desktop/src/main/desktopKanbanOSDataSizeTelemetry.ts` — L182 setTimeout·K1, L249 setInterval·K4
- `packages/desktop/src/main/desktopNetworkTelemetry.ts` — L197 setInterval·K4
- `packages/desktop/src/main/desktopOAuthDeepLink.ts` — L531 setTimeout·K1
- `packages/desktop/src/main/desktopRemoteSessions.ts` — L352 setTimeout·K1, L1324 setTimeout·K1
- `packages/desktop/src/main/desktopResourceTelemetry.ts` — L470 setInterval·K4, L487 setInterval·K4
- `packages/desktop/src/main/desktopSaveFile.ts` — L142 setTimeout·K1, L159 while-loop·K5
- `packages/desktop/src/main/desktopStabilityTelemetry.ts` — L621 setTimeout·K1, L707 setTimeout·K1
- `packages/desktop/src/main/desktopWindowChrome.ts` — L260 setTimeout·K1
- `packages/desktop/src/main/desktopWindowLifecycle.ts` — L266 setTimeout·K1
- `packages/desktop/src/main/desktopWindowSize.ts` — L71 setTimeout·K8
- `packages/desktop/src/main/embeddedBrowserJavaScriptDialog.ts` — L187 setTimeout·K1
- `packages/desktop/src/main/embeddedBrowserPermissionUiBridge.ts` — L148 setTimeout·K8
- `packages/desktop/src/main/extensionHostSupervisor.ts` — L270 setInterval·K7, L415 setTimeout·K8, L426 setTimeout·K1, L499 setTimeout·K1
- `packages/desktop/src/main/forceUpdatePrompt.ts` — L476 setTimeout·K1, L636 setTimeout·K1
- `packages/desktop/src/main/index.ts` — L1726 setTimeout·K1, L1750 setTimeout·K1, L2347 setTimeout·K1, L2365 setTimeout·K8
- `packages/desktop/src/main/localTtftExporter.ts` — L288 setTimeout·K1
- `packages/desktop/src/main/pluginSandbox/protocol.ts` — L117 for-loop·K5
- `packages/desktop/src/main/rendererActionTraceBroker.ts` — L178 setTimeout·K1
- `packages/desktop/src/main/rendererActionTraceIpc.ts` — L103 setInterval·K7
- `packages/desktop/src/main/resourceManagerHostSampling.ts` — L57 setTimeout·K1
- `packages/desktop/src/main/singleFeatureRollout.ts` — L75 setTimeout·K1, L135 setTimeout·K1
- `packages/desktop/src/main/startupTelemetryDelivery.ts` — L12 setTimeout·K1, L34 setTimeout·K1
- `packages/desktop/src/main/storageScanWorkerClient.ts` — L41 setTimeout·K1
- `packages/desktop/src/main/taskRealtimeBus.ts` — L418 setTimeout·K1, L884 setTimeout·K1, L962 setTimeout·K1
- `packages/desktop/src/main/web-remote-relay/mobileLogPull.ts` — L153 setTimeout·K1
- `packages/desktop/src/main/web-remote-relay/mobilePushConnection.ts` — L44 setInterval·K7
- `packages/desktop/src/main/web-remote-relay/webRemoteControlRendererAction.ts` — L43 setTimeout·K8
- `packages/desktop/src/main/web-remote-relay/webRemoteControlTransport.ts` — L122 setTimeout·K1, L251 setTimeout·K1
- `packages/desktop/src/main/webRemoteControlManager.ts` — L757 setTimeout·K1, L773 setTimeout·K1, L1845 for-loop·K5, L1908 setTimeout·K1
- `packages/desktop/src/main/webRemoteControlRendererReconnect.ts` — L28 setTimeout·K8
- `packages/desktop/src/main/windowsChromeAppBoundKey.ts` — L184 setTimeout·K1
- `packages/desktop/src/main/windowsCuaOperationIndicator.ts` — L73 setTimeout·K8
- `packages/desktop/src/preinstalled-tools/installation.ts` — L77 setTimeout·K8
- `packages/desktop/src/preinstalled-tools/mainBridge.ts` — L172 setTimeout·K1
- `packages/desktop/src/renderer/src/local-ttft/initialize.ts` — L66 setInterval·K4
- `packages/desktop/src/renderer/src/main.tsx` — L212 setTimeout·K1
- `packages/desktop/src/renderer/src/plugin-sandbox/genUi.ts` — L72 requestAnimationFrame·K2
- `packages/desktop/src/scheduler/schedulerResourceTelemetry.ts` — L27 setInterval·K4, L42 setInterval·K4, L59 setInterval·K4
- `packages/desktop/src/shared/armsBrowserInit.ts` — L55 setTimeout·K1
- `packages/desktop/src/shared/armsRumBridgeForward.ts` — L77 setTimeout·K1

#### Surface: `dev-docs`

- `apps/dev-docs/src/capability-map/CapabilityMapView.tsx` — L249 requestAnimationFrame·K2
- `apps/dev-docs/src/feature-boundary-graph/FeatureBoundaryGraphView.tsx` — L294 requestAnimationFrame·K2, L303 requestAnimationFrame·K2

#### Surface: `duet-connector`

- `packages/duet-connector/src/exec.ts` — L60 setTimeout·K8
- `packages/duet-connector/src/substrate.ts` — L31 setTimeout·K1

#### Surface: `kanbanos-server-cli`

- `packages/kanbanos-server-cli/src/cli.ts` — L887 setTimeout·K1, L947 setTimeout·K1, L965 setTimeout·K1
- `packages/kanbanos-server-cli/src/ipc/controlClient.ts` — L22 setTimeout·K1
- `packages/kanbanos-server-cli/src/ipc/controlServer.ts` — L59 setTimeout·K1
- `packages/kanbanos-server-cli/src/packaging/stageCli.ts` — L32 while-loop·K5
- `packages/kanbanos-server-cli/src/packaging/stageDependencies.ts` — L39 while-loop·K5
- `packages/kanbanos-server-cli/src/runtime/lock.ts` — L68 setTimeout·K1, L84 setTimeout·K1
- `packages/kanbanos-server-cli/src/runtime/paths.ts` — L76 while-loop·K5
- `packages/kanbanos-server-cli/src/runtime/releaseDownload.ts` — L18 setTimeout·K1, L90 setTimeout·K1, L117 setTimeout·K8, L119 setTimeout·K8
- `packages/kanbanos-server-cli/src/runtime/releaseManager.ts` — L36 setTimeout·K1
- `packages/kanbanos-server-cli/src/runtime/shutdownWait.ts` — L61 setTimeout·K1
- `packages/kanbanos-server-cli/src/runtime/updateHandoff.ts` — L61 setTimeout·K1
- `packages/kanbanos-server-cli/src/runtime/updateReadiness.ts` — L20 setTimeout·K1
- `packages/kanbanos-server-cli/src/server-core/core.ts` — L157 setInterval·K3
- `packages/kanbanos-server-cli/src/server-core/http.ts` — L65 while-loop·K5, L66 setTimeout·K1
- `packages/kanbanos-server-cli/src/supervisor/supervisor.ts` — L286 setTimeout·K8, L289 setTimeout·K8, L471 setTimeout·K1, L557 setInterval·K3

#### Surface: `provider`

- `packages/provider/src/config-service.ts` — L1821 setTimeout·K1

#### Surface: `provider-node`

- `packages/provider-node/src/anthropic-client.ts` — L165 setTimeout·K1
- `packages/provider-node/src/azure-openai-responses-client.ts` — L160 setTimeout·K1
- `packages/provider-node/src/bedrock-client.ts` — L173 setTimeout·K1
- `packages/provider-node/src/google-client.ts` — L158 setTimeout·K1
- `packages/provider-node/src/google-interactions-client.ts` — L147 setTimeout·K1
- `packages/provider-node/src/google-vertex-client.ts` — L166 setTimeout·K1
- `packages/provider-node/src/kanbanos-builtin-download.ts` — L67 setTimeout·K1, L141 for-loop·K5
- `packages/provider-node/src/kiro-client.ts` — L111 setTimeout·K1
- `packages/provider-node/src/ollama-client.ts` — L130 setTimeout·K1
- `packages/provider-node/src/openai-client.ts` — L137 setTimeout·K1
- `packages/provider-node/src/openai-responses-client.ts` — L141 setTimeout·K1
- `packages/provider-node/src/openrouter-client.ts` — L148 setTimeout·K1

#### Surface: `realm-client`

- `packages/realm-client/src/plugin/realm/transport.ts` — L160 setTimeout·K1, L382 for-loop·K5, L432 setTimeout·K1, L554 for-loop·K5

#### Surface: `rpc`

- `packages/rpc/src/channelServer.ts` — L40 setTimeout·K1, L257 setTimeout·K1
- `packages/rpc/src/persistent-protocol.ts` — L167 while-loop·K6, L252 setInterval·K3, L265 setInterval·K3
- `packages/rpc/src/protocol.ts` — L262 while-loop·K6, L326 setTimeout·K8, L334 setTimeout·K1
- `packages/rpc/src/remote.ts` — L310 setTimeout·K1

#### Surface: `server`

- `packages/server/src/entry-stdio.ts` — L117 setTimeout·K1
- `packages/server/src/remote/connect.ts` — L325 setTimeout·K1
- `packages/server/src/remote/handshake.ts` — L48 setTimeout·K1, L58 while-loop·K6
- `packages/server/src/remote/kanbanosAgentDevDeploy.ts` — L66 while-loop·K6
- `packages/server/src/remote/remoteAssetCache.ts` — L224 while-loop·K5, L809 while-loop·K5
- `packages/server/src/remote/remoteAssetPreflight.ts` — L133 setTimeout·K1
- `packages/server/src/remote/remoteDeployLock.ts` — L175 setTimeout·K1, L216 setTimeout·K1
- `packages/server/src/remote/wsl-backend.ts` — L520 setTimeout·K1
- `packages/server/src/stdio-lifecycle.ts` — L61 setTimeout·K1

#### Surface: `services`

- `packages/services/src/app-control/execution.ts` — L88 while-loop·K6
- `packages/services/src/app-control/index.ts` — L315 setTimeout·K1
- `packages/services/src/bots/botsService.ts` — L731 setTimeout·K1, L1942 setTimeout·K1, L4017 setTimeout·K1, L4457 setTimeout·K1, L5304 setTimeout·K1
- `packages/services/src/bots/channelRuntime.ts` — L111 setTimeout·K1, L214 setInterval·K3, L282 setTimeout·K1
- `packages/services/src/bots/feishuChannelRuntime.ts` — L63 while-loop·K5
- `packages/services/src/bots/groupDeliveryThrottle.ts` — L8 setTimeout·K1
- `packages/services/src/bots/groupResultDelivery.ts` — L26 for-loop·K5
- `packages/services/src/bots/providers/feishuProvider.ts` — L1802 setTimeout·K1, L1902 setInterval·K7, L1936 setTimeout·K1, L2090 for-loop·K5, L2880 setTimeout·K1
- `packages/services/src/bots/providers/providerRequest.ts` — L29 setTimeout·K1
- `packages/services/src/bots/providers/telegramProvider.ts` — L504 setTimeout·K1
- `packages/services/src/bots/providers/webhookProvider.ts` — L50 setTimeout·K1
- `packages/services/src/bots/telegramChannelRuntime.ts` — L97 while-loop·K5, L152 while-loop·K5
- `packages/services/src/bots/weixinChannelRuntime.ts` — L64 while-loop·K5
- `packages/services/src/broadcast/broadcastService.ts` — L187 setTimeout·K8, L191 setTimeout·K1
- `packages/services/src/client-config/clientConfigService.ts` — L54 setTimeout·K1, L163 setTimeout·K1
- `packages/services/src/conversation-share/conversationShareArtifactDiscovery.ts` — L461 while-loop·K5
- `packages/services/src/conversation-share/conversationShareService.ts` — L110 setTimeout·K1, L138 for-loop·K5, L1803 setTimeout·K8, L3009 while-loop·K5, L3069 while-loop·K5
- `packages/services/src/conversation-share/conversationShareWorkflowSnapshot.ts` — L184 for-loop·K5, L282 for-loop·K5, L351 for-loop·K5
- `packages/services/src/cua-permission-broker/cuaPipSessionService.ts` — L150 setTimeout·K8
- `packages/services/src/cua-permission-broker/windowsCuaDevHelperHost.ts` — L114 setTimeout·K1, L469 setTimeout·K1
- `packages/services/src/cua-permission-broker/windowsCuaHelperHostSupport.ts` — L180 setTimeout·K1
- `packages/services/src/feedback/feedbackHttpClient.ts` — L971 setTimeout·K1
- `packages/services/src/file/fileService.ts` — L372 for-loop·K5
- `packages/services/src/fileWatcher/fileWatcherService.ts` — L118 setTimeout·K8, L122 setTimeout·K1
- `packages/services/src/git/providers/gitCommandProvider.ts` — L267 setTimeout·K8, L277 setTimeout·K1, L442 setTimeout·K8
- `packages/services/src/git/providers/gitEnvironmentProvider.ts` — L73 setTimeout·K1
- `packages/services/src/highspeed/highspeedCardService.ts` — L206 setTimeout·K1
- `packages/services/src/highspeed/highspeedHttpTransport.ts` — L76 setTimeout·K1
- `packages/services/src/highspeed/highspeedMockTransport.ts` — L20 setTimeout·K1
- `packages/services/src/kanbanos-agent/agentStderrCollector.ts` — L35 setTimeout·K1
- `packages/services/src/kanbanos-agent/groupRuntimeSnapshot.ts` — L105 setTimeout·K1
- `packages/services/src/kanbanos-agent/kanbanosAgentProcessManager.ts` — L202 setTimeout·K1, L321 while-loop·K6, L743 setTimeout·K1, L892 setTimeout·K1
- `packages/services/src/kanbanos-agent/kanbanosAgentService.ts` — L3372 setTimeout·K1, L4193 while-loop·K5, L7342 setTimeout·K1
- `packages/services/src/kanbanos-agent/kanbanosProtocolClient.ts` — L264 setTimeout·K1, L282 setTimeout·K1
- `packages/services/src/kanbanos-agent/kanbanosSessionEventCoalescer.ts` — L141 setTimeout·K1
- `packages/services/src/kanbanos-agent/kanbanosStdioTransport.ts` — L332 setTimeout·K1
- `packages/services/src/kanbanos-agent/kanbanosStorageStartupGate.ts` — L25 setTimeout·K1
- `packages/services/src/kanbanos-agent/kanbanosTaskIndexSyncer.ts` — L828 setTimeout·K1, L853 setTimeout·K1, L1246 setTimeout·K1, L1440 setTimeout·K1, L1461 setTimeout·K1
- `packages/services/src/kanbanos-agent/topicResourceBridge.ts` — L47 setTimeout·K1
- `packages/services/src/kanbanos-agent/topicResourceRelay.ts` — L62 setTimeout·K1
- `packages/services/src/kanbanos-agent/topicResourceRelayChannel.ts` — L36 setTimeout·K1
- `packages/services/src/model-provider/zaiStartPlanBilling.ts` — L121 setTimeout·K8
- `packages/services/src/node.ts` — L1939 setTimeout·K8, L2036 setTimeout·K1, L2049 setTimeout·K1
- `packages/services/src/oauth/oauthService.ts` — L839 setTimeout·K1, L1042 setTimeout·K1
- `packages/services/src/process/processTreeTerminator.ts` — L105 setTimeout·K1
- `packages/services/src/process/processTreeWaiter.ts` — L147 setInterval·K7, L176 setTimeout·K1, L195 setTimeout·K1
- `packages/services/src/process/windowsProcessListAsync.ts` — L56 setTimeout·K1
- `packages/services/src/project-storage/startup.ts` — L46 for-loop·K6, L62 setTimeout·K1
- `packages/services/src/project/index.ts` — L69 setTimeout·K1
- `packages/services/src/providers/api/nodeApiClient.ts` — L71 setTimeout·K1, L105 while-loop·K5, L304 setTimeout·K1
- `packages/services/src/runtime-tools/providerRuntimeResolver.ts` — L248 while-loop·K6
- `packages/services/src/runtime-tools/runtimeLoginShellEnvCapture.ts` — L206 setTimeout·K1
- `packages/services/src/session/continuousStreamCoalescer.ts` — L129 setTimeout·K1
- `packages/services/src/session/offPeakMockGateway.ts` — L463 for-loop·K5
- `packages/services/src/session/offPeakServerClient.ts` — L154 setTimeout·K1
- `packages/services/src/session/offPeakTaskService.ts` — L639 setTimeout·K1
- `packages/services/src/setting/settingService.ts` — L123 setTimeout·K1
- `packages/services/src/setting/settingsWriteQueue.ts` — L40 setTimeout·K1
- `packages/services/src/skill-sync/skillSyncArchive.ts` — L47 while-loop·K5
- `packages/services/src/skills/skillsService.ts` — L153 while-loop·K5, L174 while-loop·K5
- `packages/services/src/storage/adapters/volumeProbe.ts` — L15 for-loop·K5
- `packages/services/src/storage/app/scanJob.ts` — L29 setTimeout·K1
- `packages/services/src/subagents/subagentConfigScope.ts` — L20 while-loop·K5, L77 setTimeout·K1, L166 while-loop·K5
- `packages/services/src/subagents/subagentRuntimeConfig.ts` — L151 setTimeout·K1
- `packages/services/src/system/sshConfigAlias.ts` — L514 setTimeout·K1, L619 while-loop·K5
- `packages/services/src/system/systemService.ts` — L226 setTimeout·K1, L331 setTimeout·K1
- `packages/services/src/telemetry/telemetryCore.ts` — L175 setTimeout·K1, L391 setTimeout·K1, L532 setTimeout·K1
- `packages/services/src/windows-runtime-host/index.ts` — L71 setTimeout·K1

#### Surface: `shared`

- `packages/shared/src/conversation-telemetry/conversationTelemetryEngine.ts` — L774 setTimeout·K1
- `packages/shared/src/node/networkCapture.ts` — L53 setTimeout·K1
- `packages/shared/src/project-access-token-client.ts` — L256 setTimeout·K1
- `packages/shared/src/web-remote-control-rpc-transport.ts` — L383 for-loop·K5
- `packages/shared/src/web-remote-relay/adapters/heartbeat.ts` — L19 setTimeout·K1, L31 setTimeout·K1
- `packages/shared/src/workspace-hook-config.ts` — L313 while-loop·K5, L349 while-loop·K5, L539 setTimeout·K1

#### Surface: `stream-animate`

- `packages/stream-animate/src/App.tsx` — L53 setInterval·K7
- `packages/stream-animate/src/server/deepseekRunner.ts` — L93 for-loop·K5, L216 for-loop·K5

#### Surface: `ui`

- `packages/ui/src/BotsDialog.tsx` — L484 setTimeout·K1
- `packages/ui/src/ElicitationDialog.tsx` — L85 setTimeout·K1, L411 requestAnimationFrame·K2, L425 requestAnimationFrame·K2
- `packages/ui/src/GitActionMenu.tsx` — L291 requestAnimationFrame·K2, L631 setTimeout·K1
- `packages/ui/src/GitBranchSwitcher.tsx` — L225 requestAnimationFrame·K2
- `packages/ui/src/LexicalChatInput.tsx` — L1136 requestAnimationFrame·K2, L1773 requestAnimationFrame·K2, L1796 requestAnimationFrame·K2
- `packages/ui/src/ModelTrajectoryTimeline.tsx` — L74 requestAnimationFrame·K2, L76 requestAnimationFrame·K2
- `packages/ui/src/PermissionDialog.tsx` — L654 requestAnimationFrame·K2
- `packages/ui/src/PreviewPane.tsx` — L856 requestAnimationFrame·K2, L918 requestAnimationFrame·K2, L1186 setTimeout·K1, L1544 requestAnimationFrame·K2
- `packages/ui/src/RemoteConnectionFields.tsx` — L194 requestAnimationFrame·K2
- `packages/ui/src/SlashCommandPlugin.tsx` — L338 requestAnimationFrame·K2
- `packages/ui/src/TaskListItem.tsx` — L356 requestAnimationFrame·K2
- `packages/ui/src/ToolCallBlocks/QueuedSummaryContent.tsx` — L170 setTimeout·K1
- `packages/ui/src/ToolCallBlocks/ToolLayout.tsx` — L200 setTimeout·K1, L234 setTimeout·K1
- `packages/ui/src/ToolCallBlocks/renderers/nodeReplImageGrid.tsx` — L38 setTimeout·K1
- `packages/ui/src/UpdateStatusDialogController.tsx` — L282 setTimeout·K1
- `packages/ui/src/WorkspaceSidebar/RemoteProjectDetailsPopover.tsx` — L72 setTimeout·K1, L108 setTimeout·K1
- `packages/ui/src/app-shell/AnimatedSidePanePanel.tsx` — L239 requestAnimationFrame·K2, L288 setTimeout·K1, L668 requestAnimationFrame·K2, L712 requestAnimationFrame·K2
- `packages/ui/src/app-shell/WorkflowArtifactSidePane.tsx` — L225 setTimeout·K1
- `packages/ui/src/app-shell/WorkflowRunPhaseList.tsx` — L156 setTimeout·K1
- `packages/ui/src/app-shell/WorkflowWorkspaceCardBody.tsx` — L80 setTimeout·K1
- `packages/ui/src/app-shell/WorkspaceShellLayout.tsx` — L756 requestAnimationFrame·K2, L757 requestAnimationFrame·K2, L772 setTimeout·K1
- `packages/ui/src/app-shell/useAnimatedResizablePanel.ts` — L52 requestAnimationFrame·K2, L124 requestAnimationFrame·K2
- `packages/ui/src/board/TaskWindow.tsx` — L68 setTimeout·K1
- `packages/ui/src/browser-use/EmbeddedBrowserPermissionPrompts.tsx` — L118 setTimeout·K1
- `packages/ui/src/browser-use/HumanBrowserView.tsx` — L76 setTimeout·K1
- `packages/ui/src/browser-use/ResponsiveBrowserViewport.tsx` — L136 requestAnimationFrame·K2
- `packages/ui/src/browser-use/browserElementScreenshot.ts` — L16 requestAnimationFrame·K2
- `packages/ui/src/browser-use/useBrowserDesignMode.ts` — L91 setTimeout·K1
- `packages/ui/src/browser-use/useBrowserFileLiveReload.ts` — L53 setTimeout·K1, L360 setTimeout·K1
- `packages/ui/src/browser-use/useBrowserResizeOperationWarning.ts` — L48 setTimeout·K1
- `packages/ui/src/browser-use/useBrowserScreenshotSurfaceReady.ts` — L150 setTimeout·K1
- `packages/ui/src/browser-use/useBrowserUseOperationActive.ts` — L14 setTimeout·K1
- `packages/ui/src/chat-input-toolbar/CodingPlanUsageHeaderAction.tsx` — L37 setTimeout·K1
- `packages/ui/src/chat-input-toolbar/ThoughtLevelCycleControl.tsx` — L90 requestAnimationFrame·K2
- `packages/ui/src/chat-input-toolbar/contextUsage.tsx` — L424 setTimeout·K1, L578 setTimeout·K1, L741 setTimeout·K1
- `packages/ui/src/components/TaskTitleOverflowText.tsx` — L173 setTimeout·K1
- `packages/ui/src/components/ai-elements/chat-loading.tsx` — L115 requestAnimationFrame·K2, L127 requestAnimationFrame·K2
- `packages/ui/src/components/ai-elements/code-block.tsx` — L506 setTimeout·K1
- `packages/ui/src/components/ai-elements/commit.tsx` — L180 setTimeout·K1
- `packages/ui/src/components/ai-elements/diagram-preview-dialog.tsx` — L456 requestAnimationFrame·K2
- `packages/ui/src/components/ai-elements/environment-variables.tsx` — L264 setTimeout·K1
- `packages/ui/src/components/ai-elements/markdown-image.tsx` — L317 setTimeout·K1
- `packages/ui/src/components/ai-elements/markdown-table.tsx` — L758 requestAnimationFrame·K2, L919 requestAnimationFrame·K2, L1339 requestAnimationFrame·K2, L1342 requestAnimationFrame·K2
- `packages/ui/src/components/ai-elements/persona.tsx` — L28 requestAnimationFrame·K2
- `packages/ui/src/components/ai-elements/reasoning.tsx` — L180 setTimeout·K1
- `packages/ui/src/components/ai-elements/snippet.tsx` — L107 setTimeout·K1
- `packages/ui/src/components/ai-elements/stack-trace.tsx` — L317 setTimeout·K1
- `packages/ui/src/components/ai-elements/terminal.tsx` — L124 setTimeout·K1
- `packages/ui/src/components/cloud-content-dialog/CloudContentDialog.tsx` — L74 setTimeout·K1
- `packages/ui/src/components/cloud-content-dialog/CloudDialogHero.tsx` — L93 setTimeout·K1
- `packages/ui/src/components/cloud-content-dialog/CloudDialogMediaHero.tsx` — L143 setTimeout·K8
- `packages/ui/src/components/cloud-content-dialog/cloudLottieRuntime.ts` — L42 for-loop·K5
- `packages/ui/src/components/coding-plan-quota-reset/CodingPlanQuotaResetAction.tsx` — L144 requestAnimationFrame·K2, L161 setTimeout·K1
- `packages/ui/src/components/coding-plan-quota-reset/CodingPlanQuotaResetDialog.tsx` — L235 setTimeout·K8, L245 setTimeout·K1
- `packages/ui/src/components/marketing-touch/marketingResources.ts` — L10 setTimeout·K1, L111 setTimeout·K8
- `packages/ui/src/components/ui/code-viewer.tsx` — L394 requestAnimationFrame·K2, L671 requestAnimationFrame·K2
- `packages/ui/src/components/ui/floating-particles.tsx` — L153 requestAnimationFrame·K2, L210 requestAnimationFrame·K2
- `packages/ui/src/components/ui/menuLayoutShiftGuard.ts` — L62 requestAnimationFrame·K2, L63 setTimeout·K8, L106 setTimeout·K1
- `packages/ui/src/components/ui/pdf-viewer.tsx` — L286 setTimeout·K1
- `packages/ui/src/components/ui/scroll-fade-viewport.tsx` — L55 requestAnimationFrame·K2
- `packages/ui/src/components/ui/smooth-metric-value.tsx` — L206 requestAnimationFrame·K2, L221 requestAnimationFrame·K2, L230 requestAnimationFrame·K2
- `packages/ui/src/components/ui/toast.tsx` — L255 requestAnimationFrame·K2, L261 setTimeout·K8, L264 setTimeout·K1, L277 setTimeout·K8, L517 requestAnimationFrame·K2
- `packages/ui/src/components/workflow-timeline/WorkflowCompletionCard.tsx` — L101 requestAnimationFrame·K2, L104 requestAnimationFrame·K2
- `packages/ui/src/components/workflow-timeline/WorkflowSavePopover.tsx` — L127 setTimeout·K1
- `packages/ui/src/components/workflow-timeline/WorkflowTimelineFills.tsx` — L46 setTimeout·K1
- `packages/ui/src/components/workflow-timeline/use-fill-growth.ts` — L64 setTimeout·K1
- `packages/ui/src/components/workflow-timeline/use-timeline-viewport.ts` — L70 requestAnimationFrame·K2, L74 setTimeout·K1
- `packages/ui/src/components/workflow-timeline/use-typewriter.ts` — L104 setTimeout·K1, L118 setTimeout·K1
- `packages/ui/src/components/workflow-timeline/workflow-face-motion.ts` — L39 setTimeout·K1
- `packages/ui/src/conversation-share-interaction/SettingsShareManagement.tsx` — L146 setTimeout·K1
- `packages/ui/src/conversation-share-interaction/conversationSharePreflightRequest.ts` — L11 setTimeout·K1
- `packages/ui/src/cua-permission/CuaPermissionObservationAttachment.tsx` — L50 setTimeout·K1
- `packages/ui/src/data-sync/app/useDataSyncDialog.ts` — L146 setTimeout·K1
- `packages/ui/src/extension-slots/adapters/extensionViewPage.ts` — L228 setTimeout·K1, L304 setTimeout·K8
- `packages/ui/src/feedback/FeatureRequestDialog.tsx` — L143 setTimeout·K1
- `packages/ui/src/feedback/FeedbackBackgroundUploadIndicator.tsx` — L109 setTimeout·K1
- `packages/ui/src/feedback/FeedbackSubmitForm.tsx` — L283 setTimeout·K1
- `packages/ui/src/feedback/TicketDetail.tsx` — L89 setTimeout·K1
- `packages/ui/src/feedback/TicketsView.tsx` — L72 setTimeout·K1
- `packages/ui/src/gen-ui/adapters/page.ts` — L227 setTimeout·K1
- `packages/ui/src/global-notice/GlobalNoticeSurface.tsx` — L27 setTimeout·K1
- `packages/ui/src/highspeed/HighspeedActivationVisual.tsx` — L32 setTimeout·K1
- `packages/ui/src/highspeed/highspeedFooterExpiryClock.ts` — L47 setTimeout·K1
- `packages/ui/src/highspeed/highspeedSend.ts` — L148 setTimeout·K1
- `packages/ui/src/hooks/useBuiltinAgentCli.ts` — L114 setTimeout·K1
- `packages/ui/src/hooks/useCodingPlanQuotaResetUi.ts` — L324 setTimeout·K1, L735 setTimeout·K1
- `packages/ui/src/hooks/useGitAutoRefresh.ts` — L114 setTimeout·K1
- `packages/ui/src/hooks/useModelSelectionView.ts` — L200 setTimeout·K8
- `packages/ui/src/hooks/useSettingsSync.ts` — L535 setTimeout·K1
- `packages/ui/src/hooks/useTabPersistence.ts` — L63 setTimeout·K1, L293 setTimeout·K1
- `packages/ui/src/hooks/useTextSelection.ts` — L46 requestAnimationFrame·K2
- `packages/ui/src/hooks/useUsageEntitlement.ts` — L289 setTimeout·K1
- `packages/ui/src/hooks/useWorkflowRunWorkspace.ts` — L112 setTimeout·K1
- `packages/ui/src/lib/cuaPermissionStatusStore.ts` — L234 setTimeout·K1
- `packages/ui/src/lib/imagePreviewDownload.ts` — L105 setTimeout·K1, L118 while-loop·K5
- `packages/ui/src/lib/marketingNavigation.ts` — L83 setTimeout·K8
- `packages/ui/src/lib/mcpStatusProbe.ts` — L48 setTimeout·K1
- `packages/ui/src/lib/memoryDiagnostics.ts` — L101 setInterval·K4
- `packages/ui/src/lib/userActionTelemetry.ts` — L137 setTimeout·K1, L160 setTimeout·K1, L247 setTimeout·K1
- `packages/ui/src/login/ProviderLoginForm.tsx` — L232 setTimeout·K1
- `packages/ui/src/mentions/MentionPlugin.tsx` — L547 requestAnimationFrame·K2, L612 requestAnimationFrame·K2
- `packages/ui/src/mentions/components/MentionPanel.tsx` — L271 requestAnimationFrame·K2
- `packages/ui/src/onboarding/OccupationOnboarding.tsx` — L32 setTimeout·K1
- `packages/ui/src/onboarding/OnboardingMeshBackground.tsx` — L38 requestAnimationFrame·K2
- `packages/ui/src/onboarding/useOnboardingTrigger.ts` — L58 setTimeout·K1
- `packages/ui/src/plugin-ui/adapters/pluginUiPageRegistry.ts` — L6 setTimeout·K1
- `packages/ui/src/plugin-ui/adapters/sandboxPageOwners.ts` — L9 setTimeout·K1
- `packages/ui/src/plugin-ui/app/pluginUiHostController.ts` — L66 setTimeout·K1
- `packages/ui/src/plugin-ui/officeViewerOpen.ts` — L102 setTimeout·K1
- `packages/ui/src/presentation/presentationPdfPrintExport.ts` — L379 requestAnimationFrame·K2, L381 setTimeout·K1, L398 setTimeout·K1
- `packages/ui/src/project-sidebar/ProjectEditor.tsx` — L430 requestAnimationFrame·K2
- `packages/ui/src/project-sidebar/ProjectIdentityHoverCard.tsx` — L74 setTimeout·K1
- `packages/ui/src/project-sidebar/TaskGroupedView.tsx` — L225 requestAnimationFrame·K2, L344 requestAnimationFrame·K2
- `packages/ui/src/project-sidebar/grouped/group-item.tsx` — L229 requestAnimationFrame·K2, L244 requestAnimationFrame·K2, L245 setTimeout·K8, L256 setTimeout·K8, L267 setTimeout·K1, L299 setTimeout·K1, L450 setTimeout·K1
- `packages/ui/src/project-sidebar/grouped/sticky-group-header-slot.tsx` — L14 requestAnimationFrame·K2, L19 setTimeout·K1
- `packages/ui/src/project-sidebar/grouped/useGroupedDrag.ts` — L77 requestAnimationFrame·K2
- `packages/ui/src/project-sidebar/grouped/virtualized-group-task-list.tsx` — L142 requestAnimationFrame·K2
- `packages/ui/src/project-sidebar/grouped/virtualized-top-level-list.tsx` — L143 requestAnimationFrame·K2
- `packages/ui/src/prompt-editor/ChatPromptEditor.tsx` — L36 requestAnimationFrame·K2
- `packages/ui/src/prompt-editor/usePromptEditorDragState.ts` — L52 setTimeout·K8
- `packages/ui/src/quickpick/TaskFindDialog.tsx` — L94 requestAnimationFrame·K2, L104 requestAnimationFrame·K2
- `packages/ui/src/resource-manager/storage/useStorageUsage.ts` — L91 setTimeout·K1
- `packages/ui/src/selection-comment/ConversationAnnotationMarks.tsx` — L111 requestAnimationFrame·K2
- `packages/ui/src/settings-search/SettingsSearchTarget.tsx` — L19 setTimeout·K1
- `packages/ui/src/settings/AutomationsSection.tsx` — L785 setTimeout·K1, L801 setTimeout·K1
- `packages/ui/src/settings/ComputerUseSection.tsx` — L412 setTimeout·K1, L428 setTimeout·K1
- `packages/ui/src/settings/HookForm.tsx` — L324 setTimeout·K1
- `packages/ui/src/settings/McpSettingsSection.tsx` — L1079 setTimeout·K1
- `packages/ui/src/settings/ModelProviderSection.tsx` — L664 setTimeout·K1
- `packages/ui/src/settings/PluginStorePage.tsx` — L362 requestAnimationFrame·K2, L399 requestAnimationFrame·K2
- `packages/ui/src/settings/cuaPermissionRestartVerify.ts` — L23 setTimeout·K1
- `packages/ui/src/settings/model-provider-section/CodingPlanStatusMeta.tsx` — L111 setTimeout·K1
- `packages/ui/src/settings/model-provider-section/ProviderDetailFeedback.tsx` — L77 setTimeout·K1
- `packages/ui/src/settings/model-provider-section/useIdleTrigger.ts` — L32 setTimeout·K1
- `packages/ui/src/settings/model-provider-section/useModelConfigResolution.ts` — L64 setTimeout·K8
- `packages/ui/src/settings/saved-workflows/useSavedWorkflowsDirectoryWatch.ts` — L55 setTimeout·K1
- `packages/ui/src/side-pane-full-view/ConversationHost.tsx` — L306 requestAnimationFrame·K2
- `packages/ui/src/store/workspaceHookReviewStore.ts` — L166 setTimeout·K1
- `packages/ui/src/task-row-hover/TaskRowIdentityHoverCard.tsx` — L51 setTimeout·K1
- `packages/ui/src/terminal/TerminalSession.tsx` — L236 requestAnimationFrame·K2, L288 setTimeout·K1, L301 requestAnimationFrame·K2, L380 requestAnimationFrame·K2, L692 setTimeout·K1, L748 requestAnimationFrame·K2, L1027 setTimeout·K1, L1073 requestAnimationFrame·K2
- `packages/ui/src/terminal/terminalLinks.ts` — L42 for-loop·K6
- `packages/ui/src/v4/ConversationComposer.tsx` — L724 setTimeout·K1, L1113 setTimeout·K1, L1167 requestAnimationFrame·K2, L1336 requestAnimationFrame·K2, L1389 requestAnimationFrame·K2
- `packages/ui/src/v4/ConversationDraftEmptyState.tsx` — L102 setTimeout·K1
- `packages/ui/src/v4/ConversationDraftSuggestedPromptsContainer.tsx` — L444 setTimeout·K1
- `packages/ui/src/v4/ConversationRowView.tsx` — L302 setTimeout·K1, L1641 requestAnimationFrame·K2, L1643 requestAnimationFrame·K2
- `packages/ui/src/v4/ConversationSelectionTooltip.tsx` — L364 requestAnimationFrame·K2
- `packages/ui/src/v4/ConversationShareSelectionPanel.tsx` — L162 requestAnimationFrame·K2
- `packages/ui/src/v4/ConversationShareSuccessDock.tsx` — L32 setTimeout·K1
- `packages/ui/src/v4/ConversationTimeline.tsx` — L809 setTimeout·K1, L938 requestAnimationFrame·K2, L1263 requestAnimationFrame·K2, L1285 setTimeout·K1, L1573 requestAnimationFrame·K2, L1575 requestAnimationFrame·K2, L1719 requestAnimationFrame·K2, L1723 requestAnimationFrame·K2, L1774 requestAnimationFrame·K2, L1781 requestAnimationFrame·K2
- `packages/ui/src/v4/ConversationUserInputBody.tsx` — L75 requestAnimationFrame·K2
- `packages/ui/src/v4/SessionPane.tsx` — L1221 setTimeout·K1, L1458 setTimeout·K8, L1482 setTimeout·K8, L5901 requestAnimationFrame·K2, L5903 requestAnimationFrame·K2
- `packages/ui/src/v4/WorkbenchSplitDivider.tsx` — L105 requestAnimationFrame·K2
- `packages/ui/src/v4/composer/useComposerAttachments.ts` — L376 setTimeout·K1, L542 setTimeout·K1, L921 setTimeout·K1
- `packages/ui/src/v4/composer/useDraftRuntimeRebuildGate.ts` — L129 setTimeout·K1
- `packages/ui/src/v4/composer/useDraftSessionPrewarm.ts` — L299 setTimeout·K1, L364 setTimeout·K1
- `packages/ui/src/v4/conversationProjectionStore.ts` — L823 setTimeout·K1, L1285 setTimeout·K1, L1445 while-loop·K5, L1652 setTimeout·K1
- `packages/ui/src/v4/conversationTransportDelayE2E.ts` — L25 setTimeout·K8
- `packages/ui/src/v4/highspeed/HighSpeedDiffusionCanvas.tsx` — L201 requestAnimationFrame·K2, L249 requestAnimationFrame·K2, L255 setTimeout·K1, L257 requestAnimationFrame·K2
- `packages/ui/src/v4/sessionDataLayer.ts` — L152 setTimeout·K1
- `packages/ui/src/v4/sessionsIndexStore.ts` — L296 setTimeout·K1, L536 setTimeout·K1, L625 setTimeout·K1, L673 setTimeout·K1
- `packages/ui/src/v4/telemetry/useSessionOpenArmsTelemetry.ts` — L33 setTimeout·K1, L38 requestAnimationFrame·K2, L39 requestAnimationFrame·K2, L165 setTimeout·K1
- `packages/ui/src/v4/topicWireDecoder.ts` — L84 setTimeout·K1
- `packages/ui/src/v4/useAssistantPreviewCardsForRow.ts` — L132 setTimeout·K1
- `packages/ui/src/v4/useConversationTimelineFind.ts` — L354 requestAnimationFrame·K2, L472 requestAnimationFrame·K2, L501 setTimeout·K1
- `packages/ui/src/v4/useDraftSuggestedPluginActionPopover.ts` — L98 setTimeout·K1
- `packages/ui/src/v4/workspaceConnectionRegistry.ts` — L132 setTimeout·K1
- `packages/ui/src/workspace-file-search/fetchWorkspaceFileEntries.ts` — L7 setTimeout·K1, L24 setTimeout·K1
- `packages/ui/src/workspace-file-tree/WorkspaceFileTree.tsx` — L368 requestAnimationFrame·K2
- `packages/ui/src/workspace-file-tree/WorkspaceFileTreeStickyFolders.tsx` — L63 requestAnimationFrame·K2
- `packages/ui/src/workspace-file-tree/useWorkspaceFileTreeData.ts` — L43 setTimeout·K1, L572 setTimeout·K1

#### Surface: `web`

- `packages/web/src/auth/webAuthService.ts` — L292 setTimeout·K1
- `packages/web/src/auth/webRegionalOAuth.ts` — L29 setTimeout·K8, L178 setTimeout·K1
- `packages/web/src/main.tsx` — L1052 setTimeout·K1
- `packages/web/src/platform/saveBrowserFile.ts` — L12 setTimeout·K1, L27 while-loop·K5, L87 setTimeout·K1
- `packages/web/src/share-manage/ConversationShareManagePage.tsx` — L153 setTimeout·K1
- `packages/web/src/share-manage/mockConversationShareManageClient.ts` — L28 setTimeout·K1
- `packages/web/src/share/ConversationShareLandingPage.tsx` — L447 setTimeout·K1
- `packages/web/src/web-remote-control/adapters/payloadRequester.ts` — L89 setTimeout·K1
- `packages/web/src/web-remote-control/adapters/webRemoteControlHttpSignal.ts` — L13 setTimeout·K8
- `packages/web/src/web-remote-control/adapters/webRemoteControlTransport.ts` — L112 setTimeout·K1, L468 setTimeout·K1, L500 setTimeout·K1, L527 setTimeout·K1, L553 setTimeout·K1, L600 setTimeout·K1

---

## 3. State-machine census — implicit machines and the one explicit FSM

The scaffold assumed no FSM library and no FSM in the repo. Measured
correction: there is no FSM _library_ (no `xstate`/`robot3` in any
`package.json`), but there **is** one hand-rolled explicit FSM —
`packages/auth` — and it is the pattern donor for the W2 kernel. Everything
else below is an implicit machine: states exist as enums, string unions, or
scattered conditionals; transitions exist only as the code paths that
mutate them.

### 3.1 Provider auth lifecycle — EXPLICIT FSM (the pattern donor)

- Encoding: `packages/auth/src/state-machine.ts` — `AUTH_STATES`
  (`signed_out, signing_in, signed_in, refreshing, refresh_failed,
reauth_required, revoked, offline, rate_limited`), `AUTH_EVENTS` (13:
  `begin_sign_in, sign_in_succeeded, sign_in_failed, token_expiring,
refresh_succeeded, refresh_failed_transient,
refresh_failed_invalid_grant, revoke, network_lost, network_restored,
rate_limited, rate_limit_cleared, sign_out`), an explicit `TRANSITIONS`
  table ("anything not listed is an illegal transition"), `transition()`
  throwing on illegal transitions, per-state `AuthStateDescription`s.
- W4 target note: do not rewrite this machine; the W2 kernel generalises
  its shape (table + illegal-transition refusal + descriptions). W4's
  login-chain FSM (§3.2) sits _above_ it.

### 3.2 Provider login chain — implicit

- Encoding: `packages/auth/src/provider-login.ts` (791 lines) +
  per-provider flows `provider-login-{codex,cursor,devin,kilo,mistral,
muse,openrouter,snowflake,xai}.ts` + declarative rules in
  `provider-login-flows.ts` + OAuth machinery in `packages/auth/src/oauth/`
  (`device.ts`, `pkce.ts`, `loopback.ts`, `authorize.ts`, `token.ts`,
  `state.ts`, `http.ts`); the port/materializer at
  `apps/kanbanos-cli/packages/bootstrap/src/provider-login-port.ts`
  (949 lines; `ProviderLoginMaterializer`, `materializeLoginProvider`,
  `ProviderProbeTarget`).
- States as found: per-flow and implicit — credential entry, device-code
  pending (polled, §2: `oauth/device.ts:157`), authorization-code pending
  (polled: `oauth-interactive.ts:225`, `mcp.ts:216`), credential-entry
  retry (`provider-login-credential-entry.ts:174`), probe/validate,
  materialized (a `personal` provider appears in the registry), failed.
  The bridge-token sub-chain has the only written state list
  (`specs/muse-bridge.md`): `absent → supplied → validating → valid |
token_rejected | unreachable | timeout | unexpected_response`.
- W4 target note: one explicit login-chain FSM on the W2 kernel, flows as
  data; the device-code/authorization polls in §2's REPLACE table are its
  wait states.

### 3.3 Session lifecycle (v4 protocol) — implicit

- Encoding: `packages/shared/src/kanbanos-protocol-v4/snapshot.ts` —
  `sessionPhaseSchema` zod enum; transitions are conditionals across the
  CLI runtime and the sessions-index stores
  (`packages/ui/src/v4/sessionsIndexStore.ts` and CLI counterparts).
- States as found: `draft` (memory-only; visible in the sessions index;
  no row, not persisted, gone on CLI restart) → `prewarming` →
  `running` → `completedSuccess | completedInterrupted | error`
  (first input moves draft → prewarming/running, per the schema comment).
- W4 target note: explicit FSM; `draft`'s ephemerality must be a stated
  property of the machine, not a comment.

### 3.4 Session-control operations — implicit, continuum-shaped

- Encoding: `packages/session-control/src/contract/observation.ts` —
  `operationStatusSchema`; settled/wait logic in
  `src/domain/operation-outcome.ts` (`isOperationSettled`,
  `isWaitSatisfied`); feed discipline (epoch + strictly increasing
  revision, invalidation on gaps) in `src/CONTRACT.md`.
- States as found: `unknown, idle, accepted, queued, running, completed,
interrupted, failed, needs_attention`. Settled = `completed,
interrupted, failed, needs_attention`.
- W4 target note: this is the closest existing thing to a continuum
  record in the app. Alignment map for W2/W4: `accepted/queued ≈
proposed`, `running ≈ active`, `needs_attention ≈ gated`, settled
  states ≈ `landed` (with the operation receipt as evidence). The §2
  REPLACE sites `session-flow.ts:414` (IDLE_POLL) and
  `task-output.ts:271` (waitForTask) poll against exactly this machine —
  its wait feed is their event source.

### 3.5 Bridge link — implicit, split across three codebases

- KanbanOS side: `muse-bridge-port.ts` (§1.2) exposes a two-state surface
  (`connected` bool + `verifiedAt`) over the implicit machine; failure
  reasons are the transition labels.
- Listener side (substrate submodule `standby.py`): `unbound → greeted
(link.hello accepted) → live (link.sync + link.ping ~26 s cadence) →
dropped → redialling`; `BRIDGE_KILL_SWITCH` is a global refuse state.
- Muse side (bridge link manager): three-target rotation over
  `KBRIDGE_LINK_TARGETS` (Texas `baremetal-jxyc`, `vps`,
  `oves-mac-mini`), exactly one live link at a time.
- W4 target note: one explicit link FSM written against the _landed_
  endpoint behaviour; sequencing constraint R3 (§6) applies — the
  dual-harness bridge remainders land first.

### 3.6 Dispatch lifecycle (Session Provider) — explicit-in-code, outside the repo

- Encoding: `~/workspace/session-provider/src/muse_session_provider/provider.py`
  — a single `transition()` function mutates `{status, stage, version}`,
  emits `job.stage` per transition, and writes a receipt per invocation.
- States as found: `QUEUED` (stage `queued`) → `CLAIMED` (`claimed`) →
  `RUNNING` (`running`) ⇄ `WAITING_HITL` (stages `hitl`,
  `hitl-answered`) → terminal outcome (status = outcome upper-cased,
  stage `done`) or `CANCELLED` (`cancelled`); release path returns a
  dispatch to `QUEUED` with stage `released`. Version increments give
  optimistic concurrency under the single-writer gates (§1.1).
- W4 target note: this machine already _is_ continuum-shaped (recorded
  transitions, evidence receipts, a gated state that only the gate owner
  clears). W2's kernel interlocks with it; W4 mirrors its states in-app
  for the board/dispatch views instead of inventing a parallel vocabulary.

### 3.7 Board columns derived from session state — pure derivation

- Encoding: `packages/shared/src/board/deriveBoardColumns.ts` —
  `BOARD_COLUMN_IDS = [failed, blocked, running, done, backlog,
unclassified]`; `classifyBoardColumn()` priority
  failed > blocked > running > done > backlog over `SessionPhase` +
  `lastOutcome` + `pendingInteraction` + `hasBackgroundWork` /
  `hasCompactWork` + `goalStatus`; `deriveBoardColumns()` adds a stale
  overlay (in-flight and silent > 15 min, or disconnected). Spec:
  `specs/agentic-kanban-board.md`. UI: `packages/ui/src/board/`
  (`BoardPage.tsx`, `BoardMainView.tsx`, `TaskWindow.tsx`,
  `columnLabels.ts`).
- W4/W6 target note: the column vocabulary already maps onto continuum
  phases — `backlog ≈ proposed`, `running ≈ active`,
  `blocked ≈ gated/held`, `done ≈ landed`, `failed ≈ held-with-reason`.
  W6 makes phases first-class in the UI; it does not rename columns
  cosmetically and call it a continuum.

### 3.8 Connector lifecycle — implicit but contracted

- Encoding: `packages/connectors/src/CONTRACT.md` + `registry.ts`
  (`ConnectorRegistry.refresh()` probe rounds, `setEnabled`).
- States as found: `starting, ready, degraded, unavailable,
version_mismatch, disabled`. Health gates capabilities, never boot.
- W4/W5 target note: W5's Cosmo connector inherits this machine
  unchanged (§5).

### 3.9 Further machines found (W4 triage list)

- **Workflow runs:** `packages/shared/src/kanbanos-protocol-v4/workflow-runs.ts`
  (`WorkflowRunPhase {name, rounds}`, run states) driven by the CLI
  workflow scheduler loop (`apps/kanbanos-cli/packages/core/src/workflow/scheduler.ts`,
  §2 REPLACE) and `workflow-concurrency-governor.ts` — implicit run
  lifecycle; first W4 candidate after the named four.
- **Desktop scheduler / cron:** `packages/desktop/src/scheduler/index.ts`
  (poll tick, §2 REPLACE) + `packages/desktop/src/main/desktopCronScheduler.ts`;
  off-peak tasks in `packages/services/src/session/offPeakTaskService.ts`.
- **Session model transition:** `sessionModelTransitionSchema`
  (`packages/shared/src/kanbanos-protocol-v4/session-config.ts`,
  re-exported by `snapshot.ts`) — a named transition record already.
- **Worktree creation:** `ManagedWorktreeCreationPhase = creating |
starting-session | failed` (`packages/shared/src/git.ts:302`).
- **OAuth session:** `OAuthSessionState = signed-in | signed-out`
  (`packages/shared/src/oauth.ts:192`) — deliberately trivial; the real
  machine is §3.1.
- **Bot channel runtimes:** `packages/services/src/bots/` (channel
  connect/recover cycles; recovery timer §2 REPLACE at
  `botsService.ts:9983`).
- **Web remote-control connection:** states behind
  `packages/ui/src/hooks/useWebRemoteControlStatus.ts` (§2 EVENT) and the
  transports in `packages/shared/src/web-remote-relay/`,
  `packages/web/src/web-remote-control/`.

---

## 4. UI inventory — surfaces for the W6 redesign

File counts are `src` files (`.ts`/`.tsx`, excl. tests) at the census head.

| Surface                   | Entry                                |              Size | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------- | ------------------------------------ | ----------------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/ui`             | `packages/ui/src/App.tsx`            | 2183 files, 7 CSS | The product UI. Two generations in one package: the pre-v4 flat layer at `src/*.tsx` root and the `src/v4/` conversation surface (`SessionPane.tsx`, `ConversationTimeline.tsx`, `ConversationComposer.tsx`). Subsurfaces: `board/`, `settings/`, `project-sidebar/`, `app-shell/`, `components/ui/` (primitives), `components/ai-elements/`, `terminal/`, `workspace-file-tree/`, `onboarding/`, `quickpick/`, `resource-manager/`, `web-remote-control/`, `root/`, `hooks/`, `lib/`. |
| `packages/web`            | `packages/web/src/main.tsx`          |   69 files, 2 CSS | Browser host: platform stubs (e.g. Tailscale `unsupported`), `web-remote-control/`, `share/`, `auth/`. Plus `packages/web-share` (2 files) and `packages/share-ui` (1 file, 1 CSS).                                                                                                                                                                                                                                                                                                    |
| `packages/desktop`        | `packages/desktop/src/main/index.ts` |         441 files | Electron host: `main/`, `host/`, `renderer/` (`desktopPlatform.ts` etc.), `preload/`, `scheduler/`, `extension-host/`. Owns the window chrome the UI renders into (`DesktopWindowFrame.tsx`, `DesktopTopOverlay.tsx` live in `packages/ui`).                                                                                                                                                                                                                                           |
| `packages/design-runtime` | `src/pageRuntime.ts`                 |          10 files | Layout runtime (rAF-scheduled layout, §2).                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `packages/stream-animate` | `src/App.tsx`                        |   16 files, 1 CSS | Standalone stream-animation surface + server runners (`src/server/deepseekRunner.ts`).                                                                                                                                                                                                                                                                                                                                                                                                 |
| `apps/dev-docs`           | `src/App.tsx`                        |                 — | Developer docs app. Not product UI; W6 scope excludes it (its two intervals are counted in §2 for completeness).                                                                                                                                                                                                                                                                                                                                                                       |

Design law today: `DESIGN.md` (repo root) + tokens in
`packages/ui/src/styles.css`, including the mandatory `text-ui-*` type
scale. W6 rewrites the law and the tokens together; the census names the
old patterns to remove:

1. **Dual design generations.** The pre-v4 flat component layer
   (e.g. `src/BotsDialog.tsx`, `src/LexicalChatInput.tsx`,
   `src/PreviewPane.tsx`) coexists with `src/v4/`. W6 retires or absorbs
   the legacy layer surface by surface; no third generation beside two
   living ones.
2. **Vendor-named theme stratum.** `.theme-zai-light` (styles.css:634)
   and `.theme-zai-dark` (styles.css:800) override blocks layered over
   the fallback themes — to be replaced by the new design language's
   single token set (a stale `lane/zai-decoupling` branch shows this was
   already once in flight).
3. **Ambient/decorative canvas systems.** `components/ui/floating-particles.tsx`,
   `onboarding/OnboardingMeshBackground.tsx` (+ `onboardingLogoSweep.css`),
   `v4/highspeed/HighSpeedDiffusionCanvas.tsx`, `highspeed/highspeed-activation.css`,
   `highspeed/highspeed-share.css` — decorative canvases, each with its
   own rAF loop (§2).
4. **Wall-clock ticker rendering.** 17 `setNow(Date.now())` intervals
   across `packages/ui` (§2.3 EVENT table) — elapsed-time displays driven
   by per-component polling. W6 replaces them with the shared
   clock/continuum-driven rendering the W3 migration leaves behind.
5. **Phase pills.** `app-shell/WorkflowRunPhasePills.tsx` +
   `WorkflowRunPhaseList.tsx` render workflow phases as pills over
   ad-hoc state. W6 renders continuum phases (§3.7 map) as first-class
   objects.
6. **Board columns as colour buckets.** `board/columnLabels.ts` +
   the §3.7 derivation present lifecycle as column colours; W6
   re-expresses the board on continuum phases.
7. **Layout-compensation hacks.** `components/ui/menuLayoutShiftGuard.ts`
   (rAF/`setTimeout(16)` shift compensation), the double-rAF scroll
   corrections in `v4/ConversationTimeline.tsx` and
   `v4/SessionPane.tsx` — patterns the redesign removes by construction,
   not by adding more guards.
8. **Hand-rolled motion loops.** `components/ai-elements/chat-loading.tsx`,
   `components/ui/smooth-metric-value.tsx`, CLI TUI
   `app-motion.tsx` shimmer/spinner intervals — superseded by the W6
   motion system (and `motion-reduce` discipline already in DESIGN.md).

Removal is a W6 decision per pattern; this census names the patterns,
their files, and their loop census cross-references.

---

## 5. Cosmo surface mapping — what W5's connector exposes

### 5.1 The existing connector shape (measured in-repo)

- **Lock + submodule:** `connectors/connectors.lock.json` carries one
  entry per connector — `{id, displayName, submodulePath, url, license,
runtimes, checkoutMarker, codeCommands, commandDirs, pinnedSha,
runtimeMinimums, requiredPaths}` — mirrored by a git submodule under
  `connectors/<id>`. Current five: `core` (gsd-pstack,
  `5a1c401158cbef63bac3915ff0f09791839338d2`), `swarm`
  (`e46402b9972f0f85a5d6f477f64e3d3b93d3c85f`), `substrate`
  (`62fe0c7f0d4f2c9afdaeda603480ce1ecf49abf9`), `ultrathink`
  (`8e5cdc998d8b6d6cf050db1252cd47cdfd71f657`), `realm`
  (`b9ff3282c163a72d0275b321b01a914af748a2ae`). Pins must equal gitlinks
  (`scripts/check-connectors-lock.mjs`); submodule contents are never
  edited.
- **Adapter framework:** `packages/connectors` — `manifest.ts`
  (`parseConnectorLock`, `loadConnectorManifests`), `registry.ts`
  (`ConnectorRegistry`: all adapters required at construction, no
  unregister/replace, `removable: false`), `adapter.ts`, `contract.ts`,
  per-connector modules (e.g. `substrate-client.ts`,
  `swarm-supervision.ts`, `phoenix-host.ts`/`phoenix-supervisor.ts`).
  Manifests carry `defaultEnabled` + `userToggleable` (all five: true);
  `setEnabled(id, enabled, source)` (slash command, config, env, CLI
  flag) reports `toggle_applied` / `toggle_refused` /
  `unknown_connector_in_config`. States per §3.8. Slash commands
  aggregate as `<connector>:<name>` with collision precedence
  core > ultrathink > swarm > substrate > realm.
- **Boot wiring:** `apps/kanbanos-cli/packages/bootstrap/src/connectors-boot/`
  (probe rounds + the `scheduleNextRefresh` chain, §2) and the Settings
  toggle pattern (Settings sections per connector, e.g.
  `packages/ui/src/settings/ToolkitSettings.tsx`).

### 5.2 The Cosmo difference

Cosmo is not a commands-from-a-checkout connector. Its served surface is
the CosmoHost `/connector` endpoint — loopback-only on Texas
(`127.0.0.1:4000`), bearer token held server-side and never distributed,
reached through an SSH helper — serving a **105-tool roster**
(`~/workspace/custom-connectors/custom.cosmo/CONNECTOR.md`, the roster
source for this mapping; widened 32 → 105 served names on 2026-12-30).
W5's shape therefore: a lock entry + `connectors/cosmo` submodule pin of
`swcstudiospace/Cosmo` (descriptor/manifest provenance, like the other
five) **plus** a host-transport adapter in `packages/connectors` that
speaks to the served roster through the same boundary pattern (SSH to
the estate server; the token is read on the server and never enters the
app, a settings file, or a log). Registration, toggles, states, slash
aggregation, and boot wiring are identical to the five — including
`defaultEnabled`/`userToggleable` and the §3.8 state machine.

### 5.3 Family mapping (105 served tools)

**Expose read-first in W5 v1** (no host approval gate; render honestly,
including empty/degraded results):

- Gates: `qua_gates_run`, `qua_secret_scan`, `qua_supply_chain_check`
  (commands + a gates panel; `qua_gates_run` legitimately takes minutes).
- Desk reads: `lead_roster_status`, `lead_doctor`, `lead_brief`,
  `lead_receipt_check`, `lead_docs_search`, `lead_ownership_resolve`,
  `qua_contract_ack_status`, `omega_capacity`, `durable_status`,
  `cron_jobs_list`, `infra_db_health`.
- Ultrathink reads: `ult_status`, `ult_ship_assess`, `ult_sessions_list`,
  `ult_session_get`.
- LSP broker reads: `lsp_status`, `lsp_diagnostics`, `lsp_definition`,
  `lsp_references`, `lsp_hover`, `lsp_symbols`.
- Bounded compute reads: `ast_grep`, `mob_artifact_size_delta`,
  `mob_lint_baseline_diff`, `mob_entitlements_diff`,
  `mob_review_risk_check`, `substrate_solana_anchor_verify`
  (`ast_edit` and `substrate_solana_anchor_construct` are writes —
  second tranche, behind the in-app approval action below).
- Books reads: `book_title_get`, `book_asset_list`, `book_profile_list`,
  `book_preflight_get`, `book_order_get`, `book_status`,
  `book_render_personalised`, `book_render_catalogue` (paper mode:
  renders/proofs/plans only).
- Storefront reads: `store_candidate_list`, `store_candidate_get`,
  `store_margin_get`, `store_provenance_get`, `store_gate_check`,
  `store_compliance_check`, `store_listing_validate`, `store_tags_query`,
  `store_upsell_get`, `store_keepa_get`, `store_fees_estimate`,
  `store_status` (paper mode).
- AgentOS sensitive reads: `agentos_fs_list`, `agentos_fs_read`,
  `agentos_fs_stat` — sensitive-read class: expose, but behind the
  connector's own sensitive-read disclosure, mirroring the host's
  classification.
- Web sensitive reads: `web_fetch`, `web_extract` (`web_search` refuses
  host-side until a provider is configured — surface as degraded, never
  fake results).
- Skills/compute: `skill_read` (sha256-verified against the manifest),
  `forge_run` (artefacts stay shadow/quarantined; the connector must
  present them as such).
- **`dispatch`** — the bounded action (in-flight bound 3,
  idempotency-deduplicated, store-and-forward through the Session
  Provider seam, §1/§3.6): expose as a command with its stage stream,
  not as a chat surface.

**Approval-gated — the gate stays host-side.** These 26 tools refuse
unless the call args carry `approved: true` asserted by the operator
after owner approval: `lead_event_emit`, `lead_intake_next`,
`lead_intake_ack`, `lead_graph_register`, `lead_graph_state`,
`lead_bus_start`, `sys_cache`, `sys_contract_propose`,
`qua_receipt_approve`, `qua_contract_ack`, `cron_job_create`,
`cron_job_remove`, `ult_track_complete`, `ult_session_mark`,
`substrate_graph_claim`, `substrate_graph_release`,
`substrate_graph_complete`, `checkpoint`, `book_fulfil_submit`,
`store_listing_submit`, `agentos_fs_write`, `agentos_fs_move`,
`agentos_fs_remove`, `agentos_exec`, `mcp_call`, `dap_stop`. W5 rule:
the connector never pre-asserts `approved: true`; each such call is
preceded by an explicit in-app approval action for that call, and a
host refusal renders as the connector's degraded state with the
host's reason. Paper-mode refusals (`book_fulfil_submit`,
`store_listing_submit` refuse naming owner Decisions) render the same
way — never retried around.

**Never expose:** `omega_command` and `qua_greptile_review` — refused by
standing owner rulings, not on the served roster; the connector does not
reimplement them. The 38 archived Python-host names the Muse-side
helper also presents (e.g. `swarm_status`, `lead_memory_recall`) refuse
cleanly as archived — W5 does not surface them at all.

**Remaining 18 served tools — deferred, not exposed in W5 v1:** the
accounting above names 87 of the 105 served tools (58 read-first +
26 approval-gated + `ast_edit`/`substrate_solana_anchor_construct`
second-tranche writes + degraded `web_search`). The other 18 names on
the `CONNECTOR.md` roster (§5.2) with no family listing above are
dispositioned **deferred**: no command, panel, or other surface in W5
v1, deadline-free. The connector allowlists only the tools named in
this section and fails closed on any other served name (no generic
proxy-through); before exposing any deferred tool, W5 must re-derive
the roster diff from `CONNECTOR.md`, enumerate the 18 names, and
assign each an explicit expose/gated/never-expose disposition in its
PR. (The two never-expose names and the 38 archived names above are
not on the served roster and do not count toward the 105.)

**Degraded mapping:** host unreachable / token file absent (the surface
answers 404 by design) / 401 → connector `unavailable` or `degraded`
with the reason, per §3.8 semantics; `omega_capacity` reporting plans
`allowlisted: false` is a configuration fact to display, not a connector
failure.

---

## 6. Sequencing record — dual-harness in-flight state and ordering rules

### 6.1 Dual-harness programme state (as recorded at census time)

Source: `~/workspace/programmes/kanbanos-dual-harness.state.json`,
heartbeat verified 2026-12-30T08:18:57+11:00 (Space task 65, parent
`goal_96269d27310e`). Status: **RUNNING — 4 of 7 waves ticked.**

- W1 Census + ownership — completed. W2 Plugin contract v1 — completed.
- W3 Realm plugin (graduate `@kanbanos/realm-client`, live transport
  proof, close UR-8) — brief authored
  (`briefs/wave3-realm-plugin-brief.md`, 75,940 bytes); **build executes
  in Omp**; ticks only when the build lands and is verified.
- W4 Core + Ultrathink plugins — pending (Omp build). W5 Substrate +
  Swarm plugins — pending (Omp build).
- W6 Peer bridge — Muse-side half built + proven 2026-12-21 (bridge
  service live; §8 KanbanOS-side remainder closed 2026-12-22, §1.1);
  forced-drop and kill-switch drills remain as separate coordinated
  steps.
- W7 Session-provider adapter + single-writer enforcement — Muse-side
  half built + proven 2026-12-21 (§1.1); KanbanOS-side remainders (the
  in-app plugin, CoWork acceptance, divergence drill) ride the Omp
  builds (§1.2).
- Execution model: KanbanOS-side waves are Omp builds on the VPS from
  Claude-authored briefs; no Muse session owns the remaining waves.
  Bridge service `harness-kanbanos-bridge.service` verified
  active/running at the 08:18 heartbeat and again at this census.

Collision surfaces with this programme: `connectors/`,
`packages/realm-client`, the bridge service/endpoint, `packages/ui`.

### 6.2 Live branches and open PRs at execution time (measured)

- **Open PRs: exactly one.** PR **#93** — `chore/bump-connectors`,
  "chore(connectors): bump pinned connector submodules", updated
  2026-12-28T16:02:04Z, 1 commit ahead of main. It touches the
  `connectors/` pins — W5's surface.
- **Collision-surface branches are quiet.** Unmerged-commit counts vs
  main: `lane/realm-plugin` 0 ahead (last commit 2026-12-20),
  `lane/realm-client` 0 (2026-12-17), `lane/connectors` 0 (2026-12-16),
  `lane/ui-clean` 0 (2026-12-24), `lane/muse-bridge-ui` 0 (2026-12-20),
  `lane/embed-standby-pointer-20261223` 0 (2026-12-22).
- **`feat/graph-phase-continuum` is an empty placeholder:** 0 commits
  ahead of main, last commit 2026-12-23. No continuum work exists on it;
  W2 must not treat it as a base or assume prior art there.
- **Stale unmerged branches — reference only, never bases:**
  `lane/q1-baseline` (201 ahead, 2026-12-25), `lane/provider-ui-local`
  (64 ahead, 2026-12-24), `lane/v2-next-slice` (55 ahead, 2026-12-24),
  `lane/bridge-53033` (25 ahead, 2026-12-24), `lane/h1-evidence`
  (14 ahead, 2026-12-24), `lane/phoenix-build` (8 ahead, 2026-12-25),
  `lane/v2-runtime-wiring` (4 ahead, 2026-12-28), `ci/reliability`
  (3 ahead, 2026-12-24), `claude/project-thread-0lzelj` (11 ahead,
  2026-12-24).
- **Recently merged:** #143 `pr/v2-closeout` (2026-12-29T13:55:04Z —
  the census head), #142 `pr/v2-gap-closure` (2026-12-29), #141
  `pr/v2-provider-board-gaps` (2026-12-28). Main is quiet at census
  time; the Omp-side dual-harness W3 build has **not** landed any
  branch or PR yet — the collision risk is future landings, which is
  what the rules below govern.

### 6.3 Ordering rules binding W2–W7

- **R1 — Sweep before building.** Every lane re-checks open PRs and
  unmerged branches on its own surfaces at start and records what it
  found in its PR (this section is W1's instance). A lane that finds a
  live Omp-side PR on its surface stops and re-sequences; there are no
  parallel edits to `connectors/`, `packages/realm-client`, the bridge
  service/endpoint, or `packages/ui`.
- **R2 — W5 orders against dual-harness W4/W5 and PR #93.** PR #93
  (connector pin bump) lands or closes before W5 touches
  `connectors/connectors.lock.json`. W5's `packages/connectors` adapter
  work proceeds only while no live dual-harness PR touches
  `packages/connectors`; if dual-harness W4/W5 land first, W5 builds on
  their landed shape.
- **R3 — W4's bridge-link FSM waits for the bridge remainders.** The
  link FSM (§3.5) is written against landed endpoint behaviour: the
  dual-harness W6/W7 KanbanOS-side remainders (endpoint/client
  completion, forced-drop + kill-switch drills) land, or are formally
  recorded as still-open with the FSM written against the §1.2
  in-repo port + submodule listener as they stand.
- **R4 — W6 rebases per PR from a recorded baseline.** `packages/ui` is
  the highest-collision surface (dual-harness W3's realm plugin also
  lands UI). W6 records its starting main HEAD in its first PR and
  rebases each subsequent PR; a fresh branch/PR sweep (R1) precedes
  W6's first PR.
- **R5 — W2 goes first; W3 follows the census order.** W2 (continuum
  core + FSM kernel) touches no collision surface (new modules) and is
  unblocked now. W3 converts §2's REPLACE table in dependency order —
  login-chain and session waits first, because W4's FSMs consume them.
- **R6 — No lane uses a stale branch as a base.** All lanes branch from
  main in `/data` scratch clones and reconcile the canonical checkout
  the same run (this census's own PR is the first instance).

---

## Appendix — method, detector rules, exclusions

- Loop detector: regex scan for `setInterval(`, `setTimeout(`,
  `requestAnimationFrame(`, `while (`, `for (;;` over the §0 scope.
  Raw hits: 1,335. A `while`/`for` site was retained as a census site
  only if it is a polling/repeat construct: infinite or until-stopped
  condition, an await+delay body, or a retry/poll symbol or condition —
  398 ordinary-iteration `while` sites (collection walks, parser scans
  with bounded conditions) were excluded by that rule and are not
  listed. All 61 `for (;;)` sites were retained and body-classified.
- `setTimeout` chain detection: the callback context (12 lines)
  re-schedules the same construct or re-invokes the enclosing symbol —
  100 raw chain flags, hand-reviewed down to the 13 true self-rescheduling
  polls in the REPLACE/EVENT tables; the rest are deadline guards and
  sleep helpers (KEEP K8). One detector false positive was a comment
  (`executors.ts:55`) — classified REMOVE, §2.4.
- Enclosing symbols were extracted mechanically (nearest preceding
  function/const/method declaration within 60 lines); a symbol shown as
  `if`/`for`/`while` means the site sits in a bare block, and the file:line
  is the precise locator.
- Classifications: rule-based first pass, then hand-judged overrides for
  every REPLACE/EVENT verdict and for the KEEP families whose reason
  differs from their construct default. KEEP reasons are given as codes
  (§2.5) to keep 845 sites auditable without 845 sentences.
- Session Provider evidence was read from the deployed adapter's own
  artefacts (`~/workspace/session-provider/contracts/`,
  `~/workspace/harness/kanbanos-bridge/`) and a live descriptor call at
  census time; the in-repo absence claim (§1.2) is a grep over
  `packages/`, `apps/`, `connectors/`, `specs/` at the census head.
- Cosmo roster source: `~/workspace/custom-connectors/custom.cosmo/CONNECTOR.md`
  (105 served tools, 26 approval-required, 2 refused names) as of
  2026-12-30.
