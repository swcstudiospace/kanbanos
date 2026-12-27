/**
 * DRAFT — first native tool definition. UNVERIFIED in the authoring realm
 * (no pnpm typecheck there). Host must typecheck, register via the live
 * composition root, and add handler tests before enabling. See
 * tmp-STATE-ADDENDUM-W3o.md.
 *
 * Shape grounded verbatim: ToolContractDeclaration
 * (contracts/src/tools/contract.ts:186-205), WEBSEARCH_TOOL_CONTRACT example
 * (contracts/src/tools/websearch.ts:120-160), ToolHandler<TInput,TOutput>
 * (types.ts:410-413), ToolRegistry.list() (registry.ts), side-effect scopes
 * incl. "none" (contracts/src/model/index.ts:556-563). HOST-VERIFY literal
 * unions (riskLevel/denyPriority values beyond the websearch example).
 */

import type { ToolRegistry } from "./registry.js";
import { defineNativeTool } from "./native-tool-registry.js";
import type { ToolEntry } from "./types.js";

export const NATIVE_TOOLS_LIST_NAME = "kanbanos_native_tools_list" as const;

// defineNativeTool 返回的就是 ToolEntry（contract 字段被展开到条目上），旧声明 NativeToolDefinition 与实现不符；
// 本文件不再引用 NativeToolDefinition。无外部消费者：仓库内没有文件导入 native-tools.js，
// core 的 src/index.ts 与 package.json exports 也都不暴露它，因此不存在读取 `.contract` 的调用方。
// 结果应直接交给 ToolRegistry.register。
export function createNativeToolsListTool(registry: ToolRegistry): ToolEntry {
  return defineNativeTool({
    contract: {
      capability: "kanbanos_native_tools_list",
      executionMode: "client",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: {
        type: "object",
        properties: { tools: { type: "array", items: { type: "string" } } },
        required: ["tools"],
        additionalProperties: false,
      },
      permission: {
        permission: "native_tools_list",
        reason: "Lists native runtime tool names; read-only, no side effects",
        riskLevel: "low",
        sideEffectScope: "none",
        needsApproval: false,
        patternSources: ["toolName"],
        denyPriority: "beforeAsk",
      },
      resultBudget: {
        maxInlineBytes: 10_000,
        maxModelBytes: 20_000,
        strategy: "truncate",
        preview: { maxLines: 30, direction: "head" },
      },
      timeout: { defaultMs: 60_000, maxMs: 120_000, allowCallOverride: true },
      cancellation: {
        supported: true,
        cleanup: "bestEffort",
        userVisibleMessage: "Native tools list was cancelled",
      },
      trace: {
        required: true,
        propagateToAdapters: true,
        recordInput: "full",
        recordOutput: "summary",
      },
    },
    metadata: {
      name: NATIVE_TOOLS_LIST_NAME,
      description: "List tools registered in the native KanbanOS runtime registry.",
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
    },
    handler: async () => ({ tools: registry.list() }),
  });
}
