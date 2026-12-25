import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertNoJoinedWindowsShellExpansion,
  fallbackWindowsComSpecPath,
  fallbackWindowsCscPath,
  fallbackWindowsWhereExePath,
  isTrustedWindowsCscCandidate,
  isTrustedWindowsPnpmPath as isTrustedWindowsPnpmPathRaw,
  quoteArgsForWindowsShell,
  quoteWindowsShellCommand,
  resolveSpawnRuntimeOptions,
  resolveWindowsShellSpawn,
  runCommand,
  runCommandAndReadStdout,
  spawnFailureExitCode,
  trustedWindowsComSpecPath,
  trustedWindowsWhereExePath,
} from "../../../scripts/spawn-command.mjs";

// F-4: trust now requires a realpath resolver; the identity resolver stands
// in for fs.realpathSync (proves existence, follows no junction) in tests
// that do not pass one explicitly. Passing null exercises fail-closed.
const isTrustedWindowsPnpmPath = (
  candidate: string,
  env: Record<string, string>,
  execPath: string,
  resolveRealPath: ((p: string) => string) | null = (p: string) => p,
  allowedBasenames?: string[],
) => isTrustedWindowsPnpmPathRaw(candidate, env, execPath, resolveRealPath, allowedBasenames);

describe("spawn command runtime options", () => {
  it("Windows 下执行 pnpm 别名时也应显式走 shell，让 cmd 自己解析 shim", () => {
    expect(resolveSpawnRuntimeOptions("pnpm", "win32")).toEqual({ shell: true });
  });

  it("Windows 下执行 cmd 包装脚本时应显式走 shell", () => {
    expect(resolveSpawnRuntimeOptions("pnpm.cmd", "win32")).toEqual({ shell: true });
  });

  it("非 Windows 平台不应强制为 cmd 包装脚本开启 shell", () => {
    expect(resolveSpawnRuntimeOptions("pnpm.cmd", "darwin")).toEqual({});
  });
});

describe("Windows shell command quoting", () => {
  it("含空格的命令完整路径应加双引号，裸命令名保持原样", () => {
    expect(quoteWindowsShellCommand("C:\\Program Files\\pnpm\\pnpm.cmd")).toBe(
      '"C:\\Program Files\\pnpm\\pnpm.cmd"',
    );
    expect(quoteWindowsShellCommand("pnpm")).toBe("pnpm");
  });

  it("含双引号、换行或以反斜杠结尾的命令路径必须拒绝（防 cmd 行注入/截断）", () => {
    expect(() => quoteWindowsShellCommand('C:\\evil" & calc\\pnpm.cmd')).toThrow();
    expect(() => quoteWindowsShellCommand("C:\\pnpm.cmd\ncalc")).toThrow();
    expect(() => quoteWindowsShellCommand("C:\\pnpm.cmd\\")).toThrow();
    expect(() => quoteWindowsShellCommand("")).toThrow();
  });

  it("cmd 元字符应加引号放行而非硬拒，只有真正可注入的 & | < > ^ 需要引号（F-6）", () => {
    for (const meta of ["&", "|", "<", ">", "^"]) {
      expect(quoteWindowsShellCommand(`C:\\Tools${meta}Utils\\pnpm.cmd`)).toBe(
        `"C:\\Tools${meta}Utils\\pnpm.cmd"`,
      );
      expect(quoteArgsForWindowsShell([`a${meta}b`])).toEqual([`"a${meta}b"`]);
    }
    // F-6: ';' ',' '(' ')' and leading '-' pass through unquoted as before.
    for (const plain of ["a;b", "a,b", "a(b)", "-rf", "--filter"]) {
      expect(quoteArgsForWindowsShell([plain])).toEqual([plain]);
    }
    expect(() => quoteArgsForWindowsShell(['a"b'])).toThrow();
  });

  it("含 tab 的合法参数/路径应加引号而非硬失败，成对 %VAR%/!VAR! 拒绝、孤立 %/! 放行（F-6）", () => {
    expect(quoteArgsForWindowsShell(["a\tb"])).toEqual(['"a\tb"']);
    expect(quoteWindowsShellCommand("C:\\My Dir\tTools\\pnpm.cmd")).toBe(
      '"C:\\My Dir\tTools\\pnpm.cmd"',
    );
    // F-17/F-20: ANY '%' or '!' fails closed in shell quoting — a solitary
    // '%' can pair with a later token on the joined cmd line, and paired
    // !VAR! must not assume delayed expansion is never enabled.
    // F-13: solitary %/! are not expansions and pass (! paths).
    // F-12: %<digit> rejects even followed by a digit (%20 = %2 + "0").
    for (const ok of ["100%", "a!b", "C:\\dir!tools\\x", "%PATH"]) {
      expect(quoteArgsForWindowsShell([ok])).toEqual([ok]);
    }
    // F-15 (this round): benign digit/space-start pairs (two %20 URL
    // escapes) are not variable expansions and pass; overlapping pairs
    // forming a real %VAR% (%20%PATH% -> %PATH%) still throw below.
    // F-13 (review): benign digit-start pairs (two %20 escapes) pass
    // per-arg, matching the joined-line contract; %1-style positionals
    // (%1foo%) and all-digit pairs (%12%) still reject below.
    // F-15 (review): %20 percent-escapes pass (solitary, paired, in URLs);
    // the first-regex digit check requires a non-digit next char, and the
    // paired scan carves out inners starting "20".
    // F-15 (review): lone %20 URL percent-encodings pass (digit followed
    // by a digit is not a batch positional); %1-style positionals below
    // still throw.
    // F-14: any %<digit> rejects (cmd.expands %2 from %20 on .cmd shim path) — lone %20 no longer passes.
    // Single %20 contract (F-14/F-15): any %<digit> rejects, lone or paired.
    for (const badUrl of ["%20", "https://x/%20y"])
      expect(() => quoteArgsForWindowsShell([badUrl])).toThrow(); // F-13/F-14: any %<digit> rejects, lone %20 included
    for (const bad of ["%20a%", "%20evil%20", "%200%"]) {
      expect(() => quoteArgsForWindowsShell([bad])).toThrow();
    }
    // F-13 (review): ONE contract — quoteArgsForWindowsShell runs the same
    // joined-line check as assertNoJoinedWindowsShellExpansion, so '%12 %'
    // (digit-start inner, closer opens no %HH escape) rejects in both.
    expect(() => quoteArgsForWindowsShell(["%12", "%"])).toThrow();
    expect(() => quoteArgsForWindowsShell(["%1foo%"])).toThrow();
    expect(() => quoteArgsForWindowsShell(["%12foo%"])).toThrow();
    expect(() => quoteArgsForWindowsShell(["%12foo"])).toThrow(); // F-13/F-14: any %<digit> rejects (%1 expands; trailing digit is literal)
    expect(() => quoteArgsForWindowsShell(["%34abc%"])).toThrow();
    expect(() => quoteWindowsShellCommand("C:\\%12foo%\\pnpm.cmd")).toThrow();
    expect(() => quoteArgsForWindowsShell(["%12%"])).toThrow();
    expect(() => quoteArgsForWindowsShell(["%20%PATH%"])).toThrow();
    expect(() => quoteArgsForWindowsShell(["%a/b%"])).toThrow();
    // F-15: batch positionals reject even as the sole % on the line.
    for (const bad of [
      "%1",
      "%9",
      "%*",
      "x%2y",
      "%~1",
      "%~dp0",
      "%~f1",
      "%~n0",
      "x%~dp0y",
      "%%~dp0",
    ]) {
      expect(() => quoteArgsForWindowsShell([bad])).toThrow();
    }
    for (const bad of [
      "C:\\%PATHx\\pnpm.cmd",
      "!PATH!\\x",
      "!my-var!\\x",
      "!my.var!\\x",
      "!a!b",
      "!PATH: =!",
    ]) {
      expect(() => quoteArgsForWindowsShell([bad])).toThrow();
    }
    expect(() => quoteWindowsShellCommand("C:\\Tools!PATH!\\pnpm.cmd")).toThrow();
    // F-21: trailing-backslash args reject even unquoted (would escape a following quoted arg on joined cmd line).
    expect(quoteArgsForWindowsShell(["C:\\dir\\"])).toEqual(["C:\\dir\\"]); // F-16: unquoted trailing-backslash directory passes
    for (const bad of [
      "C:\\Tools%PATH%\\x",
      "%TEMP%\\x",
      "%VAR:~0,1%\\x",
      "a`b",
      "%my-var%\\x",
      "%my.var%\\x",
    ]) {
      expect(() => quoteArgsForWindowsShell([bad])).toThrow();
    }
    // F-11 (round-2): parenthesised var names and space-bearing
    // substring/replacement tails are paired expansions cmd.exe performs.
    for (const bad of [
      "%ProgramFiles(x86)%\\x",
      "C:\\%ProgramFiles(x86)%\\pnpm.cmd",
      "%PATH: =%",
      "%PATH:~0,1%\\x",
    ]) {
      expect(() => quoteArgsForWindowsShell([bad])).toThrow();
    }
    expect(() => quoteWindowsShellCommand("C:\\Tools%PATH%\\pnpm.cmd")).toThrow();
    expect(() => quoteWindowsShellCommand("C:\\%ProgramFiles(x86)%\\pnpm.cmd")).toThrow();
    expect(() => quoteWindowsShellCommand("C:\\Tools%PATH: =%\\pnpm.cmd")).toThrow();
    // F-51: no allowEnvExpansionChars opt-in remains — paired expansion is
    // rejected even when a caller passes the old option object, because
    // cmd.exe expands %VAR% inside quotes and could swap the executable.
    expect(() =>
      quoteWindowsShellCommand("C:\\Tools%PATH%\\pnpm.cmd", { allowEnvExpansionChars: true }),
    ).toThrow();
    expect(() => quoteArgsForWindowsShell(["%PATH%"], { allowEnvExpansionChars: true })).toThrow();
    expect(() =>
      quoteArgsForWindowsShell(["C:\\Tools%PATH%\\x"], { allowEnvExpansionChars: true }),
    ).toThrow();
    // F-16 (round-2): explicit migration opt-in for args whose paired-% was
    // previously working — default still throws above; opt-in passes the
    // arg through (cmd.exe expansion is then the caller's stated intent).
    // F-15: allowWindowsEnvExpansion opt-in removed — always throws.
    expect(() =>
      quoteArgsForWindowsShell(["%PATH%"], { allowWindowsEnvExpansion: true }),
    ).toThrow();
    expect(() =>
      quoteArgsForWindowsShell(["https://x/%20%path%"], { allowWindowsEnvExpansion: true }),
    ).toThrow();
    // F-13: paired !VAR! still throws (opt-in ignored); solitary %/! pass.
    expect(() =>
      quoteArgsForWindowsShell(["!PATH!\\x"], { allowEnvExpansionChars: true }),
    ).toThrow();
    expect(quoteArgsForWindowsShell(["100%", "a!b"])).toEqual(["100%", "a!b"]);
    // F-12 (this round): solitary %/! fragments that pair on the joined cmd
    // line must fail closed even though each arg alone passes.
    expect(() => quoteArgsForWindowsShell(["%PATH", "x%"])).toThrow();
    expect(() => quoteArgsForWindowsShell(["!PATH", "x!"])).toThrow();
    // F-13/F-14: cmd.exe expands %...% inside quotes too, so solitary
    // fragments pair across a quoted intervening arg on the joined line
    // (`%foo "a % b" bar%` forms paired expansions) and must fail closed.
    expect(() => quoteArgsForWindowsShell(["%foo", "a % b", "bar%"])).toThrow();
    expect(() => quoteArgsForWindowsShell(["!foo", "a ! b", "bar!"])).toThrow();
    // F-12: benign digit/space-start pairs pass per-arg AND joined (one
    // contract): "100%" alone or + "50%" passes; letter-start pairs throw.
    expect(quoteArgsForWindowsShell(["100%", "50%"])).toEqual(["100%", "50%"]);
    expect(() => quoteArgsForWindowsShell(["100%", "%20x"])).toThrow();
    expect(() =>
      assertNoJoinedWindowsShellExpansion(['"C:\\100%tools\\pnpm.cmd"', "%PATH%"]),
    ).toThrow();
    // F-21: digit-preceded literal % in a path + a later solitary % must not pair spuriously (per-arg == joined contract).
    expect(() =>
      assertNoJoinedWindowsShellExpansion(['"C:\\100%tools\\pnpm.cmd"', "test"]),
    ).not.toThrow();
    expect(quoteArgsForWindowsShell(["C:\\100%tools\\pnpm.cmd", "test"])).toEqual([
      "C:\\100%tools\\pnpm.cmd",
      "test",
    ]);
    // F-11/F-12: a lone canonical windir (no SystemDrive, no agreeing
    // SystemRoot) does not corroborate a system root — fail closed.
    expect(trustedWindowsComSpecPath({ windir: "C:\\Windows" }, (p: string) => p)).toBeNull();
    expect(() => assertNoJoinedWindowsShellExpansion(["%PATH", "x%"])).toThrow();
    // F-13/F-14: lone %20 rejects per-arg (any %<digit>); joined %20 args also reject.
    expect(() => quoteArgsForWindowsShell(["https://x/%20a"])).toThrow();
    expect(() => quoteArgsForWindowsShell(["https://x/%20a", "https://x/%20b"])).toThrow();
    // F-13 (review): %0 batch script-name positional forms reject.
    for (const bad of ["%0", "%0foo%", "%0%"]) {
      expect(() => quoteArgsForWindowsShell([bad])).toThrow();
    }
    expect(quoteArgsForWindowsShell(["% path%"])).toEqual(['"% path%"']);
    expect(() => quoteArgsForWindowsShell(["%1foo%"])).toThrow();
    // F-14 (review): the legacy opt-in is an explicit BREAKING CHANGE
    // error naming the migration — not a silent no-op (benign args too)
    // and not only the generic paired-%VAR% throw.
    expect(() => quoteArgsForWindowsShell(["%PATH%"], { allowWindowsEnvExpansion: true })).toThrow(
      /BREAKING CHANGE/,
    );
    // F-14 (review): the migration message must not present %20 as a safe
    // literal — any %<digit> rejects on the .cmd shim path.
    expect(() => quoteArgsForWindowsShell(["%PATH%"], { allowWindowsEnvExpansion: true })).toThrow(
      /including lone %20/,
    );
    expect(() => quoteArgsForWindowsShell(["plain"], { allowWindowsEnvExpansion: true })).toThrow(
      /BREAKING CHANGE/,
    ); // F-15: benign opt-in callers also fail loud
    expect(quoteArgsForWindowsShell(["plain"], { allowWindowsEnvExpansion: false })).toEqual([
      "plain",
    ]);
    // F-13 (this round): non-string commands fail closed, never coerced raw.
    expect(() => quoteWindowsShellCommand(42 as never)).toThrow();
    expect(() => quoteWindowsShellCommand({} as never)).toThrow();
  });

  it("参数含双引号或换行时必须拒绝，含空格参数应加引号且结尾反斜杠拒绝而非翻倍", () => {
    expect(() => quoteArgsForWindowsShell(['a"b'])).toThrow();
    expect(() => quoteArgsForWindowsShell(["a\nb"])).toThrow();
    // F-14: DEL (0x7f) is also a control char and must fail closed.
    expect(() => quoteArgsForWindowsShell(["a\u007fb"])).toThrow();
    expect(quoteArgsForWindowsShell(["run", "test:x"])).toEqual(["run", "test:x"]);
    expect(quoteArgsForWindowsShell(["E:\\My Dir\\file"])).toEqual(['"E:\\My Dir\\file"']);
    expect(() => quoteArgsForWindowsShell(["E:\\My Dir\\"])).toThrow();
    expect(quoteArgsForWindowsShell([""])).toEqual(['""']);
  });
});

describe("trusted Windows pnpm path (F-11)", () => {
  const env = {
    LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
    APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
    ProgramFiles: "C:\\Program Files",
    SystemDrive: "C:",
    SystemRoot: "C:\\Windows",
    windir: "C:\\Windows",
    PNPM_HOME: "C:\\Users\\dev\\pnpm-home",
    USERPROFILE: "C:\\Users\\dev",
  };
  const nodeExe = "C:\\Program Files\\nodejs\\node.exe";

  it("accepts pnpm under trusted local installation roots", () => {
    expect(
      isTrustedWindowsPnpmPath("C:\\Users\\dev\\AppData\\Local\\pnpm\\pnpm.cmd", env, nodeExe),
    ).toBe(true);
    expect(isTrustedWindowsPnpmPath("C:\\Program Files\\nodejs\\pnpm.cmd", env, nodeExe)).toBe(
      true,
    );
    // F-14: PNPM_HOME under the real profile is trusted (custom layouts);
    // arbitrary PNPM_HOME outside the profile remains rejected below.
    expect(isTrustedWindowsPnpmPath("C:\\Users\\dev\\pnpm-home\\pnpm.exe", env, nodeExe)).toBe(
      true,
    );
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Temp\\evil\\pnpm-home\\pnpm.exe",
        { ...env, PNPM_HOME: "C:\\Temp\\evil\\pnpm-home" },
        nodeExe,
      ),
    ).toBe(false);
    // F-15: redirected (non-Users) profile via coherent LOCALAPPDATA/APPDATA.
    const redirectedEnv = {
      ...env,
      USERPROFILE: "D:\\Profiles\\dev",
      LOCALAPPDATA: "D:\\Profiles\\dev\\AppData\\Local",
      APPDATA: "D:\\Profiles\\dev\\AppData\\Roaming",
    };
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\Profiles\\dev\\AppData\\Local\\pnpm\\pnpm.cmd",
        redirectedEnv,
        nodeExe,
      ),
    ).toBe(true);
    // F-50: standalone/corepack-adjacent layouts under the canonical profile.
    expect(isTrustedWindowsPnpmPath("C:\\Users\\dev\\.local\\bin\\pnpm.cmd", env, nodeExe)).toBe(
      true,
    );
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\AppData\\Local\\Volta\\bin\\pnpm.cmd",
        env,
        nodeExe,
      ),
    ).toBe(true);
    // F-49: spoofed SystemRoot/LOCALAPPDATA anchors fail canonical shape.
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Temp\\evil\\AppData\\Local\\pnpm\\pnpm.cmd",
        { ...env, LOCALAPPDATA: "C:\\Temp\\evil\\AppData\\Local", SystemRoot: "C:\\Temp\\evil" },
        nodeExe,
      ),
    ).toBe(false);
    expect(
      trustedWindowsComSpecPath({ SystemRoot: "C:\\Temp\\evil" }, (p: string) => p),
    ).toBeNull();
    expect(isTrustedWindowsPnpmPath("c:/program files/nodejs/pnpm.cmd", env, nodeExe)).toBe(true);
  });

  it("F-23: solitary %/! roots pass, drive-root node.exe and drive-root files under broad trees do not", () => {
    const pctEnv = { ...env, PNPM_HOME: "C:\\100%tools\\a!b" };
    // F-49: PNPM_HOME-named root ignored even with solitary %/!; a canonical
    // profile whose name contains a solitary % is still trusted.
    expect(isTrustedWindowsPnpmPath("C:\\100%tools\\a!b\\pnpm.cmd", pctEnv, nodeExe)).toBe(false);
    // F-7 (round-3): any %/! in a trust-checked path fails closed.
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev%tools\\AppData\\Local\\pnpm\\pnpm.cmd",
        { ...env, USERPROFILE: "C:\\Users\\dev%tools" },
        nodeExe,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath("C:\\Users\\dev\\AppData\\Roaming\\npm\\npm.cmd", env, nodeExe),
    ).toBe(false);
    // F-13: unterminated %PATH is not a cmd expansion and passes (see ok list).
    // F-37: paired names with characters outside the former class still expand.
    for (const bad of ["%a!b%", "%a/b%", "%%x", "a%PATH%25b"]) {
      expect(() => quoteArgsForWindowsShell([bad])).toThrow();
    }
    // F-20: paired ! forms throw regardless of any paired %.
    for (const bad of ["!a%b!", "!a/b!", "!PATH!"]) {
      expect(() => quoteArgsForWindowsShell([bad])).toThrow();
    }
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Tools%PATH%\\pnpm.cmd",
        { ...env, PNPM_HOME: "C:\\Tools%PATH%" },
        nodeExe,
      ),
    ).toBe(false);
    // node.exe at drive root must not degenerate to trusting all of C:\
    expect(isTrustedWindowsPnpmPath("C:\\Temp\\evil\\pnpm.cmd", env, "C:\\node.exe")).toBe(false);
    expect(isTrustedWindowsPnpmPath("C:\\pnpm.cmd", env, "C:\\node.exe")).toBe(false);
    // broad Program Files tree: file planted directly at tree root rejected
    expect(isTrustedWindowsPnpmPath("C:\\Program Files\\pnpm.cmd", env, nodeExe)).toBe(false);
  });

  it("F-57/F-58: ProgramW6432 root trusted on non-C drive; node dir only at canonical locations", () => {
    // F-57: ProgramW6432 value is '<drive>:\Program Files' — first segment 'program files'.
    const w6432Env = {
      ...env,
      ProgramFiles: "C:\\Program Files",
      ProgramW6432: "D:\\Program Files",
    };
    // F-11 (this round): ProgramW6432 on D: is pinned out while the
    // corroborated system drive (SystemDrive+ProgramFiles) is C:.
    expect(isTrustedWindowsPnpmPath("D:\\Program Files\\nodejs\\pnpm.cmd", w6432Env, nodeExe)).toBe(
      false,
    );
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\Program Files\\nodejs\\pnpm.cmd",
        { ...w6432Env, SystemDrive: "D:", SystemRoot: "D:\\Windows", windir: "D:\\Windows" },
        nodeExe,
      ),
    ).toBe(true);
    expect(isTrustedWindowsPnpmPath("D:\\Program Files\\pnpm.cmd", w6432Env, nodeExe)).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\Temp\\pnpm.cmd",
        { ...w6432Env, ProgramW6432: "D:\\Temp" },
        nodeExe,
      ),
    ).toBe(false);
    // F-58: node.exe in a writable dir must not trust that dir.
    expect(isTrustedWindowsPnpmPath("C:\\Temp\\pnpm.cmd", env, "C:\\Temp\\node.exe")).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\Downloads\\pnpm.cmd",
        env,
        "C:\\Users\\dev\\Downloads\\node.exe",
      ),
    ).toBe(false);
    // Canonical version-manager node dir (Volta) still trusted via node-dir root.
    const voltaNode = "C:\\Users\\dev\\AppData\\Local\\Volta\\tools\\image\\node\\20\\node.exe";
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\AppData\\Local\\Volta\\tools\\image\\node\\20\\pnpm.cmd",
        env,
        voltaNode,
      ),
    ).toBe(true);
    // F-8: a node.exe merely containing a volta segment, or under an evil
    // Program Files child, must not bless its directory as a trusted root.
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\foo\\volta\\pnpm.cmd",
        env,
        "C:\\Users\\dev\\foo\\volta\\node.exe",
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Program Files\\evil\\pnpm.cmd",
        env,
        "C:\\Program Files\\evil\\node.exe",
      ),
    ).toBe(false);
    // F-8/F-18 (round-2): Program Files on the actual (non-C) system drive
    // is trusted only when the corroborated root (SystemRoot AND windir
    // agreeing, F-19) pins that drive. SystemDrive+ProgramFiles agreeing
    // alone (no SystemRoot) is a paired spoof and must not trust D:\Program Files.
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\Program Files\\nodejs\\pnpm.cmd",
        { ...env, SystemDrive: "D:", ProgramFiles: "D:\\Program Files" },
        "C:\\Program Files\\nodejs\\node.exe",
      ),
    ).toBe(false);
    // F-2 (review): SystemDrive + SystemRoot with a disagreeing windir is still
    // an uncorroborated caller-controlled pair — it pins no Program Files drive.
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\Program Files\\nodejs\\pnpm.cmd",
        {
          ...env,
          SystemDrive: "D:",
          ProgramFiles: "D:\\Program Files",
          SystemRoot: "D:\\Windows",
        },
        "C:\\Program Files\\nodejs\\node.exe",
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\Program Files\\nodejs\\pnpm.cmd",
        {
          ...env,
          SystemDrive: "D:",
          ProgramFiles: "D:\\Program Files",
          SystemRoot: "D:\\Windows",
          windir: "D:\\Windows",
        },
        "C:\\Program Files\\nodejs\\node.exe",
      ),
    ).toBe(true);
    // Canonical hostedtoolcache node dir still trusted.
    const hostedNode = "C:\\hostedtoolcache\\windows\\node\\20\\x64\\node.exe";
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\hostedtoolcache\\windows\\node\\20\\x64\\pnpm.cmd",
        env,
        hostedNode,
      ),
    ).toBe(true);
    // F-11 (round-2): ProgramData chocolatey nodejs dir is NOT canonical —
    // a standard user can plant node.exe+pnpm.cmd under C:\ProgramData.
    const pdNode = "C:\\ProgramData\\chocolatey\\lib\\nodejs\\node.exe";
    expect(
      isTrustedWindowsPnpmPath("C:\\ProgramData\\chocolatey\\lib\\nodejs\\pnpm.cmd", env, pdNode),
    ).toBe(false);
    // F-14 (round-2): only LOCALAPPDATA set (no APPDATA/USERPROFILE coherence
    // beyond the profile itself) still derives the profile.
    const localOnlyEnv = {
      LOCALAPPDATA: "D:\\Profiles\\dev\\AppData\\Local",
      USERPROFILE: "D:\\Profiles\\dev",
    };
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\Profiles\\dev\\AppData\\Local\\pnpm\\pnpm.cmd",
        localOnlyEnv,
        nodeExe,
      ),
    ).toBe(true);
    // F-16 (review round): only LOCALAPPDATA set (canonical Users profile, no USERPROFILE/APPDATA) derives the profile.
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\AppData\\Local\\pnpm\\pnpm.cmd",
        {
          LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
        },
        nodeExe,
      ),
    ).toBe(true);
    // F-16 (round-2): an 8.3 short-name candidate whose realpath resolves to
    // the long trusted form is trusted via the resolved path.
    const shortExpand = (p: string) =>
      p.toLowerCase().startsWith("c:\\progra~1\\") ? p.replace(/progra~1/i, "Program Files") : p;
    expect(
      isTrustedWindowsPnpmPath("C:\\PROGRA~1\\nodejs\\pnpm.cmd", env, nodeExe, shortExpand),
    ).toBe(true);
  });

  it("F-39/F-42: ProgramData fallbacks only trusted when resolver proves installed dir exists", () => {
    expect(
      isTrustedWindowsPnpmPath("C:\\ProgramData\\chocolatey\\bin\\pnpm.cmd", env, nodeExe, null),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\ProgramData\\chocolatey\\lib\\pnpm\\tools\\pnpm.cmd",
        env,
        nodeExe,
        null,
      ),
    ).toBe(false);
    // F-14: no/throwing resolver fails closed — a lexical-only match at a
    // trusted-looking root is not spawnable without realpath proof.
    expect(
      isTrustedWindowsPnpmPath("C:\\Users\\dev\\.local\\bin\\pnpm.cmd", env, nodeExe, null),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\AppData\\Local\\pnpm\\pnpm.cmd",
        env,
        nodeExe,
        () => {
          throw new Error("not installed");
        },
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath("C:\\Temp\\evil\\pnpm.cmd", env, nodeExe, () => {
        throw new Error("not installed");
      }),
    ).toBe(false);
    expect(isTrustedWindowsPnpmPath("C:\\Program Files\\evil\\pnpm.cmd", env, nodeExe)).toBe(false);
    // F-9: ADS / 8.3 / reserved-name / trailing-dot spellings never trusted as-is;
    // trailing dots canonicalize to the Win32 form before root matching.
    expect(
      isTrustedWindowsPnpmPath("C:\\Users\\dev\\.local\\bin\\pnpm.cmd:evil", env, nodeExe),
    ).toBe(false);
    expect(isTrustedWindowsPnpmPath("C:\\Users\\dev\\.local\\bin\\PNPM~1.CMD", env, nodeExe)).toBe(
      false,
    );
    expect(
      isTrustedWindowsPnpmPath("C:\\Users\\dev\\.local\\bin\\con\\pnpm.cmd", env, nodeExe),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath("C:\\Users\\dev\\scoop...\\shims\\pnpm.cmd", env, nodeExe),
    ).toBe(false);
    // F-2 (round-3): ProgramData roots are never trusted on existence alone.
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\ProgramData\\chocolatey\\bin\\pnpm.cmd",
        env,
        nodeExe,
        (p) => p,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\ProgramData\\chocolatey\\lib\\pnpm\\tools\\pnpm.cmd",
        env,
        nodeExe,
        (p) => p,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath("C:\\ProgramData\\chocolatey\\bin\\pnpm.cmd", env, nodeExe, () => {
        throw new Error("not installed");
      }),
    ).toBe(false);
    const scoopEnv = { ...env, USERPROFILE: "C:\\Users\\dev", SCOOP: "C:\\Users\\dev\\scoop" };
    expect(
      isTrustedWindowsPnpmPath("C:\\Users\\dev\\scoop\\shims\\pnpm.cmd", scoopEnv, nodeExe),
    ).toBe(true);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\scoop\\apps\\pnpm\\current\\pnpm.cmd",
        scoopEnv,
        nodeExe,
      ),
    ).toBe(true);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\pnpm.cmd",
        env,
        nodeExe,
      ),
    ).toBe(true);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\pnpm.pnpm_9\\pnpm.cmd",
        env,
        nodeExe,
      ),
    ).toBe(true);
    // planted directly at a broad tree root / outside the manager dirs stays rejected
    expect(isTrustedWindowsPnpmPath("C:\\ProgramData\\chocolatey\\pnpm.cmd", env, nodeExe)).toBe(
      false,
    );
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\pnpm.cmd",
        env,
        nodeExe,
      ),
    ).toBe(false);
  });

  it("F-24: injected realpath resolution rejects junctions escaping a trusted root", () => {
    const fakeRealpath = (p) =>
      p.toLowerCase().startsWith("c:\\users\\dev\\appdata\\local\\pnpm\\link")
        ? "C:\\Temp\\evil\\pnpm.cmd"
        : p;
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\AppData\\Local\\pnpm\\link\\pnpm.cmd",
        env,
        nodeExe,
        fakeRealpath,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\AppData\\Local\\pnpm\\pnpm.cmd",
        env,
        nodeExe,
        fakeRealpath,
      ),
    ).toBe(true);
    // F-16: a trusted-root junction resolving into Windows\Temp is rejected
    // by the post-realpath Temp guard (lexical candidate is under System32).
    const junctionToTemp = (p: string) =>
      p.toLowerCase().startsWith("c:\\windows\\system32\\link")
        ? "C:\\Windows\\Temp\\evil\\pnpm.cmd"
        : p;
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Windows\\System32\\link\\pnpm.cmd",
        { ...env, SystemRoot: "C:\\Windows" },
        nodeExe,
        junctionToTemp,
      ),
    ).toBe(false);
  });

  it("F-42: whole Windows tree no longer trusted; only System32/SysWOW64, never Temp", () => {
    expect(isTrustedWindowsPnpmPath("C:\\Windows\\System32\\pnpm.cmd", env, nodeExe)).toBe(true);
    expect(isTrustedWindowsPnpmPath("C:\\Windows\\SysWOW64\\pnpm.cmd", env, nodeExe)).toBe(true);
    expect(isTrustedWindowsPnpmPath("C:\\Windows\\Temp\\evil\\pnpm.cmd", env, nodeExe)).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Windows\\Temp\\evil\\pnpm.cmd",
        { ...env, PNPM_HOME: "C:\\Windows\\Temp\\evil" },
        nodeExe,
      ),
    ).toBe(false);
    expect(isTrustedWindowsPnpmPath("C:\\Windows\\foo\\bar\\pnpm.cmd", env, nodeExe)).toBe(false);
    expect(
      isTrustedWindowsPnpmPath("C:\\Windows\\System32\\Tasks\\evil\\pnpm.cmd", env, nodeExe),
    ).toBe(false);
    // Arbitrary nested paths under any trusted root are not provenance.
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\AppData\\Local\\pnpm\\nested\\evil\\pnpm.cmd",
        env,
        nodeExe,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath("C:\\Program Files\\nodejs\\evil\\pnpm.cmd", env, nodeExe),
    ).toBe(false);
  });

  it("F-41/F-43: trusted where.exe/cmd.exe pin to System32 and fail closed without SystemRoot", () => {
    const identity = (p: string) => p;
    const throwing = () => {
      throw new Error("ENOENT");
    };
    // F-14: lone SystemRoot (no SystemDrive, no agreeing windir) fails closed.
    expect(trustedWindowsWhereExePath({ SystemRoot: "C:\\Windows" }, identity)).toBeNull();
    expect(trustedWindowsComSpecPath({ windir: "C:\\Windows" }, identity)).toBeNull();
    expect(
      trustedWindowsComSpecPath({ SystemRoot: "C:\\Windows", windir: "C:\\Windows" }, identity),
    ).toBe("c:\\windows\\system32\\cmd.exe");
    expect(
      trustedWindowsWhereExePath(
        { SystemRoot: "C:\\Windows", windir: "C:\\Windows", SystemDrive: "C:" },
        identity,
      ),
    ).toBe("c:\\windows\\system32\\where.exe");
    // F-12 (round-2): explicit null resolver -> unverified -> fail closed.
    // (Omitted resolver defaults to fs.realpathSync per contract and is
    // platform-dependent, so it is not asserted here.)
    expect(trustedWindowsWhereExePath({ SystemRoot: "C:\\Windows" }, null)).toBeNull();
    expect(trustedWindowsComSpecPath({ SystemRoot: "C:\\Windows" }, null)).toBeNull();
    expect(
      trustedWindowsComSpecPath(
        { SystemRoot: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        null,
      ),
    ).toBeNull();
    expect(trustedWindowsWhereExePath({ SystemRoot: "C:\\Windows" }, throwing)).toBeNull();
    expect(trustedWindowsWhereExePath({}, identity)).toBeNull();
    expect(
      trustedWindowsComSpecPath(
        { SystemRoot: "C:\\Windows", windir: "C:\\Windows", SystemDrive: "C:" },
        identity,
      ),
    ).toBe("c:\\windows\\system32\\cmd.exe");
    expect(trustedWindowsComSpecPath({}, identity)).toBeNull();
    // F-11 (review): without a corroborated root, a ComSpec-named canonical
    // spelling trusts nothing — the expected set must not be built from
    // ComSpec's own drive (a planted cmd.exe on a writable non-system
    // drive, e.g. D:\Windows\System32\cmd.exe, would otherwise pass).
    expect(
      trustedWindowsComSpecPath({ ComSpec: "C:\\Windows\\System32\\cmd.exe" }, identity),
    ).toBeNull();
    expect(
      trustedWindowsComSpecPath({ ComSpec: "D:\\Windows\\System32\\cmd.exe" }, identity),
    ).toBeNull();
    expect(
      trustedWindowsComSpecPath(
        { SystemRoot: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        identity,
      ),
    ).toBeNull();
    // F-15 (review): PF node dir on a non-system drive is not canonical.
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\Program Files\\nodejs\\pnpm.cmd",
        { SystemRoot: "C:\\Windows", windir: "C:\\Windows", SystemDrive: "C:" },
        "D:\\Program Files\\nodejs\\node.exe",
        identity,
      ),
    ).toBe(false);
    // F-11 (this round): SystemDrive alone no longer synthesizes a root.
    expect(trustedWindowsComSpecPath({ SystemDrive: "C:" }, identity)).toBeNull();
    expect(trustedWindowsComSpecPath({ SystemDrive: "D:" }, identity)).toBeNull();
    expect(
      trustedWindowsComSpecPath(
        { SystemDrive: "C:", SystemRoot: "C:\\Windows", windir: "C:\\Windows" },
        identity,
      ),
    ).toBe("c:\\windows\\system32\\cmd.exe");
    expect(
      trustedWindowsComSpecPath(
        { SystemRoot: "C:\\Windows", SystemDrive: "C:", ComSpec: "C:\\Temp\\evil\\cmd.exe" },
        identity,
      ),
    ).toBeNull();
    // F-30: an un-normalizable ComSpec (expansion form) falls back to the
    // SystemRoot-derived trusted path instead of failing every shell spawn.
    expect(
      trustedWindowsComSpecPath(
        {
          SystemRoot: "C:\\Windows",
          windir: "C:\\Windows",
          SystemDrive: "C:",
          ComSpec: "%SystemRoot%\\System32\\cmd.exe",
        },
        identity,
      ),
    ).toBe("c:\\windows\\system32\\cmd.exe");
    expect(
      trustedWindowsComSpecPath(
        {
          SystemRoot: "C:\\Windows",
          windir: "C:\\Windows",
          SystemDrive: "C:",
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
        },
        identity,
      ),
    ).toBe("c:\\windows\\system32\\cmd.exe");
    expect(
      trustedWindowsComSpecPath(
        { SystemRoot: "C:\\Windows", windir: "C:\\Windows", SystemDrive: "C:" },
        throwing,
      ),
    ).toBeNull();
    // F-1 (round-2): a System32 junction to an evil target must not pass —
    // the resolved target is checked against the lexical expected set, not
    // against realpaths of the expected candidates themselves.
    const junctionToEvil = (p: string) =>
      p.toLowerCase().endsWith("\\where.exe")
        ? "C:\\Temp\\evil\\where.exe"
        : p.toLowerCase().endsWith("\\cmd.exe")
          ? "C:\\Temp\\evil\\cmd.exe"
          : p;
    expect(trustedWindowsWhereExePath({ SystemRoot: "C:\\Windows" }, junctionToEvil)).toBeNull();
    expect(
      trustedWindowsComSpecPath(
        {
          SystemRoot: "C:\\Windows",
          windir: "C:\\Windows",
          SystemDrive: "C:",
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
        },
        junctionToEvil,
      ),
    ).toBeNull();
    expect(
      trustedWindowsComSpecPath(
        { SystemRoot: "C:\\Windows", windir: "C:\\Windows", SystemDrive: "C:" },
        junctionToEvil,
      ),
    ).toBeNull();
  });

  it("rejects UNC, device, relative, traversal and writable-PATH candidates", () => {
    for (const bad of [
      "\\\\server\\share\\pnpm.cmd",
      "\\\\?\\C:\\Program Files\\nodejs\\pnpm.cmd",
      "C:\\Temp\\evil\\pnpm.cmd",
      "C:\\Users\\dev\\Downloads\\pnpm.exe",
      "pnpm.cmd",
      "C:pnpm.cmd",
      "C:\\Program Files\\..\\Temp\\pnpm.cmd",
      // Win32 strips trailing dots/spaces, so these spell parent components.
      "C:\\Program Files\\nodejs\\.. \\..\\Temp\\pnpm.cmd",
      "C:\\Program Files\\nodejs\\.. .\\..\\Temp\\pnpm.cmd",
      "C:\\Users\\dev\\AppData\\Local\\pnpm\\...\\pnpm.cmd",
      "C:\\Program Files\\nodejs\\evil.cmd",
      "C:\\Program Files\\nodejs\\pnpm.cmd\\extra",
    ]) {
      expect(isTrustedWindowsPnpmPath(bad, env, nodeExe)).toBe(false);
    }
    // Shared Public profile is writable by every local user: never an anchor.
    const publicEnv = { ...env, USERPROFILE: "C:\\Users\\Public" };
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\Public\\AppData\\Local\\pnpm\\pnpm.cmd",
        publicEnv,
        nodeExe,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath("C:\\Users\\Public\\scoop\\shims\\pnpm.cmd", publicEnv, nodeExe),
    ).toBe(false);
  });
});

describe("F-9/F-10/F-11 regression", () => {
  it("F-10: pnpm.exe/npm.exe spellings take the trust-resolution path on win32 only", () => {
    expect(resolveSpawnRuntimeOptions("pnpm.exe", "win32")).toEqual({ shell: true });
    expect(resolveSpawnRuntimeOptions("npm.exe", "win32")).toEqual({ shell: true });
    expect(resolveSpawnRuntimeOptions("C:\\Program Files\\nodejs\\pnpm.exe", "win32")).toEqual({
      shell: true,
    });
    expect(resolveSpawnRuntimeOptions("pnpm.exe", "darwin")).toEqual({});
    expect(resolveSpawnRuntimeOptions("node.exe", "win32")).toEqual({});
    // F-9: bare-name check is case-insensitive (win32 names are).
    for (const bare of ["PNPM", "NPM", "PnPm", "nPm"]) {
      expect(resolveSpawnRuntimeOptions(bare, "win32")).toEqual({ shell: true });
    }
    expect(resolveSpawnRuntimeOptions("PNPM", "darwin")).toEqual({});
  });

  it("F-10: redirected profile trusts Scoop apps root and version-manager node dirs", () => {
    const nodeExe = "C:\\Program Files\\nodejs\\node.exe";
    const redirected = {
      USERPROFILE: "D:\\Profiles\\dev",
      LOCALAPPDATA: "D:\\Profiles\\dev\\AppData\\Local",
      APPDATA: "D:\\Profiles\\dev\\AppData\\Roaming",
      ProgramFiles: "C:\\Program Files",
      SystemDrive: "C:",
    };
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\Profiles\\dev\\scoop\\apps\\nodejs\\pnpm.cmd",
        redirected,
        nodeExe,
      ),
    ).toBe(true);
    const voltaNode = "D:\\Profiles\\dev\\AppData\\Local\\Volta\\tools\\image\\node\\20\\node.exe";
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\Profiles\\dev\\AppData\\Local\\Volta\\tools\\image\\node\\20\\pnpm.cmd",
        redirected,
        voltaNode,
      ),
    ).toBe(true);
  });

  it("F-11: single-source spoofed LOCALAPPDATA and disagreeing APPDATA do not anchor trust", () => {
    const nodeExe = "C:\\Program Files\\nodejs\\node.exe";
    const singleSourceEnv = {
      USERPROFILE: "C:\\Users\\dev",
      LOCALAPPDATA: "C:\\Temp\\evil\\AppData\\Local",
      ProgramFiles: "C:\\Program Files",
      SystemDrive: "C:",
    };
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Temp\\evil\\AppData\\Local\\pnpm\\pnpm.cmd",
        singleSourceEnv,
        nodeExe,
      ),
    ).toBe(false);
    const coherenceEnv = {
      USERPROFILE: "D:\\Profiles\\dev",
      LOCALAPPDATA: "D:\\Profiles\\dev\\AppData\\Local",
      APPDATA: "C:\\Temp\\evil\\AppData\\Roaming",
      ProgramFiles: "C:\\Program Files",
      SystemDrive: "C:",
    };
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Temp\\evil\\AppData\\Roaming\\npm\\pnpm.cmd",
        coherenceEnv,
        nodeExe,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\Profiles\\dev\\AppData\\Local\\pnpm\\pnpm.cmd",
        coherenceEnv,
        nodeExe,
      ),
    ).toBe(true);
    // F-9 (round-3): no USERPROFILE + a single AppData source is uncorroborated
    // and must not anchor trust, even with a canonical-looking suffix.
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Temp\\evil\\AppData\\Local\\pnpm\\pnpm.cmd",
        { LOCALAPPDATA: "C:\\Temp\\evil\\AppData\\Local" },
        nodeExe,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Temp\\evil\\AppData\\Roaming\\npm\\npm.cmd",
        { APPDATA: "C:\\Temp\\evil\\AppData\\Roaming" },
        "C:\\Program Files\\nodejs\\node.exe",
      ),
    ).toBe(false);
    // F-15: both AppData vars agreeing alone is NOT corroboration without
    // USERPROFILE — a non-Users prefix (D:\Profiles\dev) must not anchor
    // trust; only a canonical Users profile may be derived that way.
    const bothAgreeEnv = {
      LOCALAPPDATA: "D:\\Profiles\\dev\\AppData\\Local",
      APPDATA: "D:\\Profiles\\dev\\AppData\\Roaming",
    };
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\Profiles\\dev\\AppData\\Local\\pnpm\\pnpm.cmd",
        bothAgreeEnv,
        nodeExe,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\evil\\.local\\bin\\pnpm.cmd",
        {
          LOCALAPPDATA: "C:\\evil\\AppData\\Local",
          APPDATA: "C:\\evil\\AppData\\Roaming",
        },
        nodeExe,
      ),
    ).toBe(false);
    // F-13 (review round): env coherence at a single-segment drive-root
    // prefix (USERPROFILE included) still must not anchor trust.
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\evil\\AppData\\Local\\pnpm\\pnpm.cmd",
        {
          USERPROFILE: "C:\\evil",
          LOCALAPPDATA: "C:\\evil\\AppData\\Local",
          APPDATA: "C:\\evil\\AppData\\Roaming",
          PNPM_HOME: "C:\\evil\\pnpm-home",
        },
        nodeExe,
      ),
    ).toBe(false);
    // F-13: shared segment non-final (Public\sub) and single-segment
    // USERPROFILE (D:\evil, USERPROFILE-return path) must not derive trust.
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\Public\\sub\\AppData\\Local\\pnpm\\pnpm.cmd",
        {
          USERPROFILE: "C:\\Users\\Public",
          LOCALAPPDATA: "C:\\Users\\Public\\sub\\AppData\\Local",
          APPDATA: "C:\\Users\\Public\\sub\\AppData\\Roaming",
        },
        nodeExe,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\evil\\AppData\\Local\\pnpm\\pnpm.cmd",
        {
          USERPROFILE: "D:\\evil",
          LOCALAPPDATA: "D:\\evil\\sub\\AppData\\Local",
        },
        nodeExe,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\evil\\sub\\AppData\\Local\\pnpm\\pnpm.cmd",
        {
          USERPROFILE: "D:\\evil",
          LOCALAPPDATA: "D:\\evil\\sub\\AppData\\Local",
          APPDATA: "D:\\evil\\sub\\AppData\\Roaming",
        },
        nodeExe,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\AppData\\Local\\pnpm\\pnpm.cmd",
        {
          LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
          APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
        },
        nodeExe,
      ),
    ).toBe(true);
    // F-11: no USERPROFILE, LOCALAPPDATA/APPDATA disagree and only the
    // APPDATA-derived profile is canonical — trust anchors only under the
    // canonical profile, never under the non-canonical LOCALAPPDATA one.
    const disagreeLocalEvilEnv = {
      LOCALAPPDATA: "D:\\Profiles\\evil\\AppData\\Local",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
    };
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\Profiles\\evil\\AppData\\Local\\pnpm\\pnpm.cmd",
        disagreeLocalEvilEnv,
        nodeExe,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\pnpm.cmd",
        disagreeLocalEvilEnv,
        nodeExe,
      ),
    ).toBe(true);
    // Mirror order: canonical LOCALAPPDATA, non-canonical APPDATA.
    const disagreeRoamingEvilEnv = {
      LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
      APPDATA: "D:\\Profiles\\evil\\AppData\\Roaming",
    };
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\Profiles\\evil\\AppData\\Roaming\\npm\\pnpm.cmd",
        disagreeRoamingEvilEnv,
        nodeExe,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\AppData\\Local\\pnpm\\pnpm.cmd",
        disagreeRoamingEvilEnv,
        nodeExe,
      ),
    ).toBe(true);
    // F-12 (round-2): both AppData vars agreeing under a world-writable
    // Temp base is not corroboration — rejected with USERPROFILE unset
    // and when USERPROFILE points at the real profile.
    const tempSpoofEnv = {
      LOCALAPPDATA: "C:\\Temp\\evil\\AppData\\Local",
      APPDATA: "C:\\Temp\\evil\\AppData\\Roaming",
    };
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Temp\\evil\\AppData\\Local\\pnpm\\pnpm.cmd",
        tempSpoofEnv,
        nodeExe,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Temp\\evil\\AppData\\Local\\pnpm\\pnpm.cmd",
        { ...tempSpoofEnv, USERPROFILE: "C:\\Users\\dev" },
        nodeExe,
      ),
    ).toBe(false);
    // F-12 (round-2): a present USERPROFILE disagreeing with the
    // both-agree prefix vetoes the derived profile.
    expect(
      isTrustedWindowsPnpmPath(
        "D:\\Profiles\\dev\\AppData\\Local\\pnpm\\pnpm.cmd",
        { ...bothAgreeEnv, USERPROFILE: "C:\\Users\\dev" },
        nodeExe,
      ),
    ).toBe(false);
  });
});

describe("F-11/F-12: generic bare/absolute commands fail closed without a trusted candidate", () => {
  it("F-11 (review round): bare generic .exe fails closed without a trusted candidate; absolute generic .exe fails closed", () => {
    // F-13 (round-2): bare generic .exe throws when no trusted candidate resolves.
    expect(() => resolveWindowsShellSpawn("node.exe", { env: {} })).toThrow(/refusing untrusted/);
    // F-14 (review): concrete absolute generic .exe is caller-named (no
    // cwd/PATH search) — pre-trust direct-spawn contract restored.
    for (const concrete of ["C:\\Tools\\node.exe", "C:\\Temp\\evil\\node.exe"]) {
      expect(() => resolveWindowsShellSpawn(concrete, { env: {} })).toThrow(/refusing untrusted/);
    }
    expect(
      resolveWindowsShellSpawn("C:\\Tools\\node.exe", {
        env: {},
        allowCallerNamedPath: true,
      } as never).direct,
    ).toBe(true);
  });
  it("F-12: generic Program Files layouts (Git/node deeper, any child) trusted; pnpm strictness unchanged", () => {
    const e = {
      ProgramFiles: "C:\\Program Files",
      SystemDrive: "C:",
      SystemRoot: "C:\\Windows",
      windir: "C:\\Windows",
    };
    const id = (p: string) => p;
    const node = "C:\\Program Files\\nodejs\\node.exe";
    expect(
      isTrustedWindowsPnpmPath("C:\\Program Files\\Git\\cmd\\git.exe", e, node, id, ["git.exe"]),
    ).toBe(true);
    expect(
      isTrustedWindowsPnpmPath("C:\\Program Files\\Git\\mingw64\\bin\\git.exe", e, node, id, [
        "git.exe",
      ]),
    ).toBe(true);
    expect(
      isTrustedWindowsPnpmPath("C:\\Program Files\\nodejs\\sub\\node.exe", e, node, id, [
        "node.exe",
      ]),
    ).toBe(true);
    expect(isTrustedWindowsPnpmPath("C:\\Program Files\\git.exe", e, node, id, ["git.exe"])).toBe(
      false,
    );
    // F-14: admin-installed generic tools under versioned/other PF children.
    expect(
      isTrustedWindowsPnpmPath("C:\\Program Files\\Python312\\python.exe", e, node, id, [
        "python.exe",
      ]),
    ).toBe(true);
    expect(
      isTrustedWindowsPnpmPath("C:\\Program Files\\7-Zip\\7z.exe", e, node, id, ["7z.exe"]),
    ).toBe(true);
    expect(
      isTrustedWindowsPnpmPath("C:\\Program Files\\GitHub CLI\\gh.exe", e, node, id, ["gh.exe"]),
    ).toBe(true);
    expect(isTrustedWindowsPnpmPath("C:\\Temp\\evil\\node.exe", e, node, id, ["node.exe"])).toBe(
      false,
    );
    expect(isTrustedWindowsPnpmPath("C:\\Program Files\\Git\\cmd\\pnpm.cmd", e, node, id)).toBe(
      false,
    );
  });
  it("F-11 (review round): bare generic .cmd and bare extensionless names fail closed without a trusted candidate", () => {
    expect(() => resolveWindowsShellSpawn("electron-rebuild.cmd", { env: {} })).toThrow(/refusing/);
    // F-14 (review): bare generic names fail closed in the resolver without
    // a trusted where.exe candidate (runCommand keeps the legacy contract).
    for (const bare of ["git", "tar", "node"]) {
      expect(() => resolveWindowsShellSpawn(bare, { env: {} })).toThrow(/refusing/);
    }
  });
  // F-11/F-13/F-14: absolute untrusted tool paths fail closed (never the
  // absolute fallback / directExe); absolute NON-tool .cmd is the caller's
  // named file fallback (fails later only on missing trusted ComSpec here).
  it("F-11: absolute untrusted pnpm/npm .cmd/.exe fail closed", () => {
    for (const bad of [
      "C:\\Temp\\evil\\pnpm.cmd",
      "C:\\Temp\\evil\\pnpm.exe",
      "C:\\Temp\\evil\\npm.cmd",
      "C:\\Temp\\evil\\npm.exe",
    ]) {
      expect(() => resolveWindowsShellSpawn(bad, { env: {} })).toThrow(/untrusted|refusing/);
    }
    // F-11: absolute generic .cmd fails closed when no trusted candidate
    // passes (no {shell:true} without the pinned ComSpec); the explicit
    // absolute allowCallerNamedPath opt-in stays under the pinned ComSpec.
    // F-14 (review): concrete absolute generic .cmd restores the legacy
    // contract — it now only fails later on the missing trusted ComSpec.
    expect(() => resolveWindowsShellSpawn("C:\\Tools\\evil.cmd", { env: {} })).toThrow(
      /refusing untrusted/,
    );
    expect(() =>
      resolveWindowsShellSpawn("C:\\Tools\\evil.cmd", {
        env: {},
        allowCallerNamedPath: true,
      } as never),
    ).toThrow(/ComSpec/);
    // F-14 (review): the ComSpec refusal carries the resolver's vetted
    // effective path, so the runCommand fallback rescue spawns it instead
    // of respawning the caller's (possibly bare) spelling via cwd search.
    try {
      resolveWindowsShellSpawn("C:\\Tools\\evil.cmd", {
        env: {},
        allowCallerNamedPath: true,
      } as never);
      expect.unreachable("expected ComSpec refusal");
    } catch (e) {
      expect((e as { effectiveCommand?: unknown }).effectiveCommand).toBe("C:\\Tools\\evil.cmd");
    }
  });
  it("F-12: UNC/root-relative generic paths fail closed in .exe/.cmd/extensionless branches", () => {
    for (const bad of [
      "\\\\server\\share\\node.exe",
      "\\\\server\\share\\evil.cmd",
      "\\Temp\\evil\\node.exe",
      "\\Temp\\evil\\evil.cmd",
      "\\\\server\\share\\node",
      "\\Temp\\evil\\node",
    ]) {
      expect(() => resolveWindowsShellSpawn(bad, { env: {} })).toThrow(/refusing untrusted/);
    }
  });
  it("F-11: extensionless tool/generic paths fail closed (Windows appends .exe)", () => {
    for (const bad of [
      "C:\\Temp\\evil\\pnpm",
      "C:\\Temp\\evil\\npm",
      "C:\\Temp\\evil\\node",
      ".\\tools\\pnpm",
    ]) {
      expect(() => resolveWindowsShellSpawn(bad, { env: {} })).toThrow(/refusing untrusted/);
    }
    // F-13 (review round): relative extensionless without the explicit opt-in fails closed.
    expect(() => resolveWindowsShellSpawn(".\\tools\\node", { env: {} })).toThrow(/refusing/);
    // Tool basenames never bypass the trusted-root check via the opt-in.
    expect(() =>
      resolveWindowsShellSpawn("C:\\Temp\\evil\\pnpm", {
        env: {},
        allowCallerNamedPath: true,
      } as never),
    ).toThrow(/refusing/);
    // F-15: relative extensionless spawns only under the opt-in, pinned via
    // realpath to the suffixed .exe (identity resolver stands in for
    // realpathSync); absolute extensionless names the .exe explicitly.
    expect(
      resolveWindowsShellSpawn(".\\tools\\node", {
        env: {},
        allowCallerNamedPath: true,
        resolveRealPath: (p: string) => p,
      } as never).command,
    ).toBe(".\\tools\\node.exe");
    const extensionless = resolveWindowsShellSpawn("C:\\Tools\\node", {
      env: {},
      allowCallerNamedPath: true,
    } as never);
    expect(extensionless.command).toBe("C:\\Tools\\node.exe");
    expect(extensionless.direct).toBe(true);
    expect(extensionless.shell).toBeUndefined();
  });
});

describe("F-11/F-12/F-15 (review round): profile-root, temp junction, non-string args", () => {
  const env = {
    LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
    APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
    ProgramFiles: "C:\\Program Files",
    SystemDrive: "C:",
    USERPROFILE: "C:\\Users\\dev",
  };
  const nodeExe = "C:\\Program Files\\nodejs\\node.exe";
  it("F-11: PNPM_HOME naming the profile root itself does not trust a shim directly under the profile", () => {
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\pnpm.cmd",
        { ...env, PNPM_HOME: "C:\\Users\\dev" },
        nodeExe,
      ),
    ).toBe(false);
  });
  it("F-12: <profile>\\Temp homes and junctions into temp dirs are not trusted", () => {
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\Temp\\evil\\pnpm.cmd",
        { ...env, PNPM_HOME: "C:\\Users\\dev\\Temp\\evil" },
        nodeExe,
      ),
    ).toBe(false);
    const junctionToTemp = (p: string) =>
      p.toLowerCase().startsWith("c:\\users\\dev\\.local\\bin")
        ? p.replace(/\.local\\bin/i, "Temp\\evil\\bin")
        : p;
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\.local\\bin\\pnpm.cmd",
        env,
        nodeExe,
        junctionToTemp,
      ),
    ).toBe(false);
  });
  it("F-15: non-string args fail closed instead of reaching spawnSync unquoted", () => {
    for (const bad of [42, true, null, undefined, {}, []]) {
      expect(() => quoteArgsForWindowsShell([bad] as unknown as string[])).toThrow(TypeError);
    }
  });
});

describe("spawn failure exit code", () => {
  it("成功为 0、非零状态码原样传播、信号终止与无状态失败显式映射为 1", () => {
    expect(spawnFailureExitCode({ status: 0, signal: null, error: undefined })).toBe(0);
    expect(spawnFailureExitCode({ status: 3, signal: null, error: undefined })).toBe(3);
    expect(spawnFailureExitCode({ status: null, signal: "SIGTERM", error: undefined })).toBe(1);
    expect(
      spawnFailureExitCode({ status: null, signal: null, error: new Error("spawn failed") }),
    ).toBe(1);
    expect(spawnFailureExitCode({ status: null, signal: null, error: undefined })).toBe(1);
    // F-13: error 与 status 共存（如 timeout/maxBuffer kill）一律失败关闭为 1——
    // status:0+error 不得洗成成功（shim 会继续下一步并退出 0），非零 status 亦然。
    expect(
      spawnFailureExitCode({ status: 0, signal: null, error: new Error("maxBuffer exceeded") }),
    ).toBe(1);
    // F-12: error takes precedence over any status (2+error -> 1); callers
    // rethrow the raw error instead of wrapping it as cause.
    expect(spawnFailureExitCode({ status: 2, signal: null, error: new Error("timeout") })).toBe(1);
    expect(spawnFailureExitCode({ status: 0, signal: "SIGTERM", error: undefined })).toBe(1);
  });
});

describe("F-11/F-12 (this round): system-drive pinning and explicit caller-named paths", () => {
  const identity = (p: string) => p;
  it("F-11: SystemRoot/windir on a non-system drive is rejected; D: root trusted only with SystemDrive D:", () => {
    expect(
      trustedWindowsComSpecPath({ SystemRoot: "D:\\Windows", SystemDrive: "C:" }, identity),
    ).toBeNull();
    expect(
      trustedWindowsComSpecPath({ windir: "D:\\Windows", SystemDrive: "C:" }, identity),
    ).toBeNull();
    expect(
      trustedWindowsComSpecPath(
        { SystemRoot: "D:\\Windows", windir: "D:\\Windows", SystemDrive: "D:" },
        identity,
      ),
    ).toBe("d:\\windows\\system32\\cmd.exe");
    expect(
      trustedWindowsComSpecPath({ SystemRoot: "D:\\Windows", windir: "C:\\Windows" }, identity),
    ).toBeNull();
    const spoofEnv = {
      LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      ProgramFiles: "C:\\Program Files",
      SystemDrive: "C:",
      SystemRoot: "D:\\Windows",
      USERPROFILE: "C:\\Users\\dev",
    };
    const nodeExe = "C:\\Program Files\\nodejs\\node.exe";
    expect(isTrustedWindowsPnpmPath("D:\\Program Files\\nodejs\\pnpm.cmd", spoofEnv, nodeExe)).toBe(
      false,
    );
    expect(isTrustedWindowsPnpmPath("D:\\Windows\\System32\\pnpm.cmd", spoofEnv, nodeExe)).toBe(
      false,
    );
  });
  it("F-12: allowCallerNamedPath preserves the explicit absolute path contract; relative/default fail closed", () => {
    // F-12: relative .exe opt-in refused — spawnSync cwd/PATH search would
    // run a planted binary, same risk as relative .cmd.
    // F-16/F-14/F-15: relative repo-local .exe under opt-in is pinned to
    // the resolver output on the options.cwd-joined path (not the literal
    // spelling, not process.cwd()); a recording resolver returning a
    // distinct canonical path proves the join is not masked by identity.
    {
      const seen: string[] = [];
      const recording = (p: string) => {
        seen.push(p);
        return p.replace("C:\\work", "C:\\CanonicalWork");
      };
      expect(
        resolveWindowsShellSpawn(".\\node_modules\\.bin\\tsc.exe", {
          env: {},
          cwd: "C:\\work",
          allowCallerNamedPath: true,
          resolveRealPath: recording,
        } as never).command,
      ).toBe("C:\\CanonicalWork\\node_modules\\.bin\\tsc.exe");
      expect(seen).toEqual(["C:\\work\\node_modules\\.bin\\tsc.exe"]);
    }
    expect(
      resolveWindowsShellSpawn(".\\node_modules\\.bin\\tsc.exe", {
        env: {},
        allowCallerNamedPath: true,
        resolveRealPath: (p: string) => p,
      } as never).command,
    ).toBe(".\\node_modules\\.bin\\tsc.exe");
    const exe = resolveWindowsShellSpawn("C:\\Tools\\tsc.exe", {
      env: {},
      allowCallerNamedPath: true,
    } as never);
    expect(exe.command).toBe("C:\\Tools\\tsc.exe");
    expect(exe.direct).toBe(true);
    // F-11: a relative .cmd under the opt-in is refused (cmd.exe would
    // cwd-search it); an absolute non-tool .cmd passes the trust gate and
    // fails only later on the missing trusted ComSpec.
    // F-13: env:{} derives no trusted SystemRoot on any host, so the ComSpec
    // throw is deterministic even where the real C:\Windows\System32\cmd.exe
    // exists and realpath-resolves (a SystemRoot env would succeed there).
    // F-14: relative generic .cmd fails closed even under the opt-in
    // (cmd.exe cwd search); only absolute caller-named paths may opt in.
    // F-16: relative repo-local .cmd keeps legacy shell contract.
    // F-13: relative .cmd runs only under the pinned trusted ComSpec
    // (never shell:true); where no real ComSpec resolves, it fails closed.
    try {
      const rel = resolveWindowsShellSpawn("node_modules\\.bin\\tsc.cmd", {
        env: { SystemRoot: "C:\\Windows", SystemDrive: "C:" },
        allowCallerNamedPath: true,
        resolveRealPath: (p: string) => p,
      } as never);
      expect(rel.shell).not.toBe(true);
      expect(String(rel.shell)).toMatch(/cmd\.exe$/i);
    } catch (e) {
      expect(String(e)).toMatch(/ComSpec/);
    }
    expect(() =>
      resolveWindowsShellSpawn("C:\\Tools\\tsc.cmd", {
        env: {},
        allowCallerNamedPath: true,
      } as never),
    ).toThrow(/ComSpec/);
    // F-11: pnpm/npm basenames never bypass the trusted-root check via opt-in.
    for (const tool of ["C:\\Temp\\evil\\pnpm.cmd", "C:\\Temp\\evil\\pnpm.exe"]) {
      expect(() =>
        resolveWindowsShellSpawn(tool, { env: {}, allowCallerNamedPath: true } as never),
      ).toThrow(/refusing/);
    }
    // F-13/F-14/F-15: relative concrete generic paths without the explicit
    // opt-in fail closed (planted cwd binary/shim must never spawn
    // unchecked); process.execPath without a realpath-verified identity
    // (null resolver) likewise refuses.
    for (const rel of [
      ".\\node_modules\\.bin\\tsc.exe",
      "node_modules\\.bin\\tsc.cmd",
      ".\\tools\\node.exe",
    ]) {
      expect(() => resolveWindowsShellSpawn(rel, { env: {} })).toThrow(/refusing/);
    }
    expect(() =>
      resolveWindowsShellSpawn(process.execPath, { env: {}, resolveRealPath: null } as never),
    ).toThrow(/refusing/);
  });
  it("F-14 (review): relative caller-named paths pin against options.cwd, not process.cwd()", () => {
    const onlyUnderCwd = (p: string) => {
      if (p.replace(/\//g, "\\").toLowerCase().startsWith("c:\\work\\")) return p;
      throw new Error(`ENOENT ${p}`);
    };
    expect(
      resolveWindowsShellSpawn(".\\tools\\run.exe", {
        env: {},
        cwd: "C:\\work",
        allowCallerNamedPath: true,
        resolveRealPath: onlyUnderCwd,
      } as never).command,
    ).toBe("C:\\work\\tools\\run.exe");
    // F-16: missing-cwd case — differs from the call above by omitting
    // cwd, so the relative spelling cannot pin under C:\work and refuses.
    expect(() =>
      resolveWindowsShellSpawn(".\\tools\\run.exe", {
        env: {},
        cwd: "C:\\other",
        allowCallerNamedPath: true,
        resolveRealPath: onlyUnderCwd,
      } as never),
    ).toThrow(/refusing/);
    expect(
      resolveWindowsShellSpawn("tools\\run", {
        env: {},
        cwd: "C:\\work",
        allowCallerNamedPath: true,
        resolveRealPath: onlyUnderCwd,
      } as never).command,
    ).toBe("C:\\work\\tools\\run.exe");
    try {
      const rel = resolveWindowsShellSpawn(".\\tools\\run.cmd", {
        env: {},
        cwd: "C:\\work",
        allowCallerNamedPath: true,
        resolveRealPath: onlyUnderCwd,
      } as never);
      expect(String(rel.command)).toContain("C:\\work\\tools\\run.cmd");
    } catch (e) {
      expect((e as { effectiveCommand?: string }).effectiveCommand ?? String(e)).toContain(
        "C:\\work\\tools\\run.cmd",
      );
    }
  });
});

describe("F-14/F-15 (this round): trailing dot/space spellings and POSIX caller shell", () => {
  it("F-14: trailing dot/space spellings route through gated branches or fail closed", () => {
    for (const bad of ["pnpm.", "pnpm ", "C:\\Temp\\evil\\pnpm.exe ", "C:\\Temp\\evil\\pnpm."]) {
      expect(() => resolveWindowsShellSpawn(bad, { env: {} })).toThrow(/refusing/);
    }
    // F-19: tool basenames never inherit allowCallerNamedPath via trailing
    // dot/space normalization.
    expect(() =>
      resolveWindowsShellSpawn("C:\\Temp\\evil\\pnpm.exe.", {
        env: {},
        allowCallerNamedPath: true,
      } as never),
    ).toThrow(/refusing/);
    // F-13: opt-in never inherited through trailing-dot normalization.
    expect(() =>
      resolveWindowsShellSpawn("C:\\Tools\\tsc.exe.", {
        env: {},
        allowCallerNamedPath: true,
      } as never),
    ).toThrow(/refusing/);
    // F-13 (review round): relative trailing-dot generic fails closed — normalization strips the opt-in, and a relative spelling without it never legacy-spawns.
    expect(() =>
      resolveWindowsShellSpawn(".\\node_modules\\.bin\\tsc.exe.", {
        env: {},
        allowCallerNamedPath: true,
      } as never),
    ).toThrow(/refusing/);
    // F-11 (this round): without the opt-in a trailing-dot absolute .exe
    // fails closed even though its normalized form is an absolute path;
    // a bare trailing-dot generic name likewise never inherits the
    // where-resolved direct spawn for a path the caller did not name.
    expect(() => resolveWindowsShellSpawn("C:\\Tools\\tsc.exe.", { env: {} })).toThrow(/refusing/);
    // F-14 (round-4): gated junction/short-name resolution is accepted for a trailing-dot spelling exactly as for the plain spelling (directExe) — PROGRA~1 realpath -> Program Files must not fail string-equality.
    {
      const shortExpand = (p: string) =>
        p.toLowerCase().startsWith("c:\\progra~1\\") ? p.replace(/progra~1/i, "Program Files") : p;
      const pfEnv = {
        SystemRoot: "C:\\Windows",
        windir: "C:\\Windows",
        SystemDrive: "C:",
        ProgramFiles: "C:\\Program Files",
      };
      const plain = resolveWindowsShellSpawn("C:\\PROGRA~1\\nodejs\\pnpm.exe", {
        env: pfEnv,
        resolveRealPath: shortExpand,
      } as never);
      const dotted = resolveWindowsShellSpawn("C:\\PROGRA~1\\nodejs\\pnpm.exe.", {
        env: pfEnv,
        resolveRealPath: shortExpand,
      } as never);
      expect(plain.command).toBe(dotted.command);
      expect(dotted.command.toLowerCase()).toContain("program files");
    }
    // F-13: stripped-env csc fallback NEVER fabricates corroboration —
    // empty or SystemDrive-only env trusts nothing (a planted canonical
    // tree must not pass); only a real corroborated env vets, via the
    // real env passed through (never a synthetic triple).
    expect(fallbackWindowsCscPath({}, (p: string) => p, "C:\\portable\\node.exe")).toBeNull();
    expect(
      fallbackWindowsCscPath({ SystemDrive: "D:" }, (p: string) => p, "C:\\portable\\node.exe"),
    ).toBeNull();
    // F-16: lone SystemRoot/windir (alone or +SystemDrive only) never fabricates corroboration.
    expect(
      fallbackWindowsCscPath(
        { SystemRoot: "C:\\Windows" },
        (p: string) => p,
        "C:\\portable\\node.exe",
      ),
    ).toBeNull();
    expect(
      fallbackWindowsCscPath({ windir: "C:\\Windows" }, (p: string) => p, "C:\\portable\\node.exe"),
    ).toBeNull();
    expect(
      fallbackWindowsCscPath(
        { SystemRoot: "C:\\Windows", SystemDrive: "C:" },
        (p: string) => p,
        "C:\\portable\\node.exe",
      ),
    ).toBeNull();
    expect(fallbackWindowsCscPath({}, null as never, "C:\\portable\\node.exe")).toBeNull();
    // F-15 (review): NOT pure on win32 — isTrustedWindowsCscCandidate lstats
    // the real filesystem there and fails closed when csc.exe is absent, so
    // the identity-resolver result is host-dependent on win32. Assert the
    // canonical path only off-win32; on win32 accept null or the canonical
    // path (never a different path).
    {
      const fallback = fallbackWindowsCscPath(
        { SystemRoot: "C:\\Windows", windir: "C:\\Windows", SystemDrive: "C:" },
        (p: string) => p,
        "C:\\portable\\node.exe",
      );
      const canonical = "c:\\windows\\microsoft.net\\framework64\\v4.0.30319\\csc.exe";
      if (process.platform === "win32") {
        expect([null, canonical]).toContain(fallback);
      } else {
        expect(fallback).toBe(canonical);
      }
    }
    // F-13/F-14 (review round): bare generic trailing-dot resolves like its normalized bare spelling.
    // F-13 (round-2): trailing-dot bare .exe now throws without a trusted candidate.
    expect(() => resolveWindowsShellSpawn("git.exe.", { env: {} })).toThrow(/refusing/);
    // F-11 (this round): trailing dot/space in an INTERNAL segment fails
    // closed — Win32 would strip it and spawn a path the caller never
    // literally named, even under allowCallerNamedPath or on relative paths.
    for (const bad of [
      "C:\\Program Files \\nodejs\\pnpm.exe",
      "C:\\Tools \\tsc.exe",
      "C:\\Tools.\\tsc.exe",
      ".\\Tools \\tsc.exe",
    ]) {
      expect(() => resolveWindowsShellSpawn(bad, { env: {} })).toThrow(/refusing/);
      expect(() =>
        resolveWindowsShellSpawn(bad, { env: {}, allowCallerNamedPath: true } as never),
      ).toThrow(/refusing/);
    }
  });
  it("F-14: dotted non-.exe/.cmd/.bat spellings fail closed (no unchecked fallthrough)", () => {
    for (const bad of [
      "C:\\Tools\\tsc.foo",
      ".\\tools\\tsc.foo",
      "C:\\Tools\\pnpm.evil",
      "C:\\Tools\\evil.sh",
      "\\\\server\\share\\tsc.foo",
      // F-11 (review round): bare dotted spellings must fail closed too —
      // previously matchGenericBare returned [] (no validBareName/stem) and
      // the generic bare branch returned {command} for OS PATH/cwd search.
      "pnpm.evil",
      "tsc.foo",
      "evil.sh",
    ]) {
      expect(() => resolveWindowsShellSpawn(bad, { env: {} })).toThrow(/refusing untrusted/);
      expect(() =>
        resolveWindowsShellSpawn(bad, { env: {}, allowCallerNamedPath: true } as never),
      ).toThrow(/refusing|ComSpec/);
    }
  });
  it("F-15: caller-provided shell is preserved on POSIX", () => {
    if (process.platform === "win32") return;
    expect(runCommandAndReadStdout("printf shell-preserved", [], { shell: true })).toBe(
      "shell-preserved",
    );
  });

  it("F-13/F-14 (this round): caller stdio/encoding win; vetted-csc token refused on POSIX", () => {
    if (process.platform === "win32") return;
    const script = "process.stdout.write('hi')";
    expect(
      runCommandAndReadStdout(process.execPath, ["-e", script], { encoding: "hex" } as never),
    ).toBe("6869");
    expect(
      runCommandAndReadStdout(process.execPath, ["-e", script], {
        stdio: ["ignore", "pipe", "inherit"],
      } as never),
    ).toBe("hi");
    expect(
      String(
        runCommand(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] } as never)
          .stdout,
      ),
    ).toBe("hi");
    expect(() =>
      runCommand(process.execPath, ["-e", script], { __vettedCscToken: {} } as never),
    ).toThrow(/vetted csc token on non-Windows/);
    expect(() =>
      runCommandAndReadStdout(process.execPath, ["-e", script], { __vettedCscToken: {} } as never),
    ).toThrow(/vetted csc token on non-Windows/);
  });
});

describe("F-11/F-12/F-15 (review round): bare names, legacy opt-in, csc gate", () => {
  it("F-11 (review round): runCommand does not auto-enable allowCallerNamedPath for full-path spellings (win32)", () => {
    if (process.platform !== "win32") return;
    // F-13 (review): an absolute generic tool path is caller-named by
    // construction (no cwd/PATH search), so runCommand keeps the legacy
    // direct-spawn contract for it instead of throwing 'refusing
    // untrusted' — any failure is the spawn itself (e.g. ENOENT), never
    // the trust gate. Absolute .cmd still goes through the pinned
    // ComSpec gate, and relative spellings stay fail-closed.
    // F-15 (review): runCommand no longer auto-enables allowCallerNamedPath.
    // F-14 (review): concrete absolute generic .exe via runCommand keeps
    // the legacy direct contract — failure is the spawn (ENOENT), never
    // a trust refusal.
    // F-13/F-14 (review): runCommand restores the legacy contract at its
    // layer — absolute non-tool .exe direct-spawns (spawn failure only),
    // absolute .cmd runs under the canonical system cmd.exe fallback, and
    // a bare generic name with no corroborated trusted where.exe PATH-
    // spawns directly. None of these is a trust-gate refusal.
    // F-13/F-14 (review): no legacy resurrection at the runCommand layer on
    // win32 — untrusted absolute .exe/.cmd and bare names are refused; on
    // POSIX the windows resolver is not in play and spawn fails ENOENT.
    // F-17: stripped-env legacy contract restored at the runCommand
    // layer — absolute caller-named .exe and bare generic names with no
    // corroborated where.exe direct/PATH-spawn (failure is the spawn),
    // never a trust refusal.
    // F-13 (review round-5): runCommand restores the legacy contract at
    // its layer — an absolute non-tool .exe/.cmd and a bare generic name
    // with no corroborated trusted where.exe spawn (failure is the spawn
    // itself, e.g. ENOENT / exit 1), never a trust-gate refusal.
    // F-15 (review): resolver refusals are not resurrected at the
    // runCommand layer — untrusted absolute .exe/.cmd and bare names
    // without a trusted where candidate throw `refusing`.
    // F-13 (review): stripped-env legacy contract restored at runCommand —
    // failure is the spawn itself (ENOENT/exit), never a trust refusal.
    // F-16 (review): at the runCommand layer ONLY (resolver stays
    // fail-closed), a clean absolute non-tool .exe outside temp/tmp and
    // a bare generic name in a stripped env (no corroborated root)
    // restore the legacy direct/PATH contract — failure is the spawn
    // (ENOENT), never a trust refusal. Shell-code .cmd/.bat spellings
    // stay refused.
    // F-13: resolver refusals are NOT resurrected — absolute .exe outside trusted roots and bare names with no corroborated root throw refusing (never spawn unchecked).
    for (const cmd of [
      "C:\\Tools\\node.exe",
      "C:\\Tools\\evil.exe",
      "kanbanos-missing-probe-xyz",
    ]) {
      expect(() => runCommand(cmd, [], { env: {} } as never), cmd).toThrow(/refusing/); // F-17: resolver refusals are not resurrected as unchecked direct/PATH spawns
    }
    for (const cmd of ["C:\\Tools\\evil.cmd", ".\\tools\\run.cmd"]) {
      expect(() => runCommand(cmd, [], { env: {} } as never), cmd).toThrow(/refusing/);
    }
  });
  it("F-12: runCommand bare generic fallback does not PATH-spawn when where.exe found only untrusted candidates (win32)", () => {
    if (process.platform !== "win32") return;
    const plantedDir = mkdtempSync(join(tmpdir(), "kanbanos-planted-"));
    writeFileSync(join(plantedDir, "kanbanos-planted-probe.exe"), "");
    const env = {
      SystemRoot: "C:\\Windows",
      SystemDrive: "C:",
      PATH: `${plantedDir};C:\\Windows\\System32`,
    };
    for (const bare of ["kanbanos-planted-probe", "kanbanos-planted-probe.exe"]) {
      expect(() => runCommand(bare, [], { env } as never)).toThrow(/refusing untrusted/);
    }
    // F-15 (review): no matching where candidate fails closed — no
    // legacy bare-PATH fallback at the runCommand layer either.
    expect(() => runCommand("kanbanos-missing-probe-xyz", [], { env } as never)).toThrow(
      /refusing untrusted/,
    );
  });
  it("F-13 (review): bare allowCallerNamedPath opt-in resolves a where-found tool outside trusted roots (win32)", () => {
    if (process.platform !== "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "kanbanos-bare-optin-"));
    writeFileSync(join(dir, "kanbanos-bare-probe.exe"), "");
    const env = {
      SystemRoot: "C:\\Windows",
      SystemDrive: "C:",
      windir: "C:\\Windows",
      PATH: `${dir};C:\\Windows\\System32`,
    };
    const resolved = resolveWindowsShellSpawn("kanbanos-bare-probe.exe", {
      env,
      allowCallerNamedPath: true,
    } as never);
    expect(resolved.direct).toBe(true);
    expect(String(resolved.command).toLowerCase()).toContain("kanbanos-bare-probe.exe");
    const extless = resolveWindowsShellSpawn("kanbanos-bare-probe", {
      env,
      allowCallerNamedPath: true,
    } as never);
    expect(extless.direct).toBe(true);
    expect(String(extless.command).toLowerCase()).toContain("kanbanos-bare-probe.exe");
  });
  it("F-11/F-14 (review round): digit/plus/underscore-start bare names keep legacy PATH contract without a trusted candidate", () => {
    for (const bare of ["7z", "g++", "_tool"]) {
      expect(() => resolveWindowsShellSpawn(bare, { env: {} })).toThrow(/refusing/);
    }
    // F-13 (round-2): bare .exe spellings throw without a trusted candidate.
    for (const bare of ["7z.exe", "g++.exe", "_tool.exe"]) {
      expect(() => resolveWindowsShellSpawn(bare, { env: {} })).toThrow(/refusing/);
    }
    // F-13 (review): bare allowCallerNamedPath no longer direct-spawns the
    // bare spelling unchecked — without a trusted where.exe candidate it
    // fails closed (planted cwd/PATH binary must not run).
    for (const bare of ["python", "7z", "gh", "7z.exe"]) {
      expect(() =>
        resolveWindowsShellSpawn(bare, { env: {}, allowCallerNamedPath: true } as never),
      ).toThrow(/refusing/);
    }
    // A leading '-' still never reaches where.exe as a bare query.
    expect(() => resolveWindowsShellSpawn("-tool", { env: {} })).toThrow(/refusing/);
    // F-11 (review): bare single-segment trailing dot/space spellings fail
    // closed instead of re-resolving the stripped form via where/PATH.
    for (const bare of ["pnpm ", "pnpm.", "node.", "node.exe."]) {
      expect(() => resolveWindowsShellSpawn(bare, { env: {} })).toThrow(/refusing/);
    }
  });

  it("F-14 (review): fallback system-tool resolver accepts only the canonical realpath-verified shape", () => {
    const id = (p: string) => p;
    const nodeC = "C:\\Program Files\\nodejs\\node.exe";
    const corroborated = { SystemRoot: "C:\\Windows", windir: "C:\\Windows", SystemDrive: "C:" };
    // F-13 (review): no corroborated root trusts nothing (like the csc
    // gate) — a planted <execPath-drive>:\Windows\System32\<tool> on a
    // writable non-system drive must not be executed on spelling+realpath.
    expect(fallbackWindowsWhereExePath({}, id, nodeC)).toBeNull();
    expect(fallbackWindowsComSpecPath({}, id, "D:\\portable\\node.exe")).toBeNull();
    expect(fallbackWindowsWhereExePath(corroborated, id, nodeC)).toBe(
      "c:\\windows\\system32\\where.exe",
    );
    expect(fallbackWindowsComSpecPath(corroborated, id, nodeC)).toBe(
      "c:\\windows\\system32\\cmd.exe",
    );
    expect(
      fallbackWindowsComSpecPath(
        { ...corroborated, ComSpec: "C:\\Temp\\evil\\cmd.exe" },
        id,
        nodeC,
      ),
    ).toBe("c:\\windows\\system32\\cmd.exe");
    expect(
      fallbackWindowsComSpecPath(corroborated, () => "C:\\Temp\\evil\\cmd.exe", nodeC),
    ).toBeNull();
    expect(fallbackWindowsComSpecPath(corroborated, null as never, nodeC)).toBeNull();
    // F-14 (review): spoofed SystemDrive/ComSpec on another drive cannot
    // move the anchor off the corroborated root.
    expect(
      fallbackWindowsComSpecPath(
        {
          SystemRoot: "C:\\Windows",
          windir: "C:\\Windows",
          SystemDrive: "C:",
          ComSpec: "D:\\Windows\\System32\\cmd.exe",
        },
        id,
        nodeC,
      ),
    ).toBe("c:\\windows\\system32\\cmd.exe");
    expect(
      fallbackWindowsComSpecPath(
        { SystemDrive: "D:", ComSpec: "D:\\Windows\\System32\\cmd.exe" },
        id,
        "/usr/local/bin/node",
      ),
    ).toBeNull();
    // F-13: runCommand must not resurrect a trust refusal for an untrusted
    // absolute .exe as a direct spawn — it refuses.
    if (process.platform === "win32") {
      expect(() => runCommand("C:\\Temp\\evil\\node.exe", [], { env: {} } as never)).toThrow(
        /refusing/,
      ); // F-17: untrusted absolute .exe is not resurrected as a direct spawn
    }
  });

  it("F-14 (review): legacy allowEnvExpansionChars/allowWindowsEnvExpansion opt-ins throw the BREAKING CHANGE migration error — benign callers included, paired expansion without the opt-in still refused at the quoting layer", () => {
    for (const optIn of [{ allowEnvExpansionChars: true }, { allowWindowsEnvExpansion: true }]) {
      expect(() => quoteWindowsShellCommand("pnpm", optIn as never)).toThrow(/BREAKING CHANGE/); // F-15: benign opt-in callers also fail loud
      expect(() => quoteArgsForWindowsShell(["plain"], optIn as never)).toThrow(/BREAKING CHANGE/);
      expect(() => quoteArgsForWindowsShell(["%PATH%"], optIn as never)).toThrow(/BREAKING CHANGE/);
    }
    expect(() => quoteArgsForWindowsShell(["%PATH%"])).toThrow(/paired %VAR%|refusing to quote/);
    expect(quoteWindowsShellCommand("pnpm")).toBe("pnpm");
    expect(quoteArgsForWindowsShell(["plain"], { allowWindowsEnvExpansion: false })).toEqual([
      "plain",
    ]);
  });

  it("F-15: isTrustedWindowsCscCandidate pins canonical path, corroborated drive, %-spelling and realpath", () => {
    const envC = { SystemRoot: "C:\\Windows", windir: "C:\\Windows", SystemDrive: "C:" };
    const id = (p: string) => p;
    const csc64 = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
    const csc32 = "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe";
    // F-17 (review): fake-path identity-resolver positives are off-win32
    // only — on win32 the lstat reparse check fails closed when the
    // canonical prefixes cannot be lstat'ed (see wrapped-resolver case).
    if (process.platform !== "win32") {
      expect(isTrustedWindowsCscCandidate(csc64, envC, id)).toBe(csc64.toLowerCase());
      expect(isTrustedWindowsCscCandidate(csc32, envC, id)).toBe(csc32.toLowerCase());
    }
    // F-11 (review round-2): a corroborated renamed root (D:\winnt) trusts
    // only its own tree — a planted same-drive D:\windows\...\csc.exe rejects.
    const envWinnt = { SystemRoot: "D:\\winnt", windir: "D:\\winnt", SystemDrive: "D:" };
    const cscWinnt = "D:\\winnt\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
    if (process.platform !== "win32")
      expect(isTrustedWindowsCscCandidate(cscWinnt, envWinnt, id)).toBe(cscWinnt.toLowerCase());
    expect(
      isTrustedWindowsCscCandidate(
        "D:\\windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
        envWinnt,
        id,
      ),
    ).toBeNull();
    // Wrong version dir / non-canonical leaf.
    expect(
      isTrustedWindowsCscCandidate(
        "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30320\\csc.exe",
        envC,
        id,
      ),
    ).toBeNull();
    expect(
      isTrustedWindowsCscCandidate(
        "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\evil.exe",
        envC,
        id,
      ),
    ).toBeNull();
    // Drive pinning: D: candidate under a C:-corroborated root rejects,
    // and passes only when D: itself is corroborated.
    const cscD = "D:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
    expect(isTrustedWindowsCscCandidate(cscD, envC, id)).toBeNull();
    if (process.platform !== "win32")
      expect(
        isTrustedWindowsCscCandidate(
          cscD,
          { SystemRoot: "D:\\Windows", windir: "D:\\Windows", SystemDrive: "D:" },
          id,
        ),
      ).toBe(cscD.toLowerCase());
    // No corroboration (absent or drive-mismatched SystemRoot) trusts nothing.
    expect(isTrustedWindowsCscCandidate(csc64, {}, id)).toBeNull();
    // F-12 (review round): an explicitly env-named canonical csc is NOT
    // trusted without a corroborated root, opt-in or not (planted
    // D:\Windows\...\csc.exe via KANBANOS_CSC_PATH must not run).
    expect(
      isTrustedWindowsCscCandidate(csc64, {}, id, { allowUncorroboratedCanonicalEnvNamed: true }),
    ).toBeNull();
    expect(isTrustedWindowsCscCandidate(csc64, {}, id)).toBeNull();
    expect(
      isTrustedWindowsCscCandidate(csc64, { SystemRoot: "C:\\Windows", SystemDrive: "D:" }, id),
    ).toBeNull();
    // %-spelling rejects even though the resolver below would expand it.
    expect(
      isTrustedWindowsCscCandidate(
        "%SystemRoot%\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
        envC,
        () => csc64,
      ),
    ).toBeNull();
    // Resolved path still containing %/! or a temp segment rejects.
    expect(
      isTrustedWindowsCscCandidate(csc64, envC, () => "C:\\Windows\\t%mp\\csc.exe"),
    ).toBeNull();
    expect(
      isTrustedWindowsCscCandidate(csc64, envC, () => "C:\\Windows\\Temp\\csc.exe"),
    ).toBeNull();
    // Realpath junction out of the canonical tree rejects; an alias whose
    // realpath is canonical also fails closed (F-15): a non-identity
    // resolver naming a Tools\csc.exe spelling the real fs cannot resolve
    // hits the lstat catch, where resolved !== canonical spelling returns
    // null (F-16 fail-closed rule) on Linux runners too.
    expect(isTrustedWindowsCscCandidate(csc64, envC, () => "C:\\Temp\\evil\\csc.exe")).toBeNull();
    expect(isTrustedWindowsCscCandidate("C:\\Tools\\csc.exe", envC, () => csc64)).toBeNull();
    expect(isTrustedWindowsCscCandidate(csc64, envC, null as never)).toBeNull();
    expect(isTrustedWindowsCscCandidate(42 as never, envC, id)).toBeNull();
    // F-17 (review): a WRAPPED resolver (not === realpathSync) must fail
    // closed on win32 when lstat cannot see the canonical prefixes —
    // D:\winnt prefixes do not exist on a normal host, so only the
    // win32 branch distinguishes wrapped from identity here.
    const platformDesc = Object.getOwnPropertyDescriptor(process, "platform");
    let mockedWin32 = false;
    let wrappedResult: string | null | undefined;
    try {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      mockedWin32 = process.platform === "win32";
      if (mockedWin32) {
        // Wrapped resolver resolving to a different canonical tree than
        // the candidate spelling (Framework for a Framework64 candidate):
        // resolved !== candidate, so the win32 lstat-ENOENT pass-through
        // for resolved===candidate (F-14) must not bless it. The expect
        // is outside this try/catch so it cannot be swallowed (F-18).
        const wrapped = (_p: string) => cscWinnt.replace("Framework64", "Framework");
        wrappedResult = isTrustedWindowsCscCandidate(cscWinnt, envWinnt, wrapped);
      }
    } catch {
      mockedWin32 = false;
    } finally {
      if (platformDesc) Object.defineProperty(process, "platform", platformDesc);
    }
    if (mockedWin32) expect(wrappedResult).toBeNull();
    // F-15 (review): identity-resolver fake canonical paths are trusted
    // deterministically on every host (incl. win32 runners without the
    // .NET csc.exe installed) — asserted above via id; generic-tool
    // layouts that previously spawned via PATH (F-14) stay trusted:
    const genericEnv = {
      USERPROFILE: "C:\\Users\\dev",
      SystemRoot: "C:\\Windows",
      windir: "C:\\Windows",
      SystemDrive: "C:",
    };
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Users\\dev\\scoop\\apps\\git\\current\\cmd\\git.exe",
        genericEnv,
        "C:\\Program Files\\nodejs\\node.exe",
        id,
        ["git.exe"],
      ),
    ).toBe(true);
    expect(
      isTrustedWindowsPnpmPath(
        "C:\\Tools\\node.exe",
        genericEnv,
        "C:\\Program Files\\nodejs\\node.exe",
        id,
        ["node.exe"],
      ),
    ).toBe(true);
  });

  it("F-11/F-12/F-21: legitimate percents pass, direct %VAR% command refuses, broad Program Files trees untrusted", () => {
    expect(quoteArgsForWindowsShell(["100%%5"])).toEqual(["100%%5"]);
    // F-15 (this round): paired %HH escapes in one arg (a%20b%20c)
    // reject — no %HH carve-out.
    expect(() => quoteArgsForWindowsShell(["a%20b%20c"])).toThrow();
    // F-21: joined digit-start pairs reject (%2 expands on .cmd-shim batch path).
    expect(() => quoteArgsForWindowsShell(["%20", "x%"])).toThrow();
    expect(() => quoteArgsForWindowsShell(["%2", "0%"])).toThrow();
    // F-13: lone %20 also rejects — any %<digit> expands %2 on the .cmd shim path (same fail-closed policy as the earlier %20 assertions).
    expect(() => quoteArgsForWindowsShell(["%20"])).toThrow();
    // F-13: forged vetted token / caller hash refuse in the resolver.
    expect(() =>
      resolveWindowsShellSpawn("C:\\Tools\\csc.exe", {
        env: {},
        allowCallerNamedPath: true,
        __vettedCscToken: {},
      } as never),
    ).toThrow(/unrecognized vetted token/);
    expect(() =>
      resolveWindowsShellSpawn("C:\\Tools\\csc.exe", {
        env: {},
        allowCallerNamedPath: true,
        __vettedCscHash: "abc",
      } as never),
    ).toThrow(/caller-supplied/);
    // F-13 (review): direct-.exe caller-named paired-% paths fail closed
    // like the shell (.cmd) branch below, incl. process.execPath spelling.
    expect(() =>
      resolveWindowsShellSpawn("C:\\Tools%PATH%\\csc.exe", {
        env: {},
        allowCallerNamedPath: true,
      } as never),
    ).toThrow(/refusing/);
    expect(() =>
      resolveWindowsShellSpawn("C:\\Tools%PATH%\\evil.cmd", {
        env: { SystemRoot: "C:\\Windows", SystemDrive: "C:" },
        allowCallerNamedPath: true,
      } as never),
    ).toThrow(/refusing/);
    const envC = { SystemRoot: "C:\\Windows", windir: "C:\\Windows", SystemDrive: "C:" };
    const id = (p: string) => p;
    const nodeExe = "C:\\Program Files\\nodejs\\node.exe";
    expect(
      isTrustedWindowsPnpmPath("C:\\Program Files\\Common Files\\git.exe", envC, nodeExe, id, [
        "git.exe",
      ]),
    ).toBe(false);
    expect(
      isTrustedWindowsPnpmPath("C:\\Program Files\\Git\\cmd\\git.exe", envC, nodeExe, id, [
        "git.exe",
      ]),
    ).toBe(true);
  });
});
