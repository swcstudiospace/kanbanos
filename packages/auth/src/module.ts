export const authModule = {
  id: "auth",
  requires: ["shared"],
  provides: [
    "credential-store",
    "oauth-pkce",
    "oauth-device",
    "token-refresh",
    "auth-state-machine",
  ],
  publicEntrypoints: ["index.ts", "contract.ts"],
  layers: { adapters: "." },
} as const;
