# Phase 03 tracking

## Linear (created 2026-12-20, team SPE)

- **Phase issue:** SPE-53025 — GSD Phase 03 — Muse AI bridge token connection UI (v2.0 / Dual-Harness)
  - SPE-53026 — Phase 03.1 — museBridge protocol + CLI port (active token verification)
  - SPE-53027 — Phase 03.2 — Desktop Tailscale probe (muse peer) + web/mobile honest unsupported
  - SPE-53028 — Phase 03.3 — Muse AI bridge Settings section + onboarding mount
  - SPE-53029 — Phase 03.4 — Spec, tests, planning write-back and green-CI PR merge
- Planner graph `ut-4efc0d20d4-51e21b7a` node/sub issues remain in Backlog (`SPE-52955`…`SPE-53024`); the phase issues above are the execution record.

## Phase 03.1 follow-up (2026-12-21)

- **SPE-53030** — Phase 03.1 hardening (motion parity, endpoint dedup, WSS probe) + hello-world evidence. In Progress; PR link added on open. Live endpoint `wss://vps.hedgehog-mooneye.ts.net:8443/bridge/v1` verified end-to-end (hello-ok + health ok); user-supplied token rejected `AUTH_TOKEN_MISMATCH` by the gateway.

## Phase 03.2 follow-up (2026-12-21)

- **SPE-53031** — EmbedStandby Option A alignment (listener gate + VPS dev endpoint + token rotation). Live-verified both endpoints; PR link added on open. Muse-side §8 joint acceptance pending their run.

## Notion (blocked — still unpaid at completion)

Notion workspace returns `restricted_resource` ("Access to this workspace is limited because a payment failed"). Intended mirror rows (idempotency key `gsd://kanbanos/v2.0/03-muse-bridge/<step>`) could not be written; retry when access is restored:

| key                                          | title                                         | Linear    | back-reference |
| -------------------------------------------- | --------------------------------------------- | --------- | -------------- |
| gsd://kanbanos/v2.0/03-muse-bridge/phase     | Phase 03 — Muse AI bridge token connection UI | SPE-53025 | PR link        |
| gsd://kanbanos/v2.0/03-muse-bridge/protocol  | Muse bridge protocol + CLI port               | SPE-53026 | PR link        |
| gsd://kanbanos/v2.0/03-muse-bridge/tailscale | Desktop Tailscale probe (muse peer)           | SPE-53027 | PR link        |
| gsd://kanbanos/v2.0/03-muse-bridge/ui        | Muse AI bridge Settings + onboarding UI       | SPE-53028 | PR link        |
| gsd://kanbanos/v2.0/03-muse-bridge/verify    | Tests, spec, PR CI + merge                    | SPE-53029 | PR link        |
