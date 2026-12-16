/**
 * cli-connectors-boot 标准调用示例：协议宿主在启动时装配 connector，
 * 并把 handle 的根注入技能/命令发现（见 kanbanos-protocol-entrypoint.ts、
 * skills.ts、custom-commands.ts 的实际接线）。
 */
import { collectConnectorDisableAttempts, startConnectorBoot } from "./contract.js";
import type { Logger } from "@kanbanos/contracts";

export function exampleBootConnectors(logger: Logger): void {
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
  // 不等待 ready：刷新在后台进行，启动路径只拿 handle。
  const skillRoots = handle.skillRoots();
  const commandRoots = handle.commandRoots();
  void skillRoots;
  void commandRoots;
  void handle.ready.then((state) => {
    if (state.kind === "unavailable") {
      // state.reason / state.remediation 说明如何恢复；启动不因此失败。
    }
  });
}
