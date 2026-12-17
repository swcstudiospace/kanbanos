import { execFile } from "node:child_process";

/**
 * Injected process execution, mirrored from `packages/connectors/src/prerequisites.ts` so
 * this package stays dependency-free: callers (and tests) supply the implementation, and
 * the package itself spawns nothing except through `defaultExec`.
 */
export interface ExecResult {
  /** `null` when the command could not be started (not installed) or timed out. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type Exec = (
  command: string,
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal; readonly cwd?: string },
) => Promise<ExecResult>;

/** Runs a command without a shell. Never rejects: a missing binary or timeout resolves with `code: null`. */
export const defaultExec: Exec = (command, args, options) =>
  new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        timeout: options.timeoutMs,
        signal: options.signal,
        cwd: options.cwd,
        encoding: "utf8",
        windowsHide: true,
      },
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
