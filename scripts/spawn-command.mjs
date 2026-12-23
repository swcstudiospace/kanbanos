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
// F-5/F-16 + F-2/F-5 (round-1): cmd 元字符（& | < > ^ ( ) ; ,）与前导 '-' 在双引号内
// 对 cmd.exe 是字面量，故不再硬拒绝含这些字符的合法路径/参数（此前硬拒破坏了引用后
// 本可用的 Windows 调用方，且只有 %/! 有逃生口、&|< >^+ 没有），改为强制加引号。
// 真正无法可靠转义的只有双引号（终止引用）与控制字符（换行分隔命令），仍失败关闭。
// 结尾反斜杠在引号前同样拒绝：翻倍依赖目标进程的 CRT argv 规则，对 .cmd shim 的
// cmd.exe 解析会改写路径，故不做翻倍。
// 制表符 (\u0009) 例外：它是合法空白（见下方 \s needs-quote 检查），含 tab 的
// 路径/参数应被加引号而非硬失败，故从控制字符范围中排除 \t。
// F-14/F-19: cmd.exe 即使在双引号内也会展开成对的 %VAR%（延迟展开时 !VAR!），
// 故默认拒绝「成对」的环境变量展开形态；但孤立的 % / !（如 "100%"、百分号编码
// URL 的 %20、含 ! 的合法路径段）不是展开序列，一律硬拒会破坏此前可用的调用方。
// 真正需要成对形态的字面量可显式传 { allowEnvExpansionChars: true } 承担展开语义，
// 共享 helper 不再无条件失败关闭合法输入。
const windowsShellUnsafePattern = /[\u0000-\u0008\u000a-\u001f"]/;
const windowsShellEnvExpansionPattern = /%[^%\s]+%|![^!\s]+!/;
// Quote (don't reject) anything cmd.exe could tokenize or interpret bare:
// whitespace, metacharacters & | < > ^ ( ) ; , and a leading '-' (option-like).
const windowsShellNeedsQuotePattern = /[\s&|<>^();,]|^-/;
const hasUnsafeWindowsShellChars = (value, { allowEnvExpansionChars = false } = {}) =>
  windowsShellUnsafePattern.test(value) ||
  (!allowEnvExpansionChars && windowsShellEnvExpansionPattern.test(value));
export function quoteArgsForWindowsShell(args, options = {}) {
  return args.map((arg) => {
    if (hasUnsafeWindowsShellChars(arg, options)) {
      throw new Error(`refusing to quote argument containing a double quote, control character (other than tab), cmd metacharacter, or paired %VAR%/!VAR! env expansion for cmd.exe: ${JSON.stringify(arg)}`);
    }
    if (arg === "") return '""';
    // F-38: with allowEnvExpansionChars a paired %VAR%/!VAR! is expanded by
    // cmd.exe even inside quotes, but unquoted the expanded value could split
    // or inject metacharacters — force-quote it like quoteWindowsShellCommand
    // (F-30) so the expansion stays a single token.
    const hasPairedExpansion = windowsShellEnvExpansionPattern.test(arg);
    if (windowsShellNeedsQuotePattern.test(arg) || (options.allowEnvExpansionChars && hasPairedExpansion)) {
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
export function quoteWindowsShellCommand(command, options = {}) {
  if (!command || hasUnsafeWindowsShellChars(command, options) || /\\$/.test(command)) {
    throw new Error(`refusing to run unsafe Windows shell command path: ${JSON.stringify(command)}`);
  }
  // F-29: metacharacters in a command path are quoted, not rejected (same rule as
  // args above): only embedded quotes, control chars, paired %VAR%/!VAR!
  // expansion (unless allowEnvExpansionChars) and a trailing backslash reject.
  // F-30: with allowEnvExpansionChars the caller explicitly opts into cmd.exe
  // expansion semantics; still force quotes when a paired expansion is present
  // so the expanded result stays a single token instead of silently changing
  // tokenization of a literal path.
  const hasPairedExpansion = windowsShellEnvExpansionPattern.test(command);
  return windowsShellNeedsQuotePattern.test(command) || (options.allowEnvExpansionChars && hasPairedExpansion)
    ? `"${command}"`
    : command;
}

// F-41/F-43: trusted System32 tools (where.exe, cmd.exe) must be pinned by
// absolute path under a derivable SystemRoot, never resolved by bare name
// (cwd/PATH search would run a planted where.exe/cmd.exe first). Fail closed
// (null) when no SystemRoot can be derived, the path carries paired
// %VAR%/!VAR! expansion, or an injected realpath resolver cannot resolve it
// to the expected System32/SysWOW64 location.
function normalizeWindowsAbsolutePath(value) {
  if (typeof value !== "string") return null;
  const v = value.trim().replace(/\//g, "\\").replace(/\\+$/, "");
  if (!/^[a-zA-Z]:\\/.test(v) || /%[^%\s]+%|![^!\s]+!/.test(v)) return null;
  const segments = [];
  for (const seg of v.slice(2).split("\\")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return null;
    segments.push(seg.toLowerCase());
  }
  if (segments.length < 1) return null;
  return `${v.slice(0, 2).toLowerCase()}\\${segments.join("\\")}`;
}

export function resolveTrustedWindowsSystemRoot(env = process.env) {
  const raw =
    env.SystemRoot ||
    env.windir ||
    (env.SystemDrive ? `${env.SystemDrive}\\Windows` : "");
  if (!raw) return null;
  return normalizeWindowsAbsolutePath(raw);
}

function resolveTrustedWindowsSystemTool(env, fileName, resolveRealPath, dirs = ["System32", "SysWOW64"]) {
  const root = resolveTrustedWindowsSystemRoot(env);
  if (!root) return null;
  const expected = dirs.map((d) => normalizeWindowsAbsolutePath(`${root}\\${d}\\${fileName}`)).filter(Boolean);
  if (!expected.length) return null;
  if (!resolveRealPath) return expected[0];
  const tryReal = (p) => {
    try {
      const r = resolveRealPath(p);
      return typeof r === "string" ? normalizeWindowsAbsolutePath(r) : null;
    } catch {
      return null;
    }
  };
  const expectedReal = expected.map(tryReal).filter(Boolean);
  for (const candidate of expected) {
    const resolved = tryReal(candidate);
    if (resolved && expectedReal.includes(resolved)) return candidate;
  }
  return null;
}

export function trustedWindowsWhereExePath(env = process.env, resolveRealPath = null) {
  return resolveTrustedWindowsSystemTool(env, "where.exe", resolveRealPath, ["System32", "SysWOW64"]);
}

export function trustedWindowsComSpecPath(env = process.env, resolveRealPath = null) {
  const root = resolveTrustedWindowsSystemRoot(env);
  if (!root) return null;
  const expected = ["System32", "SysWOW64"]
    .map((d) => normalizeWindowsAbsolutePath(`${root}\\${d}\\cmd.exe`))
    .filter(Boolean);
  if (env.ComSpec) {
    const given = normalizeWindowsAbsolutePath(env.ComSpec);
    if (!given) return null;
    if (!resolveRealPath) return expected.includes(given) ? given : null;
    const tryReal = (p) => {
      try {
        const r = resolveRealPath(p);
        return typeof r === "string" ? normalizeWindowsAbsolutePath(r) : null;
      } catch {
        return null;
      }
    };
    const resolved = tryReal(given);
    const expectedReal = expected.map(tryReal).filter(Boolean);
    return resolved && expectedReal.includes(resolved) ? resolved : null;
  }
  return resolveTrustedWindowsSystemTool(env, "cmd.exe", resolveRealPath);
}

// F-11 (round-2): a where-resolved pnpm.cmd/pnpm.exe must prove provenance, not
// just shape. UNC/device/drive-relative candidates and any path under a merely
// PATH-writable directory are rejected outright; only a drive-absolute local
// path under a trusted installation root is accepted for shell execution:
// explicit toolchain homes (PNPM_HOME / Volta / npm prefix), the standard
// per-user pnpm (%LOCALAPPDATA%\pnpm) and npm (%APPDATA%\npm) locations,
// admin-writable Program Files / Windows, or the directory of the running
// node.exe (where Node ships its corepack/npm pnpm shims). The unsigned .cmd
// shim cannot carry a signature check, so the trusted root is the anchor;
// env roots carrying %VAR%/!VAR! expansion are ignored (fail closed), and
// ".." segments never normalize past a root.
export function isTrustedWindowsPnpmPath(
  candidate,
  env = process.env,
  execPath = process.execPath,
  // F-24: optional resolver (e.g. fs.realpathSync) injected by the executing
  // caller. When given, candidate and roots are realpath-resolved (junctions/
  // symlinks followed) and containment is checked on resolved paths, so a
  // junction inside a trusted root pointing outside no longer passes lexically.
  // A root/candidate that fails to resolve is skipped/rejected fail-closed.
  resolveRealPath = null,
) {
  if (typeof candidate !== "string") return false;
  const normalize = (value) => {
    if (typeof value !== "string") return null;
    const v = value.trim().replace(/\//g, "\\").replace(/\\+$/, "");
    // F-23: reject only paired %VAR%/!VAR! expansion, not solitary %/! in a
    // legitimate root such as "C:\\100%tools" or "C:\\a!b".
    if (!/^[a-zA-Z]:\\/.test(v) || /%[^%\s]+%|![^!\s]+!/.test(v)) return null;
    const segments = [];
    for (const seg of v.slice(2).split("\\")) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") return null;
      segments.push(seg.toLowerCase());
    }
    return `${v.slice(0, 2).toLowerCase()}\\${segments.join("\\")}`;
  };
  const normalized = normalize(candidate);
  if (!normalized) return false;
  const basename = normalized.split("\\").pop();
  if (basename !== "pnpm.cmd" && basename !== "pnpm.exe") return false;
  const segmentCount = (p) => p.slice(3).split("\\").filter(Boolean).length;
  const segmentsOf = (p) => p.slice(3).split("\\").filter(Boolean);
  // Roots are {path, minExtra}: candidate must sit at least minExtra segments
  // below the root. F-23: a drive-only root (e.g. node.exe at C:\node.exe ->
  // root "c:") is never trusted. F-24: broad Program Files/Windows trees
  // require minExtra 2 (file inside a subdirectory, not planted at the tree
  // root); narrower explicit homes require 1.
  const roots = [];
  const addRoot = (value, minExtra = 1) => {
    const n = normalize(value);
    if (!n || segmentCount(n) < 1) return;
    roots.push({ path: n, minExtra });
  };
  addRoot(env.PNPM_HOME);
  addRoot(env.npm_config_prefix);
  if (env.LOCALAPPDATA) addRoot(`${env.LOCALAPPDATA}\\pnpm`);
  if (env.APPDATA) addRoot(`${env.APPDATA}\\npm`);
  if (env.VOLTA_HOME) addRoot(`${env.VOLTA_HOME}\\bin`);
  addRoot(env.ProgramFiles, 2);
  addRoot(env["ProgramFiles(x86)"], 2);
  addRoot(env.ProgramW6432, 2);
  // F-42: never trust the whole %SystemRoot%\Windows tree — Temp/Tasks etc.
  // are user-writable, so C:\Windows\Temp\<any>\pnpm.cmd must not pass.
  // Only the admin-writable System32/SysWOW64 dirs are trusted.
  const windowsRoot = resolveTrustedWindowsSystemRoot(env);
  if (windowsRoot) {
    addRoot(`${windowsRoot}\\System32`);
    addRoot(`${windowsRoot}\\SysWOW64`);
    // Explicit fail-closed guard for user-writable subtrees under Windows.
    const winSegs = segmentsOf(windowsRoot);
    const candSegs = segmentsOf(normalized);
    if (
      winSegs.length > 0 &&
      candSegs.length > winSegs.length &&
      winSegs.every((s, i) => candSegs[i] === s) &&
      (candSegs[winSegs.length] === "temp" || candSegs[winSegs.length] === "tasks")
    ) {
      return false;
    }
  }
  // F-39: standard package-manager installs resolved by `where` must not be
  // rejected outright (legacy smoke-all exited 1 on win32 for these layouts
  // while the split scripts worked). Chocolatey: %ChocolateyInstall%\bin
  // shims (default %SystemDrive%\ProgramData\chocolatey\bin) plus the pnpm
  // package's own tools dir a shim may resolve to. Scoop: %SCOOP% /
  // %SCOOP_GLOBAL% / %USERPROFILE%\scoop shims and the pnpm app dir they
  // resolve to. WinGet: %LOCALAPPDATA%\Microsoft\WinGet\Links symlinks and
  // the Packages tree they resolve to (machine-scope under ProgramData too).
  // Explicit env roots win; SystemDrive/ProgramData/USERPROFILE fallbacks
  // cover installs where those vars are unset in the CI shell.
  const addChocolateyRoots = (base) => {
    if (!base) return;
    addRoot(`${base}\\bin`);
    addRoot(`${base}\\lib\\pnpm\\tools`);
  };
  const addScoopRoots = (base) => {
    if (!base) return;
    addRoot(`${base}\\shims`);
    addRoot(`${base}\\apps\\pnpm`);
    addRoot(`${base}\\apps`, 2);
  };
  addChocolateyRoots(env.ChocolateyInstall);
  // F-42: ProgramData is shared/user-writable when a manager is not actually
  // installed, so SystemDrive/ProgramData-derived fallbacks are only trusted
  // when a realpath resolver demonstrably resolves the installed dir;
  // without a resolver they fail closed (explicit env roots above remain).
  const addProgramDataRoot = (value, minExtra = 1) => {
    if (!resolveRealPath) return;
    const n = normalize(value);
    if (!n) return;
    try {
      const r = resolveRealPath(value);
      if (typeof r !== "string" || !normalize(r)) return;
    } catch {
      return;
    }
    roots.push({ path: n, minExtra });
  };
  if (env.ProgramData) {
    addProgramDataRoot(`${env.ProgramData}\\chocolatey\\bin`);
    addProgramDataRoot(`${env.ProgramData}\\chocolatey\\lib\\pnpm\\tools`);
    addProgramDataRoot(`${env.ProgramData}\\scoop\\shims`);
    addProgramDataRoot(`${env.ProgramData}\\scoop\\apps\\pnpm`);
    addProgramDataRoot(`${env.ProgramData}\\Microsoft\\WinGet\\Links`);
    addProgramDataRoot(`${env.ProgramData}\\Microsoft\\WinGet\\Packages`, 2);
  }
  if (env.SystemDrive) {
    addProgramDataRoot(`${env.SystemDrive}\\ProgramData\\chocolatey\\bin`);
    addProgramDataRoot(`${env.SystemDrive}\\ProgramData\\scoop\\shims`);
    addProgramDataRoot(`${env.SystemDrive}\\ProgramData\\scoop\\apps\\pnpm`);
    addProgramDataRoot(`${env.SystemDrive}\\ProgramData\\Microsoft\\WinGet\\Links`);
    addProgramDataRoot(`${env.SystemDrive}\\ProgramData\\Microsoft\\WinGet\\Packages`, 2);
  }
  addScoopRoots(env.SCOOP);
  addScoopRoots(env.SCOOP_GLOBAL);
  if (env.USERPROFILE) addScoopRoots(`${env.USERPROFILE}\\scoop`);
  if (env.LOCALAPPDATA) {
    addRoot(`${env.LOCALAPPDATA}\\Microsoft\\WinGet\\Links`);
    addRoot(`${env.LOCALAPPDATA}\\Microsoft\\WinGet\\Packages`, 2);
  }
  const nodePath = normalize(execPath);
  if (nodePath && segmentCount(nodePath) >= 2) {
    // Directory of node.exe only when it has a real segment (not drive root).
    roots.push({ path: nodePath.slice(0, nodePath.lastIndexOf("\\")), minExtra: 1 });
  }
  const resolveOne = (p) => {
    if (!resolveRealPath) return p;
    try {
      const r = resolveRealPath(p);
      return typeof r === "string" ? normalize(r) : null;
    } catch {
      return null;
    }
  };
  const resolvedCandidate = resolveOne(normalized);
  if (!resolvedCandidate) return false;
  if (resolveRealPath && segmentsOf(resolvedCandidate).pop() !== basename) return false;
  return roots.some(({ path, minExtra }) => {
    const root = resolveOne(path);
    if (!root || segmentCount(root) < 1) return false;
    if (!resolvedCandidate.startsWith(`${root}\\`)) return false;
    return segmentCount(resolvedCandidate) - segmentCount(root) >= minExtra;
  });
}

// spawnSync 被信号终止时 status 为 null；映射为显式失败码 1（由调用方记录 signal），
// 不能用 `status ?? 1` 静默吞掉信号语义。0 表示成功。
export function spawnFailureExitCode(result) {
  // F-13: result.error（spawn 失败/timeout/maxBuffer kill 等）一律显式失败 1——
  // Node 在 buffering 失败时可能同时给出 status:0，系统一传播 status 会把子进程失败
  // 洗成成功（shim 继续下一步并最终退出 0）；error 与非零 status 共存也同样失败关闭。
  // F-21: 保留显式非零 status（2=platform-not-win32 等）以维持退出码契约/诊断；
  // 仅 status:0/null 与 error/signal 共存时映射 1，不得洗成成功，也不得塌缩为 1。
  if (typeof result.status === "number" && result.status !== 0) return result.status;
  if (result.error || result.signal) return 1;
  if (typeof result.status === "number") return result.status;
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
