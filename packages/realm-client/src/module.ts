/**
 * realm-client 模块清单（architecture-governance managed 模块）。
 * 层：contract。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const realmClientModule = {
  id: "realm-client",
  requires: [],
  provides: ["realm-isolation-client"],
  publicEntrypoints: ["index.ts"],
  layers: { contract: "." },
} as const;
