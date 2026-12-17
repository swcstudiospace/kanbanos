/**
 * Port-shaped adapters over the Realm client. The interfaces below are structural copies of
 * the CLI contracts at b0f7a405 (`apps/kanbanos-cli/packages/contracts/src/interfaces/
 * execution.port.ts` and `file-system.port.ts`) because `packages/*` must not depend on
 * `apps/*`; boot wiring (a later task) passes these where the real ports are expected, and
 * the wiring typecheck is the drift tripwire. Where Realm has no equivalent, a method
 * throws a typed `RealmRefusal` — never a host fallback (spec rules 1, 2, 5).
 *
 * This module holds the execution port; the file-system port lives in
 * ports-fs.ts and the shared base in ports-base.ts (split for the repo
 * source-size policy). Everything is re-exported here, so importers keep
 * using `./ports.js`.
 */
import type { RealmToolCall } from "./client.js";
import { RealmRefusal } from "./errors.js";
import { REALM_EXEC_TIMEOUT_CAP_MS, RealmPortBase, isRecord, malformed } from "./ports-base.js";
import type { RealmPortsOptions } from "./ports-base.js";
import { RealmFileSystemPortImpl } from "./ports-fs.js";
import type { RealmFileSystemPort } from "./ports-fs.js";

export { REALM_READ_CAP_BYTES } from "./ports-base.js";
export { REALM_EXEC_TIMEOUT_CAP_MS };
export type { RealmPortsOptions };
export { RealmFileSystemPortImpl };
export type {
  FileSystemErrorCode,
  FileSystemListDirectoryResult,
  FileSystemNodeKind,
  FileSystemReadBytesResult,
  FileSystemReadTextRangeResult,
  FileSystemReadTextResult,
  FileSystemRevision,
  FileSystemStatResult,
  FileSystemWriteTextResult,
  RealmFileSystemPort,
} from "./ports-fs.js";
export { FileSystemPortError } from "./ports-fs.js";

// ---------------------------------------------------------------------------
// ExecutionPort shape (copied from execution.port.ts)
// ---------------------------------------------------------------------------

export type ExecutionCommand =
  | { readonly mode: "argv"; readonly file: string; readonly args?: readonly string[] }
  | {
      readonly mode: "shell";
      readonly command: string;
      readonly shell?: true | string;
      readonly shellProfile?: "posix-bash";
      readonly shellOverride?: unknown;
    };

export interface ExecutionEnvOverlay {
  readonly base?: "inherit" | "empty";
  readonly set?: Readonly<Record<string, string>>;
  readonly unset?: readonly string[];
}

export interface ExecutionSandboxPolicy {
  readonly enabled: boolean;
  readonly profile?: string;
  readonly dangerouslyDisableSandbox?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ExecutionOutputLimit {
  readonly maxInlineBytes?: number;
  readonly maxBufferBytes?: number;
  readonly persistOutput?: "none" | "on_truncate" | "always";
  readonly maxPersistedBytes?: number;
  readonly maxArtifactBytes?: number;
  readonly killProcessOnPersistedLimit?: boolean;
  readonly tailBytes?: number;
}

export interface ExecutionRequest {
  readonly command: ExecutionCommand;
  readonly cwd?: string;
  readonly bashPrelude?: {
    readonly kind: "embedded-search";
    readonly backend: unknown;
    readonly findAndGrepEnabled?: boolean;
  };
  readonly captureCwdAfterSuccess?: boolean;
  readonly env?: ExecutionEnvOverlay;
  readonly stdin?: string | Uint8Array;
  readonly timeoutMs?: number;
  readonly outputLimit?: ExecutionOutputLimit;
  readonly sandbox?: ExecutionSandboxPolicy;
}

export type ExecutionStatus = "completed" | "failed" | "timed_out" | "cancelled" | "spawn_error";

export interface ExecutionFailure {
  readonly type:
    | "spawn_error"
    | "timeout"
    | "cancelled"
    | "sandbox_violation"
    | "output_limit"
    | "unknown";
  readonly message: string;
  readonly cause?: unknown;
}

export interface ExecutionStreamResult {
  readonly text: string;
  readonly bytes: number;
  readonly truncated: boolean;
  readonly tail?: string;
}

export interface ExecutionResult {
  readonly status: ExecutionStatus;
  readonly exitCode?: number;
  readonly stdout: ExecutionStreamResult;
  readonly stderr: ExecutionStreamResult;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly startedAt: Date;
  readonly completedAt: Date;
  readonly error?: ExecutionFailure;
}

export type ExecutionEvent =
  | { readonly type: "started"; readonly pid?: number; readonly timestamp: Date }
  | { readonly type: "completed"; readonly result: ExecutionResult; readonly timestamp: Date }
  | { readonly type: "failed"; readonly error: ExecutionFailure; readonly timestamp: Date };

export interface ExecutionRunOptions {
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: ExecutionEvent) => void | Promise<void>;
}

export interface BackgroundExecutionStartResult {
  readonly taskId: string;
  readonly status: "running";
  readonly startedAt: Date;
}

export interface RealmExecutionPort {
  run(request: ExecutionRequest, options?: ExecutionRunOptions): Promise<ExecutionResult>;
  start(
    request: ExecutionRequest,
    options?: ExecutionRunOptions,
  ): Promise<BackgroundExecutionStartResult>;
  getBackgroundTask(taskId: string): Promise<never>;
  cancelBackgroundTask(taskId: string): Promise<never>;
  resolveAdbExecutable(request: {
    readonly file: string;
    readonly cwd: string;
    readonly workspaceRoot: string;
  }): Promise<never>;
  close(): Promise<void>;
}

interface ExecValue {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}

function asExecValue(value: unknown): ExecValue {
  if (!isRecord(value) || typeof value["exitCode"] !== "number") throw malformed("exec");
  const stdout = value["stdout"];
  const stderr = value["stderr"];
  if (
    (stdout !== undefined && typeof stdout !== "string") ||
    (stderr !== undefined && typeof stderr !== "string")
  )
    throw malformed("exec");
  return {
    exitCode: value["exitCode"],
    stdout: stdout ?? "",
    stderr: stderr ?? "",
    truncated: value["truncated"] === true,
  };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toStream(
  text: string,
  upstreamTruncated: boolean,
  limit?: ExecutionOutputLimit,
): ExecutionStreamResult {
  const allBytes = encoder.encode(text);
  let out = text;
  let truncated = upstreamTruncated;
  if (limit?.maxInlineBytes !== undefined && allBytes.byteLength > limit.maxInlineBytes) {
    out = decoder.decode(allBytes.slice(0, limit.maxInlineBytes));
    truncated = true;
  }
  const tail =
    limit?.tailBytes !== undefined && allBytes.byteLength > 0
      ? decoder.decode(allBytes.slice(Math.max(0, allBytes.byteLength - limit.tailBytes)))
      : undefined;
  return {
    text: out,
    bytes: allBytes.byteLength,
    truncated,
    ...(tail !== undefined ? { tail } : {}),
  };
}

// ---------------------------------------------------------------------------
// Execution port
// ---------------------------------------------------------------------------

export class RealmExecutionPortImpl extends RealmPortBase implements RealmExecutionPort {
  async run(request: ExecutionRequest, options?: ExecutionRunOptions): Promise<ExecutionResult> {
    if (this.mode === "read_only") {
      throw new RealmRefusal({
        code: "read_only_mode",
        message: "exec is not available: this session is read-only (no-exec)",
      });
    }
    const startedAt = new Date(this.now());
    if (options?.signal?.aborted === true) {
      return {
        status: "cancelled",
        stdout: { text: "", bytes: 0, truncated: false },
        stderr: { text: "", bytes: 0, truncated: false },
        durationMs: 0,
        timedOut: false,
        cancelled: true,
        startedAt,
        completedAt: startedAt,
        error: { type: "cancelled", message: "aborted before dispatch" },
      };
    }

    if (request.sandbox?.dangerouslyDisableSandbox === true) {
      throw new RealmRefusal({
        code: "unsupported_sandbox_disable",
        message: "dangerouslyDisableSandbox is always refused in Realm mode",
      });
    }
    if (request.sandbox !== undefined && request.sandbox.enabled === false) {
      throw new RealmRefusal({
        code: "unsupported_sandbox_disable",
        message: "sandbox.enabled=false asks for un-isolated execution; refused",
      });
    }
    if (request.cwd !== undefined && request.cwd !== this.worktreePath) {
      throw new RealmRefusal({
        code: "unsupported_cwd",
        message: `Realm exec has no cwd; only the worktree root (${this.worktreePath}) is implicit, got ${request.cwd} (UR-1)`,
      });
    }
    if (
      request.env !== undefined &&
      (request.env.base === "inherit" ||
        (request.env.set !== undefined && Object.keys(request.env.set).length > 0) ||
        (request.env.unset !== undefined && request.env.unset.length > 0))
    ) {
      throw new RealmRefusal({
        code: "unsupported_env",
        message:
          "Realm exec crosses no environment variables; env base=inherit and env set/unset are refused (UR-1)",
      });
    }
    if (request.stdin !== undefined) {
      throw new RealmRefusal({
        code: "unsupported_stdin",
        message: "Realm exec has no stdin channel (UR-1)",
      });
    }
    if (request.timeoutMs !== undefined && request.timeoutMs > REALM_EXEC_TIMEOUT_CAP_MS) {
      throw new RealmRefusal({
        code: "unsupported_timeout",
        message: `Realm exec is hard-capped at ${REALM_EXEC_TIMEOUT_CAP_MS} ms; requested ${request.timeoutMs} ms (UR-1)`,
      });
    }
    if (request.bashPrelude !== undefined) {
      throw new RealmRefusal({
        code: "unsupported_operation",
        message:
          "the embedded-search bash prelude is a host-shell mechanism; refused in Realm mode",
      });
    }
    if (request.captureCwdAfterSuccess === true) {
      throw new RealmRefusal({
        code: "unsupported_operation",
        message: "cwd capture after exec is not observable through Realm exec (UR-1)",
      });
    }
    const limit = request.outputLimit;
    if (
      limit !== undefined &&
      (limit.maxBufferBytes !== undefined ||
        limit.maxPersistedBytes !== undefined ||
        limit.maxArtifactBytes !== undefined ||
        limit.killProcessOnPersistedLimit === true ||
        (limit.persistOutput !== undefined && limit.persistOutput !== "none"))
    ) {
      throw new RealmRefusal({
        code: "unsupported_operation",
        message:
          "output persistence/buffer limits cannot be honoured by Realm exec's capped inline result",
      });
    }

    let input: Extract<RealmToolCall, { tool: "exec" }>["input"];
    if (request.command.mode === "argv") {
      input = { argv: [request.command.file, ...(request.command.args ?? [])] };
    } else {
      if (request.command.shell !== undefined && request.command.shell !== true) {
        throw new RealmRefusal({
          code: "unsupported_operation",
          message: "a custom shell binary cannot be honoured by Realm exec (UR-1)",
        });
      }
      if (
        request.command.shellProfile !== undefined ||
        request.command.shellOverride !== undefined
      ) {
        throw new RealmRefusal({
          code: "unsupported_operation",
          message: "shell profile/override selection cannot be honoured by Realm exec",
        });
      }
      input = { shell: true, script: request.command.command };
    }

    await options?.onEvent?.({ type: "started", timestamp: startedAt });
    let value: ExecValue;
    try {
      value = asExecValue(await this.callTool({ tool: "exec", input }));
    } catch (error) {
      if (error instanceof RealmRefusal) {
        await options?.onEvent?.({
          type: "failed",
          error: { type: "sandbox_violation", message: error.message },
          timestamp: new Date(this.now()),
        });
      }
      throw error;
    }
    const completedAt = new Date(this.now());
    const result: ExecutionResult = {
      status: value.exitCode === 0 ? "completed" : "failed",
      exitCode: value.exitCode,
      stdout: toStream(value.stdout, value.truncated, limit),
      stderr: toStream(value.stderr, value.truncated, limit),
      durationMs: completedAt.getTime() - startedAt.getTime(),
      timedOut: false,
      cancelled: false,
      startedAt,
      completedAt,
      ...(value.exitCode === 0
        ? {}
        : { error: { type: "unknown" as const, message: `exit code ${value.exitCode}` } }),
    };
    await options?.onEvent?.({ type: "completed", result, timestamp: completedAt });
    return result;
  }

  async start(): Promise<BackgroundExecutionStartResult> {
    throw new RealmRefusal({
      code: "unsupported_background",
      message:
        "background execution has no Realm equivalent yet (UR-1); run it in the foreground within the 30 s cap or refuse",
    });
  }

  async getBackgroundTask(): Promise<never> {
    throw new RealmRefusal({
      code: "unsupported_background",
      message: "background execution has no Realm equivalent yet (UR-1)",
    });
  }

  async cancelBackgroundTask(): Promise<never> {
    throw new RealmRefusal({
      code: "unsupported_background",
      message: "background execution has no Realm equivalent yet (UR-1)",
    });
  }

  async resolveAdbExecutable(): Promise<never> {
    throw new RealmRefusal({
      code: "unsupported_operation",
      message: "ADB is a host spawner and is unregistered in Realm mode",
    });
  }

  async close(): Promise<void> {
    // The port holds no process or socket of its own; the daemon connection is the client's.
  }
}

export function createRealmPorts(options: RealmPortsOptions): {
  readonly executionPort: RealmExecutionPort;
  readonly fileSystemPort: RealmFileSystemPort;
} {
  return {
    executionPort: new RealmExecutionPortImpl(options),
    fileSystemPort: new RealmFileSystemPortImpl(options),
  };
}
