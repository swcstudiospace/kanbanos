// Legacy combined-name shim: run split variants in order, propagate exit codes.
// :nsis runs unconditionally (as the old combined chain did): on non-win32 it
// exits 2 loudly rather than silently losing the only NsisUpdater
// verify->PowerShell->prepare->install coverage. On win32, spawnSync of pnpm.cmd
// with shell:false fails (Node cannot CreateProcess a .cmd shim), so launch
// the resolved pnpm.cmd/pnpm.exe full path through cmd.exe with quoted args.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import {
  isTrustedWindowsPnpmPath,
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
      // F-11 (round-2): provenance, not just shape — reject UNC/device paths
      // and any candidate outside a trusted local installation root (a
      // pnpm shim planted in a writable PATH directory must not execute).
      // F-24: resolve junctions/symlinks before trust; unresolved candidate fails closed.
      if (!isTrustedWindowsPnpmPath(candidate, process.env, process.execPath, (p) => realpathSync(p))) continue;
      // F-17: metacharacters (incl. the parentheses in "Program Files (x86)" and
      // whitespace preceding them) are safe inside the double quotes applied by
      // quoteWindowsShellCommand below, which still rejects embedded quotes,
      // control chars, paired %VAR%/!VAR! expansion and trailing backslash;
      // blanket-rejecting them here discarded every legitimate (x86) shim.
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
  console.error("auto-update-source-security-smoke: no trusted pnpm.cmd/pnpm.exe found via `where` on win32; refusing bare-pnpm shell fallback");
  process.exit(1);
}
// F-25: ComSpec basename is not provenance — pin the shell to the real system
// cmd.exe (%SystemRoot%\System32\cmd.exe or SysWOW64\cmd.exe, realpath-equal when
// resolvable). A set ComSpec anywhere else (UNC, user-writable dir, bare name)
// fails closed; an unset ComSpec is pinned explicitly below instead of letting
// Node/libuv search by name.
const trustedComSpec = (() => {
  if (process.platform !== "win32") return undefined;
  const systemRoot = (process.env.SystemRoot || process.env.windir || (process.env.SystemDrive ? process.env.SystemDrive + "\\Windows" : "")).trim().replace(/\//g, "\\").replace(/\\+$/, "");
  const expected = systemRoot ? ["System32", "SysWOW64"].map((d) => `${systemRoot}\\${d}\\cmd.exe`.toLowerCase()) : [];
  const normalizeWin = (v) => String(v).trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  const realWin = (v) => { try { return normalizeWin(realpathSync(v)); } catch { return null; } };
  if (process.env.ComSpec) {
    const given = normalizeWin(process.env.ComSpec);
    const resolved = realWin(process.env.ComSpec);
    if (!expected.includes(given) && !(resolved && expected.map((e) => realWin(e)).includes(resolved))) { console.error("auto-update-source-security-smoke: ComSpec is not the system cmd.exe; refusing shell spawn"); process.exit(1); }
  }
  return expected[0] ? expected[0].replace(/^[a-z]/, (c) => c.toUpperCase()) : undefined;
})();
if (process.platform === "win32" && /^"|^[a-zA-Z]:/.test(windowsPnpmPath ? quoteWindowsShellCommand(windowsPnpmPath) : "") === false) { console.error("auto-update-source-security-smoke: win32 pnpm command must be quoted absolute path"); process.exit(1); }
let pnpmCommand;
try {
  pnpmCommand = quoteWindowsShellCommand(windowsPnpmPath ?? "pnpm");
} catch (error) {
  console.error("auto-update-source-security-smoke: " + error.message);
  process.exit(1);
}
for (const step of steps) {
  const args = ["run", step];
  // F-5 (round-1): validate the fixed tokens before they enter the single shell string;
  // quoteArgsForWindowsShell now also quotes metachars/parens/leading-dash, but these
  // step names are constants, so anything else fails closed instead of reaching cmd.exe.
  if (!args.every((a) => /^[A-Za-z0-9:._/-]+$/.test(a))) { console.error("auto-update-source-security-smoke: unsafe pnpm step argument rejected: " + args.join(" ")); process.exit(1); }
  const useShell = process.platform === "win32" || Boolean(windowsPnpmPath) || runtimeOptions.shell;
  // shell:true 时 Node 不接受「命令 + 已引用的字符串参数」这种拼法：把引用后的参数
  // 并入 shell 命令字符串本身（第二个参数传空数组），cmd.exe 解析整条命令行；
  // 命令本身同样经 quoteWindowsShellCommand 引用。runtimeOptions 不得被丢弃。
  const r = useShell
    // F-4: shell 分支整条多词命令字符串必须经 cmd.exe，故 shell 强制 true——
    // runtimeOptions.shell 为 false（或未来定制）时不得保留 false，否则 Node 会
    // 试图直接 CreateProcess 整个多词字符串。
    ? spawnSync(`${pnpmCommand} ${quoteArgsForWindowsShell(args).join(" ")}`, [], { stdio: "inherit", ...runtimeOptions, shell: trustedComSpec ?? true })
    : spawnSync(pnpmCommand, args, { stdio: "inherit", ...runtimeOptions });
  // F-13: r.error（spawn/timeout/maxBuffer）由 spawnFailureExitCode 一律映射失败 1，
  // 不得以 status:0 洗成成功继续下一步；此处先大声记录 error/signal 再失败关闭。
  if (r.error) console.error(`auto-update-source-security-smoke: pnpm run ${step} spawn error: ${r.error.message || r.error}`);
  if (r.signal) console.error(`auto-update-source-security-smoke: pnpm run ${step} terminated by signal ${r.signal}`);
  const exitCode = spawnFailureExitCode(r);
  if (exitCode !== 0) process.exit(exitCode);
}
