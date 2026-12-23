// Legacy combined-name shim: run split variants in order, propagate exit codes.
// :nsis only on win32 (it exits 2 elsewhere). On win32, spawnSync of pnpm.cmd
// with shell:false fails (Node cannot CreateProcess a .cmd shim), so launch
// bare `pnpm` through cmd.exe with quoted args — cmd also resolves a
// standalone pnpm.exe when no .cmd shim exists.
import { spawnSync } from "node:child_process";
import {
  quoteArgsForWindowsShell,
  resolveSpawnRuntimeOptions,
} from "../../../scripts/spawn-command.mjs";

const steps = [
  "test:auto-update-source-security-smoke:default",
  "test:auto-update-source-security-smoke:appimage",
  ...(process.platform === "win32" || process.env.KANBANOS_SOURCE_SMOKE_FORCE_NSIS === "1" ? ["test:auto-update-source-security-smoke:nsis"] : []),
];
const runtimeOptions = resolveSpawnRuntimeOptions("pnpm");
// F-55: on win32 resolve the full pnpm.cmd/pnpm.exe path (which may contain spaces) and
// pass it quoted as the shell command; Node's shell uses process.env.ComSpec (cmd.exe).
const resolveWindowsPnpmPath = () => {
  for (const name of ["pnpm.cmd", "pnpm.exe"]) {
    const r = spawnSync("where", [name], { encoding: "utf8" });
    const p = (r.stdout || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (p) return p;
  }
  return null;
};
const windowsPnpmPath = process.platform === "win32" ? resolveWindowsPnpmPath() : null;
const pnpmCommand = windowsPnpmPath ? `"${windowsPnpmPath}"` : "pnpm";
for (const step of steps) {
  const args = ["run", step];
  // win32: always via ComSpec (shell:true) so bare `pnpm` resolves a .cmd/.ps1/corepack shim even when `where` found no pnpm.cmd/pnpm.exe.
  const useShell = process.platform === "win32" || Boolean(windowsPnpmPath) || runtimeOptions.shell;
  // shell:true 时 Node 不接受「命令 + 已引用的字符串参数」这种拼法：把引用后的参数
  // 并入 shell 命令字符串本身（第二个参数传空数组），cmd.exe 解析整条命令行。
  const r = useShell
    ? spawnSync(`${pnpmCommand} ${quoteArgsForWindowsShell(args).join(" ")}`, [], { stdio: "inherit", shell: true })
    : spawnSync(pnpmCommand, args, { stdio: "inherit", ...runtimeOptions });
  if (r.error) { console.error(r.error); process.exit(1); }
  if (r.status !== 0) process.exit(r.status ?? 1);
}
