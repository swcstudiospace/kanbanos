# Muse AI bridge UI screenshots (2026-12-20)

Rendered from the real `packages/ui/src/settings/MuseAiBridgeSection.tsx` through a throwaway Vite harness with mocked platform/agent service, captured in headless Chromium. These are harness renders, not a full Web/Electron app boot.

| File                                                                                                 | State                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| [01-desktop-tailscale-connected-disconnected.png](./01-desktop-tailscale-connected-disconnected.png) | Desktop 900x800 — Tailscale connected (`peer "muse" online`), bridge not connected, masked token input, optional Bridge URL, Connect & verify |
| [02-desktop-connected.png](./02-desktop-connected.png)                                               | Desktop 900x800 — after Connect & verify: `Connected to the Muse AI bridge.` with Verified timestamp, Verify connection / Disconnect buttons  |
| [03-mobile-unsupported-token-rejected.png](./03-mobile-unsupported-token-rejected.png)               | Mobile 390x844 — Tailscale `unsupported` honest message, token flow still available, rejected token error alert                               |
