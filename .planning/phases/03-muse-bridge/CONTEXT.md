# Phase 03 — Muse AI bridge token connection UI

## Request

2026-12-20 (owner): ensure KanbanOS has the UI to accept the token for the Muse AI bridge that was built between Omega Prime (in the Muse AI application's Space) and KanbanOS. Earlier framing: "this is specifically a Muse AI provider … we built the Harness-to-Harness connector and merged it … is it structured properly as a Provider?" Clarified: "Not Muse Code. We just built a bridge." / "we built the bridge into Omega Prime in our Muse AI application's Space. We built the other half of the bridge into the KanbanOS application. I just wanted to ensure we have UI to accept the token."

## HITL answers (ask, 2026-12-20)

- **bridge_location → provider_login_chain**: the KanbanOS-side bridge is the provider login chain (PRs #51–#59): shared credential store (`createSharedKanbanOSCredentialStore`) + `materializeLoginProvider`; verify/polish token acceptance there.
- **token_kind → bridge_token_verify**: paste the opaque Muse AI bridge token; verify with an active call to the bridge endpoint over Tailscale.
- **tailscale_target → muse_peer**: tailnet status + reachability/online of the `muse` peer (100.124.147.110) / configured bridge host.
- **ui_surface → settings_muse_section**: Settings → new "Muse AI" bridge section (shared component also reachable from onboarding) — masked token input, Tailscale status, Connect/Verify, live status, Disconnect.

## Discovery evidence (read-only, 2026-12-20, main d121e594 → 37864490)

- **No separate Harness-to-Harness connector code exists in KanbanOS main.** Searched all 57 remote branches, merged PRs #1–#60, all worktrees, Omega-Prime (main 861e2bf7) and gsd-pstack. The only Dual-Harness merge is PR #47 (`@kanbanos/realm-client` plugin contract, Wave 3). Reconciled via HITL: the KanbanOS-side bridge seam is the provider login chain (credential store + materialization) plus the protocol/UI stack built in PRs #51–#60.
- **Existing token UIs:** `ProviderLoginSection`/`ProviderLoginForm` (device-code/oauth-code only), `ProviderOnboardingForm`/`LoginApiKeyForm` (api-key templates), remote-connection "Token (optional)" (server kind). None accepted an opaque bridge token with active verification; no Tailscale probe existed anywhere in the repo.
- **Tailscale on this host:** `BackendState=Running`, Self online, peer `muse` (`muse.hedgehog-mooneye.ts.net`, `100.124.147.110`) Online/Active. No bridge URL configured in the environment; no conventional HTTP ports answered on the `muse` peer at probe time.
- **CI/protection:** required checks `legacy-names`, `typecheck`, `lint`, `architecture`; no Muse Code Actions workflow or check exists in `.github/workflows` (only CI + connector-bump). Owner ruling 2026-12-20: merge on all CI green, no review gate.
- **Linear reachable; Notion unavailable:** Notion search returns `restricted_resource` (workspace payment failed). Intended Notion programming is recorded in `tracking.md` for replay when access returns.
- **Engineering test manifest** (`scripts/engineering-test-files.json`) is the only discovery root for `pnpm test:engineering`; new shared/desktop tests must be listed there.

## Decisions

1. New dedicated protocol family `museBridge/status|connect|verify|disconnect` (`packages/shared/src/kanbanos-protocol/muse-bridge.ts`, method table in `kanbanos-protocol/index.ts`, dispatch in `kanbanos-protocol/server.ts`). Secret only in `connect` params; results/status strict and token-free.
2. CLI port `apps/kanbanos-cli/packages/bootstrap/src/muse-bridge-port.ts`: shared credential store keys `muse-bridge:token`, `muse-bridge:endpoint`, `muse-bridge:verified_at`; endpoint resolution request → stored → `KANBANOS_MUSE_BRIDGE_URL`; active `GET` with `Authorization: Bearer` + 10 s timeout; failure taxonomy `token_rejected | unreachable | timeout | not_configured | not_connected | invalid_endpoint | unexpected_response`. Successful connect calls `materializeLoginProvider` for `muse` templates (same seam as the provider login chain); absence of a template is a no-op.
3. Tailscale probe: `IPlatformService.getTailscaleStatus?()` (optional, absent = unsupported). Desktop main runs fixed `tailscale status --json` (5 s timeout, output cap, no shell) and maps to `connected | peer_offline | peer_not_found | starting | not_authorized | tailnet_down | not_installed | daemon_down | unsupported | error`. Peer defaults to `muse`, env `KANBANOS_MUSE_TAILSCALE_PEER`. Web/mobile returns `unsupported` (non-blocking, honest).
4. Shared UI `packages/ui/src/settings/MuseAiBridgeSection.tsx` mounted as a Settings section (`museAi`, group basics) and inside `ProviderOnboardingForm`. Reuses Input/Button/Alert/lucide/ useServices/usePlatform/useKanbanOSIntl; i18n keys `museBridge.*` (en-US, zh-CN) and `settings.museAiTitle`.
5. Spec written first: `specs/muse-bridge.md`.

## Assumptions and limits

- The Omega Prime bridge is assumed to accept `GET <bridge-url>` with `Authorization: Bearer <token>` and return 2xx for a valid token (documented contract in `specs/muse-bridge.md`; endpoint is configurable via UI field or `KANBANOS_MUSE_BRIDGE_URL`).
- Token-pool usage/quota reporting is not implemented because no usage contract for the bridge was available in the repo; the connection surface and verification path are complete.
- Runtime UI verification in a running desktop/web shell was not available in this environment; verification uses typecheck, lint/format, architecture checks and engineering tests.
