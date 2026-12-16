/**
 * DRAFT — native tool registration helper. UNVERIFIED in the authoring realm
 * (no pnpm typecheck there). Host must typecheck against
 * apps/kanbanos-cli/packages/core tsconfig, add per-tool definitions + handlers
 * with tests, and register via the live composition root before enabling.
 * See tmp-STATE-ADDENDUM-W3n.md.
 *
 * Aligned to existing seams (read verbatim):
 * - ToolRegistry / ToolRegistryImpl: registry.ts (register/get/has/list/
 *   toContracts; canonical-over-alias identity rules).
 * - ToolEntry extends ToolContractDeclaration: types.ts:419; contract fields
 *   contracts/src/tools/contract.ts:186-205; shape template
 *   WEBSEARCH_TOOL_CONTRACT contracts/src/tools/websearch.ts:120-160.
 * - ToolMetadata safety fields: types.ts (readOnly/destructive/needsApproval/
 *   sideEffectScope/riskLevel).
 *
 * Rule (KanbanOS native-tools spec): side-effecting tools are
 * deny-by-default — a destructive tool must declare approval in BOTH metadata
 * and permission contract, or registration throws. Read-only tools may run
 * within existing agent permissions.
 */

import type { ToolContractDeclaration } from "@kanbanos/contracts";
import type { ToolRegistry, ToolRegistryRegisterOptions } from "./registry.js";
import type { ToolEntry, ToolMetadata } from "./types.js";

export interface NativeToolDefinition {
  readonly contract: ToolContractDeclaration;
  readonly metadata: ToolMetadata;
  readonly handler: ToolEntry["handler"];
  readonly aliases?: readonly string[];
}

export function assertNativeToolSafety(definition: NativeToolDefinition): void {
  const { metadata, contract } = definition;
  if (metadata.name.trim().length === 0) {
    throw new Error("Native tool requires a non-empty metadata.name");
  }
  if (contract.capability.trim().length === 0) {
    throw new Error(`Native tool ${metadata.name} requires a non-empty contract.capability`);
  }
  if (metadata.destructive && !metadata.needsApproval) {
    throw new Error(
      `Native tool ${metadata.name} is destructive but metadata.needsApproval is false; ` +
        "destructive tools must declare approval (deny-by-default)",
    );
  }
  if (metadata.destructive && !contract.permission.needsApproval) {
    throw new Error(
      `Native tool ${metadata.name} is destructive but contract.permission.needsApproval is false; ` +
        "destructive tools must declare approval (deny-by-default)",
    );
  }
}

export function defineNativeTool(definition: NativeToolDefinition): ToolEntry {
  assertNativeToolSafety(definition);
  return {
    ...definition.contract,
    metadata: definition.metadata,
    handler: definition.handler,
    ...(definition.aliases !== undefined ? { aliases: definition.aliases } : {}),
  };
}

export function registerNativeTools(
  registry: ToolRegistry,
  definitions: readonly NativeToolDefinition[],
  options?: ToolRegistryRegisterOptions,
): readonly string[] {
  const registered: string[] = [];
  for (const definition of definitions) {
    const entry = defineNativeTool(definition);
    registry.register(entry, options);
    registered.push(entry.metadata.name);
  }
  return Object.freeze(registered);
}
