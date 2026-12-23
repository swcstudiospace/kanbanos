// Legacy combined-name shim: run split variants in order, propagate exit codes.
// :nsis runs unconditionally (as the old combined chain did): on non-win32 it
// exits 2 loudly rather than silently losing the only NsisUpdater
// verify->PowerShell->prepare->install coverage. On win32, spawnSync of pnpm.cmd
// with shell:false fails (Node cannot CreateProcess a .cmd shim), so launch
// the resolved pnpm.cmd/pnpm.exe full path through cmd.exe with quoted args.
import { spawnSync } from "node:child_process";
import {
  quoteArgsForWindowsShell,
  quoteWindowsShellCommand,
  resolveSpawnRuntimeOptions,
  spawnFailureExitCode,
} from "../../../scripts/spawn-command.mjs";

const steps = [
  "test:auto-update-source-security-smoke:default",
  "test:auto-update-source-security-smoke:appimage",
  "test:auto-update-source-security-smoke:nsis",
];
const runtimeOptions = resolveSpawnRuntimeOptions("pnpm");
// F-55: on win32 resolve the full pnpm.cmd/pnpm.exe path (which may contain spaces) and
// pass it quoted as the shell command; Node's shell uses process.env.ComSpec (cmd.exe).
const resolveWindowsPnpmPath = () => {
  for (const name of ["pnpm.cmd", "pnpm.exe"]) {
    const r = spawnSync("where", [name], { encoding: "utf8" });
    if (r.error) continue;
    const candidates = (r.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const candidate of candidates) {
      // F-16: only an absolute path whose basename is exactly the requested
      // pnpm.cmd/pnpm.exe may be executed via cmd.exe; a PATH/cwd entry
      // returning any other (even safe-looking) executable is skipped.
      const basename = candidate.split(/[\\/]/).pop() || "";
      if (basename.toLowerCase() !== name) continue;
      if (!/^[a-zA-Z]:[\\/]/.test(candidate) && !candidate.startsWith("\\\\")) continue;
      try {
        quoteWindowsShellCommand(candidate);
        return candidate;
      } catch {
        // Unsafe candidate (embedded quote / trailing backslash): skip it rather
        // than interpolating it into the cmd line; keep looking for a safe one.
      }
    }
  }
  return null;
};
const windowsPnpmPath = process.platform === "win32" ? resolveWindowsPnpmPath() : null;
if (process.platform === "win32" && !windowsPnpmPath) {
  // Fail closed: silently falling back to bare `pnpm` via cmd.exe can resolve a
  // different shim (.ps1/corepack) than `where` intended, and a missing pnpm then
  // surfaces only as an opaque downstream step failure.
  console.error("auto-update-source-security-smoke: pnpm.cmd/pnpm.exe not found via `where` on win32; refusing bare-pnpm shell fallback");
  process.exit(1);
}
let pnpmCommand;
try {
  pnpmCommand = quoteWindowsShellCommand(windowsPnpmPath ?? "pnpm");
} catch (error) {
  console.error("auto-update-source-security-smoke: " + error.message);
  process.exit(1);
}
for (const step of steps) {
  const args = ["run", step];
  const useShell = process.platform === "win32" || Boolean(windowsPnpmPath) || runtimeOptions.shell;
  // shell:true 时 Node 不接受「命令 + 已引用的字符串参数」这种拼法：把引用后的参数
  // 并入 shell 命令字符串本身（第二个参数传空数组），cmd.exe 解析整条命令行；
  // 命令本身同样经 quoteWindowsShellCommand 引用。runtimeOptions 不得被丢弃。
  const r = useShell
    ? spawnSync(`${pnpmCommand} ${quoteArgsForWindowsShell(args).join(" ")}`, [], { stdio: "inherit", ...runtimeOptions, shell: runtimeOptions.shell ?? true })
    : spawnSync(pnpmCommand, args, { stdio: "inherit", ...runtimeOptions });
  if (r.error) { console.error(r.error); process.exit(1); }
  if (r.signal) console.error(`auto-update-source-security-smoke: pnpm run ${step} terminated by signal ${r.signal}`);
  const exitCode = spawnFailureExitCode(r);
  if (exitCode !== 0) process.exit(exitCode);
}
