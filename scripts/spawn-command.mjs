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
// F-5: 无空白的 cmd 元字符（& | < > ^）同样必须加引号，否则 cmd.exe 会在
// shell:true 的整条命令行里把它们当运算符拆分/解释（如 C:\Tools&Utils\pnpm.cmd）。
// 含双引号/换行/% 的参数无法被 cmd.exe 可靠转义（引号内 %VAR% 仍会展开），必须失败关闭而非拼入。
const windowsShellNeedsQuotePattern = /[\s&|<>^]/;
export function quoteArgsForWindowsShell(args) {
  return args.map((arg) => {
    if (/["\r\n%]/.test(arg)) {
      throw new Error(`refusing to quote argument containing a double quote, newline, or % for cmd.exe: ${JSON.stringify(arg)}`);
    }
    if (arg === "") return '""';
    // 含空白或 cmd 元字符时加引号；结尾反斜杠在引号前翻倍，避免被子进程 argv 解析成转义的收尾引号。
    return windowsShellNeedsQuotePattern.test(arg) ? `"${arg.replace(/\\+$/, (m) => m + m)}"` : arg;
  });
}

// 与参数同一规则处理命令本身：shell:true 的整条命令行字符串里，命令也必须先引用
// （完整路径含空格时）。路径含双引号/换行或以反斜杠结尾（引用后收尾引号会被转义、
// 或可借此注入）时拒绝执行，而不是拼出可被路径内容操纵的 cmd 行。
export function quoteWindowsShellCommand(command) {
  if (!command || /["\r\n%]/.test(command) || /\\$/.test(command)) {
    throw new Error(`refusing to run unsafe Windows shell command path: ${JSON.stringify(command)}`);
  }
  // F-5: 无空白的路径也可能含 cmd 元字符（如 C:\Tools&Utils\pnpm.cmd），须与含空格时一样加引号。
  return windowsShellNeedsQuotePattern.test(command) ? `"${command}"` : command;
}

// spawnSync 被信号终止时 status 为 null；映射为显式失败码 1（由调用方记录 signal），
// 不能用 `status ?? 1` 静默吞掉信号语义。0 表示成功。
export function spawnFailureExitCode(result) {
  if (result.error || result.signal) return 1;
  if (typeof result.status === "number") return result.status === 0 ? 0 : result.status;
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
