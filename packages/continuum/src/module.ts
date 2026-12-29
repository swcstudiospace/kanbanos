/**
 * continuum module manifest (architecture-governance managed module).
 * Layer: domain. When changing requires, update architecture-policy.yaml to
 * match (the checker verifies the two agree).
 */
export const continuumModule = {
  id: "continuum",
  requires: [],
  provides: ["fsm-kernel", "graph-phase-continuum"],
  publicEntrypoints: ["index.ts", "contract.ts"],
  layers: { domain: "." },
} as const;
