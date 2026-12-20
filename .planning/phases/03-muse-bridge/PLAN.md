# Phase 03 — Muse AI bridge token connection UI · plan

1. **Spec** — `specs/muse-bridge.md`: product rules, verification contract, Tailscale states, wire protocol, security, mobile behavior.
2. **Shared contract** — `tailscale.ts` (status schema + peer env), `kanbanos-protocol/muse-bridge.ts` (wire schemas), `kanbanos-protocol/toolkit.ts` + `index.ts` (methods + contracts + schemas export), `test-ids.ts`, `platform.ts` (`getTailscaleStatus?`), `channels.ts` (IPC channel + spec), client globals.
3. **CLI port + protocol** — `bootstrap/src/muse-bridge-port.ts`, `bootstrap/src/kanbanos-protocol/muse-bridge.ts`, wiring in `server-types.ts`, `server.ts`, `kanbanos-protocol-entrypoint.ts` (materialize hook), `services` agent interface + implementation.
4. **Desktop probe** — `packages/desktop/src/main/tailscaleStatus.ts` (`parseTailscaleStatus` + `probeTailscaleStatus`), IPC handler in `desktopMainIpcPlatform.ts`, preload bridge, renderer platform, web platform unsupported stub.
5. **UI** — `packages/ui/src/settings/MuseAiBridgeSection.tsx`; Settings section registration (`settingsNavigation.ts`, `settingsPageConfig.ts`, `SettingsPage.tsx`); onboarding mount in `ProviderOnboardingForm.tsx`; i18n `museBridge.*` + `settings.museAiTitle` (en-US, zh-CN).
6. **Tests** — `packages/shared/test/museBridgeProtocol.test.ts`, `packages/desktop/test/tailscaleStatus.test.ts` (added to engineering manifest), `apps/kanbanos-cli/packages/bootstrap/tests/muse-bridge-port.test.ts`.
7. **Tracking** — Linear issue/sub-issues for the phase; Notion intended payload recorded (workspace restricted).
8. **Ship** — branch `lane/muse-bridge-ui`, PR, all CI green, merge (skip Muse review gate per owner ruling).

## Verification

- `pnpm exec vitest run --project engineering packages/shared/test/museBridgeProtocol.test.ts packages/desktop/test/tailscaleStatus.test.ts`
- `pnpm exec vitest run apps/kanbanos-cli/packages/bootstrap/tests/muse-bridge-port.test.ts` (CLI workspace)
- `pnpm typecheck`, `pnpm lint`, `oxfmt --check` on changed files, `pnpm architecture:check --changed`
- PR CI: legacy-names, typecheck, lint, architecture (required) + connectors
