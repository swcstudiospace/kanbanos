export const connectorsModule = {
  id: "connectors",
  requires: ["shared"],
  provides: ["builtin-connectors", "connector-health", "slash-command-aggregation"],
  publicEntrypoints: ["index.ts", "contract.ts"],
  layers: { contract: "contract.ts" },
} as const;
