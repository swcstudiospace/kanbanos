/**
 * cli-connectors-boot 标准调用示例：协议宿主在启动时装配 connector，
 * 并把 handle 的根注入技能/命令发现（见 kanbanos-protocol-entrypoint.ts、
 * skills.ts、custom-commands.ts 的实际接线）。
 */
import { collectConnectorDisableAttempts, startConnectorBoot } from "./contract.js";
import type { Logger } from "@kanbanos/contracts";

export async function exampleBootConnectors(logger: Logger): Promise<void> {
  const handle = startConnectorBoot({
    env: process.env,
    argv: process.argv.slice(2),
    logger,
    disabledConnectors: collectConnectorDisableAttempts({
      env: process.env,
      argv: process.argv.slice(2),
    }),
  });
  // 根在 rootsReady 落定之后才可信：rootsReady 在首轮刷新落定、首个 snapshot
  // 存在时才落定（解析失败时在 state 落定为 unavailable 后落定）。
  // 会话装配点（kanbanos-protocol-entrypoint.ts）await handle.rootsReady 再读根
  // ——等待由每 connector 的探测超时界定，后续刷新不阻塞会话创建；
  // 启动路径本身不等待 rootsReady。
  await handle.rootsReady;
  if (handle.state().kind === "unavailable") {
    // state.reason / state.remediation 说明如何恢复；启动不因此失败。
    return;
  }
  const skillRoots = handle.skillRoots();
  const commandRoots = handle.commandRoots();
  void skillRoots;
  void commandRoots;
}
