/**
 * duet-connector 对外契约：Claude Duet 与其它调用方要正确调用本服务，只需要知道这里的类型和语义。
 * 进程、HTTP、上游 MCP 客户端等实现细节不对外。本模块不发事件、不持久化任何状态。
 */

/** 工具所属模块。缺少某模块的配置只让该模块的工具不可用，不影响其它模块。 */
export type DuetToolModule = "substrate" | "swarm" | "core";

/** 一个工具在 tools/list 中的摘要。 */
export interface DuetToolSummary {
  readonly name: string;
  readonly module: DuetToolModule;
  /** true 表示工具不改变任何状态（readOnlyHint）。 */
  readonly readOnly: boolean;
  /** 有值时工具不可运行，值是缺少的配置变量名或原因。 */
  readonly unavailable: string | undefined;
}

/** 工具调用结果。失败时 isError 为 true，文本说明原因。 */
export interface DuetToolResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly isError?: boolean;
}

export interface DuetConnectorContract {
  /**
   * 列出全部工具及其可用性。无副作用。substrate 的工具列表缓存 60 秒；上游不可达时，
   * substrate 工具仍然列出，并使用回退描述。
   */
  listTools(): Promise<readonly DuetToolSummary[]>;
  /**
   * 按名调用一个工具。未知名称是协议错误（抛出）。参数不合法、模块不可用、路径被拒绝、
   * 脚本失败都返回 isError 为 true 的结果，不抛出。结果中不出现任何 token。
   * 写工具（swarm_plan 与 substrate 的写入类工具）只在调用方给出参数时运行。
   */
  callTool(name: string, args: Readonly<Record<string, unknown>>): Promise<DuetToolResult>;
}
