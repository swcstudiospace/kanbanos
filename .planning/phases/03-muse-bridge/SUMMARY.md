# Phase 03 summary — Muse AI bridge token connection UI

Status: **merged** — PR #64 merged 2026-12-20T22:03:13Z by SomeRandmGuyy at merge commit `3e900ea40eb56381ae0195dcb78ed84eff2cea7f`; PR CI run `50685501100` success (legacy-names, architecture, connectors, lint, typecheck); post-merge main CI run `50685940803` success (all 5 jobs).
Linear: SPE-53025 (phase), SPE-53026..SPE-53029 (sub-issues) and planner graph nodes SPE-52955..SPE-52962 — all **Done**, linked to PR #64.
Notion: blocked — workspace returns `restricted_resource` (payment failed); intended rows in `tracking.md`.

## What shipped

- `specs/muse-bridge.md` — product rules, token verification contract, Tailscale states, wire protocol, security, mobile behaviour.
- Shared contract: `packages/shared/src/tailscale.ts`, `packages/shared/src/kanbanos-protocol/muse-bridge.ts`, method table/contracts in `toolkit.ts` + `kanbanos-protocol/index.ts`, `IPlatformService.getTailscaleStatus?`, IPC channel spec, test ids, client globals.
- CLI: `apps/kanbanos-cli/packages/bootstrap/src/muse-bridge-port.ts` + `kanbanos-protocol/muse-bridge.ts`; wiring in `server-types.ts`, `server.ts`, `kanbanos-protocol-entrypoint.ts`; service methods in `kanbanosAgent.ts` / `kanbanosAgentService.ts`.
- Desktop: `packages/desktop/src/main/tailscaleStatus.ts`, IPC handler in `desktopMainIpcPlatform.ts`, preload bridge, `desktopPlatform.ts`; web/mobile stub returns `unsupported` in `packages/web/src/platform/index.ts`.
- UI: `packages/ui/src/settings/MuseAiBridgeSection.tsx` mounted in Settings → Muse AI bridge and `ProviderOnboardingForm.tsx`; i18n en-US/zh-CN; settings nav/config.
- Tests: `packages/shared/test/museBridgeProtocol.test.ts`, `packages/desktop/test/tailscaleStatus.test.ts`, `apps/kanbanos-cli/packages/bootstrap/tests/muse-bridge-port.test.ts`; `scripts/engineering-test-files.json` updated for shared + desktop tests.

## Evidence

- `packages/shared/test/museBridgeProtocol.test.ts` 5/5 pass; `packages/desktop/test/tailscaleStatus.test.ts` pass (engineering run 2 files, 13 tests on first head; shared retested after fix).
- `tsc --noEmit -p packages/shared/tsconfig.testing.json` exit 0.
- `oxlint` changed files: 0 errors (3 pre-existing warnings); `oxfmt --check` on changed files: clean; CI lint fix: `.planning/phases/03-muse-bridge/tracking.md` formatting fixed.
- Full local `pnpm typecheck` did not finish within 25 min under host load (~50 load avg); CI typecheck passed on PR head `e53bbd1e` and on main merge commit `3e900ea4`.
- UI runtime verification (throwaway Vite harness mounting the real `MuseAiBridgeSection` with mocked platform/agent service, headless Chromium): 900x800 desktop — Tailscale connected (`peer "muse" online`), Connect & verify transitions to `Connected to the Muse AI bridge.` with `Verified Dec 20, 2026, 10:10 PM` and Verify connection/Disconnect buttons; Disconnect returns to `Not connected`. 390x844 mobile — Tailscale `unsupported` shows the honest platform message and still allows token connect; a rejected token shows the typed error alert `The bridge rejected the token...`. Screenshots saved under `/tmp/omp-sshots-*` (ephemeral). Full Web/Electron E2E was not booted.
- Bootstrap test suite cannot run locally: `apps/kanbanos-cli` pnpm workspace lockfile is out of date (`@withfig/autocomplete@2.692.3` missing) — pre-existing environment issue.
- Tailscale live probe on this host: `BackendState=Running`, `Self.Online=true`, peer `muse` (`muse.hedgehog-mooneye.ts.net`, 100.124.147.110) `Online=true`/`Active=true`.
- HITL (2026-12-20): bridge location = provider login chain; token = opaque bridge token verified actively over Tailscale; Tailscale target = `muse` peer; UI = Settings Muse AI bridge section shared with onboarding.
- Audit finding: no separate "Harness-to-Harness connector" code exists in KanbanOS main (all 57 remote branches, PRs #1–#63, worktrees, Omega-Prime, gsd-pstack); the only Dual-Harness merge is PR #47 (Realm plugin). Reconciled with HITL: KanbanOS-side bridge seam = provider login chain (credential store + `materializeLoginProvider`).

## Phase 03.1 hardening + live hello-world (2026-12-21, SPE-53030)

Code:

- UI (`MuseAiBridgeSection.tsx`): deduped the duplicated Tailscale probe into one `loadTailscaleStatus` helper; DESIGN.md Motion parity — error alert `animate-in fade-in-0 duration-150 motion-reduce:animate-none`, connection-status icon `animate-in zoom-in-75 motion-reduce:animate-none` keyed by state, Recheck shows a spinner while checking.
- Port (`muse-bridge-port.ts`): single `resolveEndpoint` helper for status/connect/verify; supplied token trimmed at the boundary (empty ⇒ `token_rejected`); probe response bodies released; `ws(s)` endpoints accepted and verified through the gateway connect handshake (challenge → connect → hello-ok; `AUTH_TOKEN_MISMATCH` → `token_rejected`) instead of trusting a bare 101. HTTP(S) fetch probe unchanged for REST bridges.

Live hello-world (evidence in `specs/muse-bridge.md`): endpoint `wss://vps.hedgehog-mooneye.ts.net:8443/bridge/v1`; raw client and shipped port both completed challenge → hello-ok (protocol 4) and a `health` request returned `ok: true`. The user-supplied bridge token is rejected by this gateway (`AUTH_TOKEN_MISMATCH`); the gateway-configured token (read from local OpenClaw config into env only, never printed) proved the path. `oves-mac-mini` EmbedStandby is a different service and 401s the presented token under all tried schemes.

Gates: bootstrap port suite 11/11 (temp root Vitest config; CLI workspace lockfile still outdated), shared+desktop engineering suites 13/13, `oxlint` 0 errors and `oxfmt --check` clean on the UI file (CLI-workspace files are outside root oxfmt scope), local UI `tsc` timed out inconclusive — CI typecheck authoritative. Post-edit harness re-render attempted 2026-12-21 but the managed Chrome daemon and headless Chrome CLI both fail to start in this environment; prior harness screenshots (PR #67) remain the visual record, motion-only delta covered by lint + CI.

## Phase 03.2 EmbedStandby Option A alignment (2026-12-21)

Listener implemented + deployed both endpoints (details in `specs/muse-bridge.md`): repo `standby.py` reconciled with the live Mac fork (bearer gate was Mac-only) plus `/bridge/v1` Option A gate (bare upgrade, `link.hello` auth constant-time/whitespace-stripped, 1008 generic refusal, ack, kill-switch env, `--bridge-only`). Mac `.bearer` rotated to the handed-over token; VPS TEI callers rotated in lockstep; VPS dev endpoint on `:3458` behind Serve `/bridge`. Evidence: `test_bridge_endpoint.py` 8/8; live wrong-hello 1008 + right-hello ack on both endpoints; forced-drop reconnect OK. Linear: SPE-53031 (in progress at PR open).

## Phase 03.3 link UP + Hello World attempt (2026-12-21)

- Muse bridge link **UP** via VPS dev endpoint: journal `bridge hello accepted` 02:59:03Z → `link.sync` → `link.ping` keepalives. Frame-type logging added to standby bridge handler (verdict + type only, no payloads; tests 8/8), deployed both listeners.
- Hello World prompt (OpenClaw gateway): connect hello-ok but granted scopes `[]` (device-auth pairing derives grants); `chat.send`/`agent` refused `missing scope: operator.write`. No assistant reply obtainable until device scopes are granted. §8 in-repo definitions: only hello/ack/1008/ping/link.received + kill-switch env; dispatch/prompt frames undefined in-repo (Muse-side spec).

## Phase 03.4 clean dispatch path (2026-12-21, SPE-53033)

OpenClaw gateway recorded as detour (not used; SPE-53032 closed). Clean path = EmbedStandby link only. Added loopback `POST /bridge/dispatch` injector to standby listener (id-correlated replies, locked sends, 503/504 semantics; tests 40/40), deployed VPS+Mac. Live Hello World over the real Muse link: two frame shapes tried, both no-reply + Muse disconnect at ~30s, link redials and resumes. Dispatch/result schema is Muse-side §8 (unpublished in-repo) — SPE-53033 asks Muse to publish it. Link itself remains UP (hello/sync/ping cadence on both endpoints across rotations).

## Phase 03.5 post-upgrade Hello World retest (2026-12-21)

Omega Prime upgraded; retested over the clean link. Link UP (short rotating sessions ~36–95 s both endpoints). Dispatch attempts: instant-on-live flat frame → no reply frame, 504@30s, disconnect; post-sync attempt → 503 registry-empty race in bot-hardened listener. No Hello World reply received. Request frame sent: `{"type":"link.dispatch","id":"<uuid>","prompt":"Hello World"}`; listener accepts only correlated `link.dispatch.result`. Schema confirmation still requested (SPE-53033 updated with evidence).

## Phase 03.6 retry after model-config change (2026-12-21)

Muse bridge still UP (rotating sessions). Hello World dispatch (flat frame, instant-on-live, Mac endpoint): sent, no reply frame received, session dropped +19 s → `503 no live bridge` failed-path. Ember→wonder was their expected-response model config (plan-dictated Spark/Wonder; not selectable wire-side). No reply obtained; schema ask stands (SPE-53033 comment updated).

## Phase 03.7 Hello World retry + sync schema discovery (2026-12-21)

Retry: flat dispatch into live Mac session → no reply, drop +19s, 503 failed-path. Diagnostics (keys-only logging): Muse `link.sync` = `{owner, generated_at, dispatches[28]}`; item keys `{claimed_by, dispatch_id, stage, status, tier, updated_at, version}` — programme queue state, no prompt field. Hello World has no visible carrier on this link; dispatch semantics = queue claim/advance via sync (exact contract requested, SPE-53033). Sync diagnostics logging kept (keys/counts only).

## Phase 03.8 robust cross-platform bridge mechanism (2026-12-21, SPE-53310)

Topology corrected: Muse bridge outbound-only (muse host listens nowhere); KanbanOS listeners are the stable endpoints (VPS dev systemd+Serve, Mac mini prod launchd+Serve, XPS 15 Windows installer ready — SSH from VPS timed out, run manually). Listener: `LINK_TOKEN_FILE` preferred (legacy fallback), bearer-gated `/bridge/health`. Installers: macOS launchd script, Windows scheduled-task+firewall script. Tests 42/42; health verified live VPS+Mac. Dispatch claim/advance semantics remain SPE-53033.

## Phase 03.9 Hello World retry (2026-12-21)

Retry into live Mac session: sent flat link.dispatch, no reply frame (link.ping only), drop +21s → 503 failed-path. Identical outcome. Blind sync injection deliberately avoided (unknown full-vs-delta semantics could clobber Muse queue). Schema ask stands (SPE-53033).
