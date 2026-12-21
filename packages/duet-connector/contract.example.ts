/**
 * duet-connector 标准调用示例：先列出可用工具，再以仓库路径调用一个只读工具。
 */
import type { DuetConnectorContract } from "./contract.js";

export async function exampleDuetConnector(
  contract: DuetConnectorContract,
  repo: string,
): Promise<void> {
  const tools = await contract.listTools();
  const status = tools.find((tool) => tool.name === "swarm_status");
  if (status === undefined || status.unavailable !== undefined) return;
  const result = await contract.callTool("swarm_status", { repo });
  if (result.isError === true) return;
  // 成功时 structuredContent 是 orch_status 输出的 JSON 对象。
  void result.structuredContent;
}
