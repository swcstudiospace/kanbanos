import { describe, expect, it } from "vitest";
import {
  quoteArgsForWindowsShell,
  quoteWindowsShellCommand,
  resolveSpawnRuntimeOptions,
  spawnFailureExitCode,
} from "../../../scripts/spawn-command.mjs";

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
    expect(quoteWindowsShellCommand("C:\\Program Files\\pnpm\\pnpm.cmd")).toBe('"C:\\Program Files\\pnpm\\pnpm.cmd"');
    expect(quoteWindowsShellCommand("pnpm")).toBe("pnpm");
  });

  it("含双引号、换行或以反斜杠结尾的命令路径必须拒绝（防 cmd 行注入/截断）", () => {
    expect(() => quoteWindowsShellCommand('C:\\evil" & calc\\pnpm.cmd')).toThrow();
    expect(() => quoteWindowsShellCommand("C:\\pnpm.cmd\ncalc")).toThrow();
    expect(() => quoteWindowsShellCommand("C:\\pnpm.cmd\\")).toThrow();
    expect(() => quoteWindowsShellCommand("")).toThrow();
  });

  it("无空白 cmd 元字符应用引号、% 因引号内仍展开 %VAR% 必须拒绝（F-5）", () => {
    expect(quoteWindowsShellCommand("C:\\Tools&Utils\\pnpm.cmd")).toBe('"C:\\Tools&Utils\\pnpm.cmd"');
    for (const meta of ["&", "|", "<", ">", "^"]) {
      expect(quoteWindowsShellCommand(`C:\\Tools${meta}Utils\\pnpm.cmd`)).toBe(`"C:\\Tools${meta}Utils\\pnpm.cmd"`);
      expect(quoteArgsForWindowsShell([`a${meta}b`])).toEqual([`"a${meta}b"`]);
    }
    expect(() => quoteWindowsShellCommand("C:\\Tools%PATH%\\pnpm.cmd")).toThrow();
    expect(() => quoteArgsForWindowsShell(["a%b"])).toThrow();
  });

  it("参数含双引号或换行时必须拒绝，含空格参数应加引号且结尾反斜杠翻倍", () => {
    expect(() => quoteArgsForWindowsShell(['a"b'])).toThrow();
    expect(() => quoteArgsForWindowsShell(["a\nb"])).toThrow();
    expect(quoteArgsForWindowsShell(["run", "test:x"])).toEqual(["run", "test:x"]);
    expect(quoteArgsForWindowsShell(["E:\\My Dir\\"])).toEqual(['"E:\\My Dir\\\\"']);
    expect(quoteArgsForWindowsShell([""])).toEqual(['""']);
  });
});

describe("spawn failure exit code", () => {
  it("成功为 0、非零状态码原样传播、信号终止与无状态失败显式映射为 1", () => {
    expect(spawnFailureExitCode({ status: 0, signal: null, error: undefined })).toBe(0);
    expect(spawnFailureExitCode({ status: 3, signal: null, error: undefined })).toBe(3);
    expect(spawnFailureExitCode({ status: null, signal: "SIGTERM", error: undefined })).toBe(1);
    expect(spawnFailureExitCode({ status: null, signal: null, error: new Error("spawn failed") })).toBe(1);
    expect(spawnFailureExitCode({ status: null, signal: null, error: undefined })).toBe(1);
  });
});
