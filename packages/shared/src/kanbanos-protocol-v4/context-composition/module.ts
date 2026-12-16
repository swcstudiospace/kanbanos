/**
 * context-composition 模块清单（architecture-governance managed 模块）。
 * 范围：context 组成的 v4 线格式（本目录）、CLI 侧分类/预演/修订号/协议处理、App 侧查询与通知。
 * 规格：apps/kanbanos-cli/docs/design/v2/model/context-composition.md。
 * 层：app。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const contextCompositionModule = {
  id: "context-composition",
  requires: ["rpc", "services", "shared", "tool-discovery", "kanbanos-cli"],
  provides: ["context-composition"],
  publicEntrypoints: [
    "contract.ts",
    "../../../../../apps/kanbanos-cli/packages/core/src/runtime/context-composition/index.ts",
    "../../../../../apps/kanbanos-cli/packages/core/src/runtime/context-composition/state.ts",
    "../../../../../apps/kanbanos-cli/packages/core/src/runtime/context-composition/query.ts",
    "../../../../../apps/kanbanos-cli/packages/core/src/runtime/context-composition/classifier.ts",
    "../../../../../apps/kanbanos-cli/packages/core/src/runtime/context-composition/items.ts",
    "../../../../../apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol/context-composition/index.ts",
    "../../../../../apps/kanbanos-cli/packages/bootstrap/src/kanbanos-protocol/context-composition/tracker.ts",
    "../../../../services/src/kanbanos-agent/contextCompositionClient.ts",
  ],
} as const;
