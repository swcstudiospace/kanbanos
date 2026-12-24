/**
 * cli-connectors-boot 模块清单（architecture-governance managed 模块）。
 * 层：adapters。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const cliConnectorsBootModule = {
  id: "cli-connectors-boot",
  requires: ["connectors", "kanbanos-cli", "realm-client"],
  provides: ["cli-connectors-boot"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
