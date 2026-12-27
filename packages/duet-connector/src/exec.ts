import { spawn } from "node:child_process";

/** Fixed argument vector only: there is no shell, so arguments are never interpreted. */
export interface ProcessOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface ProcessResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
}

export type ProcessRunner = (options: ProcessOptions) => Promise<ProcessResult>;

interface Collector {
  readonly chunks: Buffer[];
  size: number;
  overflow: boolean;
}

function collect(state: Collector, chunk: Buffer, maxBytes: number, onOverflow: () => void): void {
  if (state.overflow) return;
  const room = maxBytes - state.size;
  if (chunk.length > room) {
    if (room > 0) state.chunks.push(chunk.subarray(0, room));
    state.size = maxBytes;
    state.overflow = true;
    onOverflow();
    return;
  }
  state.chunks.push(chunk);
  state.size += chunk.length;
}

export const runProcess: ProcessRunner = (options) =>
  new Promise<ProcessResult>((resolve, reject) => {
    const child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Collector = { chunks: [], size: 0, overflow: false };
    const err: Collector = { chunks: [], size: 0, overflow: false };
    let timedOut = false;
    let truncated = false;
    let settled = false;

    const stop = (): void => {
      if (!child.killed) child.kill("SIGKILL");
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) =>
      collect(out, chunk, options.maxBytes, () => {
        truncated = true;
        stop();
      }),
    );
    child.stderr.on("data", (chunk: Buffer) =>
      collect(err, chunk, options.maxBytes, () => {
        truncated = true;
        stop();
      }),
    );
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code,
        stdout: Buffer.concat(out.chunks).toString("utf8"),
        stderr: Buffer.concat(err.chunks).toString("utf8"),
        timedOut,
        truncated,
      });
    });
  });
