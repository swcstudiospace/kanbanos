import { RealmCliClient, createRealmPorts, defaultExec } from "./index.js";
import type { RealmPortsOptions, RealmToolCaller } from "./index.js";

/**
 * 标准调用示例：boot 接线时构造 client 并注入工具传输（UR-8），再由
 * `createRealmPorts` 得到执行/文件系统端口。没有注入 `toolCaller` 时端口
 * 仍可构造，但任何工具调用都会以 `tool_transport_unavailable` 拒绝。
 */
export function exampleRealmPorts(
  repoRoot: string,
  worktreePath: string,
  toolCaller?: RealmToolCaller,
) {
  const client = new RealmCliClient({
    repoRoot,
    exec: defaultExec,
    ...(toolCaller !== undefined ? { toolCaller } : {}),
  });
  const options: RealmPortsOptions = { client, worktreePath, mode: "on" };
  return createRealmPorts(options);
}
