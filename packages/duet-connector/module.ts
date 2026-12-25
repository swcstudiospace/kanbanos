/**
 * duet-connector 模块清单（architecture-governance managed 模块）。
 * 层：adapters（进程、HTTP、上游客户端都是 IO 边界）。修改 requires 时同步更新 architecture-policy.yaml。
 */
export const duetConnectorModule = {
  id: "duet-connector",
  requires: [],
  provides: ["duet-connector"],
  publicEntrypoints: ["src/index.ts", "contract.ts"],
} as const;
