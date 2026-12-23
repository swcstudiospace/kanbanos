import { spawnSync } from "node:child_process";

const windowsShellCommandPattern = /\.(cmd|bat)$/i;
const windowsShellCommandNames = new Set(["npm", "pnpm"]);

export function resolveSpawnRuntimeOptions(command, platform = process.platform) {
  if (
    platform === "win32" &&
    (windowsShellCommandPattern.test(command) || windowsShellCommandNames.has(command))
  ) {
    return {
      // Windows runner 上 bare `pnpm` / `npm` 实际也是通过 cmd shim 提供。
      // 之前先把命令名改写成 `pnpm.cmd`，会让部分 `pnpm exec` 场景重新落回错误的包 cwd，
      // 最终把 tsup 入口解析成 scripts/src/... 并报“Cannot find src/main/index.ts”。
      // 这里保留原始命令名，只要求 shell/cmd.exe 负责解析 shim，避免再次改变 pnpm 的包上下文。
      shell: true,
    };
  }

  return {};
}

// shell:true 时 Node 只把 args 按空格拼接进命令行、不做转义（对应 DEP0190 警告）。
// Windows 上仓库路径含空格时（如 E:\KanbanOS\...），pnpm --dir 的路径会被 cmd 按空格
// 截断成 E:\Z 并报 ENOENT: lstat。这里按 cmd.exe 规则给含空格的参数补双引号；
// 无空格参数保持原样，不影响现有无空格路径与 CI 行为。
// F-5/F-16: cmd 元字符（& | < > ^）、双引号与控制字符在 cmd.exe 的某些解析
// 上下文中即使加引号仍会被解释（引号终止引用、换行分隔命令），无法可靠转义，
// 必须失败关闭而非拼入命令行。结尾反斜杠在引号前同样拒绝：翻倍依赖目标进程的
// CRT argv 规则，对 .cmd shim 的 cmd.exe 解析会改写路径，故不做翻倍。
// 制表符 (\u0009) 例外：它是合法空白（见下方 \s needs-quote 检查），含 tab 的
// 路径/参数应被加引号而非硬失败，故从控制字符范围中排除 \t。
// % 与 ! 不在此拒绝：字面 %/!（含 %TEMP% 式既有路径）是通用调用方的合法输入，
// 此前经引号放行；在共享 helper 里一律拒绝会破坏无关调用方。需要严格校验的
// 调用方（如 smoke-all 从 `where` 解析出的 pnpm 路径）须在本地另行拒绝 %/!。
const windowsShellUnsafePattern = /[\u0000-\u0008\u000a-\u001f"&|<>^]/;
const windowsShellNeedsQuotePattern = /\s/;
export function quoteArgsForWindowsShell(args) {
  return args.map((arg) => {
    if (windowsShellUnsafePattern.test(arg)) {
      throw new Error(`refusing to quote argument containing a double quote, control character (other than tab), or cmd metacharacter for cmd.exe: ${JSON.stringify(arg)}`);
    }
    if (arg === "") return '""';
    if (windowsShellNeedsQuotePattern.test(arg)) {
      if (/\\$/.test(arg)) {
        throw new Error(`refusing to quote argument ending with a backslash for cmd.exe: ${JSON.stringify(arg)}`);
      }
      return `"${arg}"`;
    }
    return arg;
  });
}

// 与参数同一规则处理命令本身：shell:true 的整条命令行字符串里，命令也必须先引用
// （完整路径含空格时）。路径含双引号/换行或以反斜杠结尾（引用后收尾引号会被转义、
// 或可借此注入）时拒绝执行，而不是拼出可被路径内容操纵的 cmd 行。
export function quoteWindowsShellCommand(command) {
  if (!command || windowsShellUnsafePattern.test(command) || /\\$/.test(command)) {
    throw new Error(`refusing to run unsafe Windows shell command path: ${JSON.stringify(command)}`);
  }
  // F-16: 元字符在命令路径中一律拒绝（见上），引号仅用于含空白的完整路径。
  return windowsShellNeedsQuotePattern.test(command) ? `"${command}"` : command;
}

// spawnSync 被信号终止时 status 为 null；映射为显式失败码 1（由调用方记录 signal），
// 不能用 `status ?? 1` 静默吞掉信号语义。0 表示成功。
export function spawnFailureExitCode(result) {
  // 显式 status 优先原样传播（哪怕 error 同时被填充，如 timeout/maxBuffer kill）：
  // 子进程真实退出码（如 :nsis 的 2）不得被折叠成 1；仅无 status 时才由
  // signal/error 映射为 1。
  if (typeof result.status === "number") return result.status;
  if (result.error || result.signal) return 1;
  return 1;
}

export function runCommand(command, args, options = {}) {
  const runtimeOptions = resolveSpawnRuntimeOptions(command);
  const spawnArgs = runtimeOptions.shell ? quoteArgsForWindowsShell(args) : args;
  const result = spawnSync(command, spawnArgs, {
    stdio: "inherit",
    ...options,
    ...runtimeOptions,
  });

  if (result.error) {
    throw result.error;
  }

  if (typeof result.status === "number" && result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with code ${result.status}`);
  }

  return result;
}

export function runCommandAndReadStdout(command, args, options = {}) {
  const runtimeOptions = resolveSpawnRuntimeOptions(command);
  const spawnArgs = runtimeOptions.shell ? quoteArgsForWindowsShell(args) : args;
  const result = spawnSync(command, spawnArgs, {
    encoding: "utf8",
    ...options,
    ...runtimeOptions,
  });

  if (result.error) {
    throw result.error;
  }

  if (typeof result.status === "number" && result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with code ${result.status}`);
  }

  return result.stdout;
}
