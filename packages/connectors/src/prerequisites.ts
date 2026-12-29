import { execFile } from "node:child_process";
import { dirname } from "node:path";

import type { ConnectorRuntime } from "./contract.js";

export interface ExecResult {
  /** `null` when the command could not be started (not installed) or timed out. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type Exec = (
  command: string,
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal; readonly cwd?: string; readonly env?: NodeJS.ProcessEnv },
) => Promise<ExecResult>;

/**
 * 根因：裸名交给 execFile 时，Windows 先在子进程的工作目录里查找；Agent 的 cwd 是用户工作区，
 * 仓库里放一个 python3.exe / git.exe 就会被健康探测运行。未指定 cwd 时固定在本进程可执行文件目录。
 */
const TRUSTED_CWD = dirname(process.execPath);

/** Runs a command without a shell. Never rejects: a missing binary or timeout resolves with `code: null`. */
export const defaultExec: Exec = (command, args, options) =>
  new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { timeout: options.timeoutMs, signal: options.signal, cwd: options.cwd ?? TRUSTED_CWD, env: options.env, encoding: "utf8", windowsHide: true },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const code = (error as NodeJS.ErrnoException & { code?: string | number }).code;
        resolve({ code: typeof code === "number" ? code : null, stdout, stderr });
      },
    );
  });

export type Version = readonly [number, number, number];

/** Extracts the first `x.y[.z]` from command output. */
export function parseVersion(text: string): Version | undefined {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

export function meetsMinimum(actual: Version, minimum: Version): boolean {
  for (let i = 0; i < 3; i++) {
    const a = actual[i] ?? 0;
    const m = minimum[i] ?? 0;
    if (a !== m) return a > m;
  }
  return true;
}

export interface RuntimeRequirement {
  readonly label: string;
  /** Candidate executables, tried in order. */
  readonly commands: readonly string[];
  readonly minimum: Version;
  readonly install: string;
}

export const RUNTIME_REQUIREMENTS: Readonly<Record<ConnectorRuntime, RuntimeRequirement>> = {
  python: { label: "Python", commands: ["python3", "python"], minimum: [3, 11, 0], install: "Install Python 3.11 or newer" },
  bun: { label: "Bun", commands: ["bun"], minimum: [1, 1, 0], install: "Install Bun 1.1 or newer (https://bun.sh)" },
  node: { label: "Node.js", commands: ["node"], minimum: [22, 13, 0], install: "Install Node.js 22.13 or newer" },
};

export interface RuntimeProbe {
  readonly runtime: ConnectorRuntime;
  readonly ok: boolean;
  readonly version?: string;
  readonly reason?: string;
  readonly install?: string;
}

export async function probeRuntime(
  runtime: ConnectorRuntime,
  exec: Exec,
  signal: AbortSignal,
  minimumOverride?: string,
): Promise<RuntimeProbe> {
  const requirement = RUNTIME_REQUIREMENTS[runtime];
  const minimum = (minimumOverride === undefined ? undefined : parseVersion(minimumOverride)) ?? requirement.minimum;
  const needed = minimum.join(".");
  // Every candidate is tried: `python3` may be too old while `python` is current (or the reverse).
  let tooOld: { readonly version: string } | undefined;
  for (const command of requirement.commands) {
    const result = await exec(command, ["--version"], { timeoutMs: 5000, signal });
    if (result.code !== 0) continue;
    const version = parseVersion(`${result.stdout}\n${result.stderr}`);
    if (version === undefined) continue;
    const text = version.join(".");
    if (meetsMinimum(version, minimum)) return { runtime, ok: true, version: text };
    if (tooOld === undefined) tooOld = { version: text };
  }
  if (tooOld !== undefined) {
    return {
      runtime,
      ok: false,
      version: tooOld.version,
      reason: `${requirement.label} ${tooOld.version} found, ${needed} or newer is required`,
      install: requirement.install,
    };
  }
  return { runtime, ok: false, reason: `${requirement.label} ${needed} or newer not found on PATH`, install: requirement.install };
}
