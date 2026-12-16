import type { IDisposable } from "@kanbanos/rpc";
import type { IKanbanOSAgentService } from "@kanbanos/services";
import type { ProcessResourceRuntimeSurface } from "@kanbanos/shared";
import { HostResponseTypes } from "@kanbanos/shared";

interface RegisterHostMcpTelemetryOptions {
  agentService: Pick<IKanbanOSAgentService, "onDynamicMcpTelemetry">;
  postMessage(message: unknown): void;
  runtimeSurface: ProcessResourceRuntimeSurface;
}

export function registerHostMcpTelemetry(options: RegisterHostMcpTelemetryOptions): IDisposable {
  return options.agentService.onDynamicMcpTelemetry()((event) => {
    try {
      options.postMessage({
        type: HostResponseTypes.McpTelemetry,
        runtimeSurface: options.runtimeSurface,
        event,
      });
    } catch {
      // main 已退出或 IPC 不可用时只丢当前遥测，不影响 MCP 生命周期。
    }
  });
}
