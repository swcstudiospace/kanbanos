// 五个内置工具的状态快照与开关（specs/five-tools-boot-runtime.md）。
// 工具 id 就是内置 connector id，状态唯一来源是 ConnectorBootHandle 的快照；这里只做映射与严格校验，
// 不持有状态、不持久化（持久化归 Host 偏好，Host 启动时用 toolkit/toggle 重放）。
import { toolkitEntriesFromSnapshot } from "@kanbanos/connectors";
import {
  kanbanosToolkitSnapshotParamsSchema,
  kanbanosToolkitSnapshotSchema,
  kanbanosToolkitToggleParamsSchema,
  kanbanosToolkitToggleResultSchema,
  type KanbanOSToolkitSnapshot,
  type KanbanOSToolkitToggleResult,
} from "@kanbanos/shared";
import { parseParams, type KanbanOSProtocolAgentServerContext } from "./server-types.js";

export async function getToolkitSnapshot(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<KanbanOSToolkitSnapshot> {
  parseParams(kanbanosToolkitSnapshotParamsSchema, rawParams);
  const now = new Date();
  const snapshot = await context.toolkit?.snapshot();
  return kanbanosToolkitSnapshotSchema.parse({
    tools: toolkitEntriesFromSnapshot(snapshot, now),
    generatedAt: now.toISOString(),
  });
}

export async function toggleToolkitTool(
  context: KanbanOSProtocolAgentServerContext,
  rawParams: unknown,
): Promise<KanbanOSToolkitToggleResult> {
  const params = parseParams(kanbanosToolkitToggleParamsSchema, rawParams);
  const snapshot = await context.toolkit?.toggle(params.tool, params.enabled, params.source);
  const entry = toolkitEntriesFromSnapshot(snapshot, new Date())[params.tool];
  context.logger?.info("Toolkit tool toggled", {
    enabled: params.enabled,
    event: "kanbanos_protocol.toolkit.toggle",
    module: "bootstrap.kanbanos_protocol",
    source: params.source,
    state: entry.status.state,
    tool: params.tool,
  });
  // 没有 toolkit 端口（嵌入/测试，或 connectors 根无法解析）时开关没有落地。
  const applied = context.toolkit !== undefined && snapshot !== undefined && (entry.status.state === "disabled") === !params.enabled;
  return kanbanosToolkitToggleResultSchema.parse({ applied, entry });
}
