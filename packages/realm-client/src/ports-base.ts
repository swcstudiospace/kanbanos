/**
 * Shared base for the Realm port implementations in this package: the port
 * options, the worktree-confinement and tool-dispatch base class, and the
 * small result-shape guards both ports use. Split out of ports.ts so each
 * port implementation stays within the repo source-size policy; not part of
 * the package public surface (index.ts does not re-export this module).
 */
import type { RealmCliClient, RealmToolCall, RealmToolOutcome } from "./client.js";
import { RealmRefusal } from "./errors.js";
import { assertRealmPortsAllowed, type RealmMode } from "./mode.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Realm's hard per-call exec cap (`src/tools/dispatch.ts`) and read cap (tool schema). */
export const REALM_EXEC_TIMEOUT_CAP_MS = 30_000;
export const REALM_READ_CAP_BYTES = 1_048_576;

const DENIED_SEGMENTS: ReadonlySet<string> = new Set([
  ".ssh",
  ".aws",
  ".kube",
  ".npmrc",
  ".git-credentials",
]);

export interface RealmPortsOptions {
  readonly client: RealmCliClient;
  /** The session worktree root the Realm is bound to. All port paths are confined to it. */
  readonly worktreePath: string;
  readonly mode: RealmMode;
  readonly now?: () => number;
}

export abstract class RealmPortBase {
  protected readonly client: RealmCliClient;
  protected readonly worktreePath: string;
  protected readonly mode: RealmMode;
  protected readonly now: () => number;

  constructor(options: RealmPortsOptions) {
    assertRealmPortsAllowed(options.mode);
    this.client = options.client;
    this.worktreePath = options.worktreePath.replace(/\/+$/, "") || "/";
    this.mode = options.mode;
    this.now = options.now ?? (() => Date.now());
  }

  /** Converts an absolute port path to a Realm workspace-relative path, or refuses. */
  protected toRealmPath(absolutePath: string): string {
    let relative: string;
    if (absolutePath === this.worktreePath) {
      relative = ".";
    } else if (absolutePath.startsWith(`${this.worktreePath}/`)) {
      relative = absolutePath.slice(this.worktreePath.length + 1);
    } else {
      throw new RealmRefusal({
        code: "path_escape",
        message: `path is outside the session worktree: ${absolutePath}`,
      });
    }
    if (relative !== ".") {
      const segments = relative.split("/");
      if (segments.includes("..") || segments.includes("")) {
        throw new RealmRefusal({
          code: "path_escape",
          message: `path is not canonical: ${absolutePath}`,
        });
      }
      for (const [index, segment] of segments.entries()) {
        if (
          DENIED_SEGMENTS.has(segment) ||
          segment === ".env" ||
          segment.startsWith(".env.") ||
          segment.endsWith(".pem") ||
          (segment === ".docker" && segments[index + 1] === "config.json")
        ) {
          throw new RealmRefusal({
            code: "credential_path_denied",
            message: `path hits the Realm credential denylist: ${absolutePath}`,
          });
        }
      }
    }
    return relative;
  }

  protected async callTool(call: RealmToolCall): Promise<unknown> {
    const outcome: RealmToolOutcome = await this.client.callTool(call);
    if (outcome.outcome === "refused") {
      throw new RealmRefusal({
        code: outcome.code === "REALM_NOT_ACTIVE" ? "realm_not_active" : "upstream_refused",
        message: outcome.reason ?? `Realm refused ${outcome.tool ?? "tool"} with ${outcome.code}`,
        retryable: outcome.retryable,
        upstreamCode: outcome.code,
      });
    }
    return outcome.value;
  }

  protected assertWritable(operation: string): void {
    if (this.mode === "read_only") {
      throw new RealmRefusal({
        code: "read_only_mode",
        message: `${operation} is not available: this session is read-only`,
      });
    }
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function malformed(what: string): RealmRefusal {
  return new RealmRefusal({
    code: "malformed_tool_result",
    message: `Realm ${what} result does not match the frozen tool schema`,
  });
}
