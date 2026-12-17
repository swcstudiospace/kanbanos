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
    cwd: process.cwd(),
    logger,
    disabledConnectors: collectConnectorDisableAttempts({
      env: process.env,
      argv: process.argv.slice(2),
    }),
  });
  // 根在 ready 落定之后才存在：落定前 commandRoots()/skillRoots() 恒为 []。
  // 会话装配点（kanbanos-protocol-entrypoint.ts）先 await handle.ready 再读根；
  // 启动路径本身不等待，刷新在后台进行。
  const state = await handle.ready;
  if (state.kind === "unavailable") {
    // state.reason / state.remediation 说明如何恢复；启动不因此失败。
    return;
  }
  const skillRoots = handle.skillRoots();
  const commandRoots = handle.commandRoots();
  void skillRoots;
  void commandRoots;
}
