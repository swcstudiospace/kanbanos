import { join } from "node:path";

import { RealmRefusal } from "./errors.js";
import type { Exec } from "./exec.js";
import { isRealmDaemonState, type RealmDaemonState } from "./state.js";

/**
 * Typed client over the pinned Realm CLI (`connectors/realm`, bin `realm` = `dist/src/cli/main.js`).
 * All process access goes through the injected `Exec`; no sockets, no network. Lifecycle
 * (status/up/down/metrics) is served by the CLI. Tool dispatch is NOT a CLI subcommand in the
 * pinned Realm (UR-8), so it is an injected `RealmToolCaller` — the boot-wiring task supplies
 * the daemon-socket/MCP transport; without one, tool calls refuse typed, never fake.
 */

export interface RealmDaemonStatus {
  readonly state: RealmDaemonState;
  readonly reason: string;
  readonly lastTransitionAt: string;
  /** Realm's user-facing label (the UI must show whether the realm is active/disconnected). */
  readonly label: string;
  readonly mode: "fail-closed" | "advisory";
  /** Absent only from daemons older than the field; see agent-realm `DaemonStatus`. */
  readonly sessionId?: string;
  readonly boundRoot?: string;
  /** True when the CLI reported a locally-synthesised "disconnected" (no daemon running). */
  readonly daemonAbsent?: boolean;
}

/** Tool inputs, copied from the frozen schema `connectors/realm/src/contract/tools.schema.json`. */
export type RealmToolCall =
  | {
      readonly tool: "exec";
      readonly input:
        | { readonly argv: readonly string[] }
        | { readonly shell: true; readonly script: string };
    }
  | { readonly tool: "read"; readonly input: { readonly path: string; readonly maxBytes: number } }
  | {
      readonly tool: "write";
      readonly input: {
        readonly path: string;
        readonly content: string;
        readonly ifMatchSha256?: string;
      };
    }
  | {
      readonly tool: "edit";
      readonly input: {
        readonly path: string;
        readonly find: string;
        readonly replace: string;
        readonly ifMatchSha256?: string;
      };
    }
  | { readonly tool: "list"; readonly input: { readonly path: string; readonly depth: number } };

export type RealmToolName = RealmToolCall["tool"];

/** Mirrors agent-realm `ToolOutcome` (`src/tools/dispatch.ts`): a refusal is a value, not a throw. */
export type RealmToolOutcome =
  | { readonly outcome: "done"; readonly tool: RealmToolName; readonly value: unknown }
  | {
      readonly outcome: "refused";
      readonly tool: RealmToolName | null;
      readonly code: string;
      readonly retryable: boolean;
      readonly reason?: string;
    };

export interface RealmToolCaller {
  call(call: RealmToolCall): Promise<RealmToolOutcome>;
}

export interface RealmCliClientOptions {
  /** Absolute KanbanOS repo root; the Realm CLI is resolved under `connectors/realm`. */
  readonly repoRoot: string;
  readonly exec: Exec;
  readonly nodeCommand?: string;
  readonly toolCaller?: RealmToolCaller;
  readonly statusTimeoutMs?: number;
  readonly upTimeoutMs?: number;
}

const DEFAULT_STATUS_TIMEOUT_MS = 15_000;
// The OpenShell create bound in agent-realm is 60 s; `up` gets twice that before the
// CLI itself is considered wedged.
const DEFAULT_UP_TIMEOUT_MS = 120_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses the JSON status value the CLI prints on success (`renderResult` JSON-encodes the
 * daemon's status value). Returns `undefined` for anything that is not a well-formed
 * status — callers treat that as `realm_unavailable`, never as a guessed state. Mirrors
 * the runtime guards in agent-realm `src/daemon/client.ts`.
 */
export function parseDaemonStatusJson(text: string): RealmDaemonStatus | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const snapshot = parsed["snapshot"];
  const display = parsed["display"];
  const mode = parsed["mode"];
  if (!isRecord(snapshot) || !isRecord(display)) return undefined;
  const state = snapshot["state"];
  const reason = snapshot["reason"];
  const lastTransitionAt = snapshot["lastTransitionAt"];
  const label = display["label"];
  if (typeof state !== "string" || !isRealmDaemonState(state)) return undefined;
  if (
    typeof reason !== "string" ||
    typeof lastTransitionAt !== "string" ||
    typeof label !== "string"
  )
    return undefined;
  if (mode !== "fail-closed" && mode !== "advisory") return undefined;
  const sessionId = parsed["sessionId"];
  const boundRoot = parsed["boundRoot"];
  return {
    state,
    reason,
    lastTransitionAt,
    label,
    mode,
    ...(typeof sessionId === "string" ? { sessionId } : {}),
    ...(typeof boundRoot === "string" ? { boundRoot } : {}),
  };
}

/** The CLI prints a bare catalogue code on stdout (or `CODE: reason` on stderr) when the daemon refuses. */
function upstreamCodeOf(stdout: string, stderr: string): string | undefined {
  const fromStdout = stdout.trim().split("\n")[0]?.trim() ?? "";
  if (/^[A-Z][A-Z0-9_]+$/.test(fromStdout)) return fromStdout;
  const match = /^([A-Z][A-Z0-9_]+):/.exec(stderr.trim());
  return match?.[1];
}

export class RealmCliClient {
  readonly #cliPath: string;
  readonly #exec: Exec;
  readonly #node: string;
  readonly #toolCaller?: RealmToolCaller;
  readonly #statusTimeoutMs: number;
  readonly #upTimeoutMs: number;

  constructor(options: RealmCliClientOptions) {
    this.#cliPath = join(options.repoRoot, "connectors", "realm", "dist", "src", "cli", "main.js");
    this.#exec = options.exec;
    this.#node = options.nodeCommand ?? "node";
    this.#toolCaller = options.toolCaller;
    this.#statusTimeoutMs = options.statusTimeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS;
    this.#upTimeoutMs = options.upTimeoutMs ?? DEFAULT_UP_TIMEOUT_MS;
  }

  async status(workspaceRoot: string): Promise<RealmDaemonStatus> {
    const result = await this.#exec(
      this.#node,
      [this.#cliPath, "status", "--workspace", workspaceRoot],
      {
        timeoutMs: this.#statusTimeoutMs,
      },
    );
    if (result.code === null) {
      throw new RealmRefusal({
        code: "realm_unavailable",
        message: "realm status could not be started or timed out",
        retryable: true,
      });
    }
    // No daemon: the CLI exits 0 and prints a locally-synthesised "disconnected".
    if (result.stdout.trim() === "disconnected") {
      return {
        state: "unbound",
        reason: "daemon absent (REALM_NOT_ACTIVE); local report",
        lastTransitionAt: "",
        label: "disconnected",
        mode: "fail-closed",
        daemonAbsent: true,
      };
    }
    if (result.code !== 0) {
      throw new RealmRefusal({
        code: "realm_unavailable",
        message: `realm status failed: ${result.stderr.trim() || result.stdout.trim()}`,
        upstreamCode: upstreamCodeOf(result.stdout, result.stderr),
        retryable: true,
      });
    }
    const status = parseDaemonStatusJson(result.stdout);
    if (status === undefined) {
      throw new RealmRefusal({
        code: "realm_unavailable",
        message: "realm status returned an unparseable status value",
        retryable: true,
      });
    }
    return status;
  }

  /**
   * Idempotent `up` for the given worktree root. The pinned CLI accepts only
   * `--workspace`; `DaemonClient.up({graphId, tenancy})` has no CLI parity (UR-7), so the
   * KanbanOS graph id cannot be passed through this surface yet.
   */
  async up(workspaceRoot: string): Promise<RealmDaemonStatus> {
    const result = await this.#exec(
      this.#node,
      [this.#cliPath, "up", "--workspace", workspaceRoot],
      {
        timeoutMs: this.#upTimeoutMs,
      },
    );
    if (result.code === null) {
      throw new RealmRefusal({
        code: "realm_unavailable",
        message: "realm up could not be started or timed out",
        retryable: true,
      });
    }
    const status = parseDaemonStatusJson(result.stdout);
    if (result.code !== 0) {
      throw new RealmRefusal({
        code: "realm_not_active",
        message: `realm up refused: ${result.stderr.trim() || result.stdout.trim()}`,
        upstreamCode: upstreamCodeOf(result.stdout, result.stderr),
        retryable: true,
      });
    }
    if (status === undefined) {
      throw new RealmRefusal({
        code: "realm_unavailable",
        message: "realm up returned an unparseable status value",
        retryable: true,
      });
    }
    if (status.state !== "active") {
      throw new RealmRefusal({
        code: "realm_not_active",
        message: `realm up settled in state ${status.state}: ${status.reason}`,
        retryable: true,
      });
    }
    return status;
  }

  /** Per-session teardown. Best-effort callers (GC) may ignore the refusal; session end should not. */
  async down(workspaceRoot: string): Promise<void> {
    const result = await this.#exec(
      this.#node,
      [this.#cliPath, "down", "--workspace", workspaceRoot],
      {
        timeoutMs: this.#statusTimeoutMs,
      },
    );
    if (result.code !== 0) {
      throw new RealmRefusal({
        code: "realm_unavailable",
        message: `realm down failed: ${result.stderr.trim() || result.stdout.trim() || "could not be started"}`,
        upstreamCode: upstreamCodeOf(result.stdout, result.stderr),
        retryable: true,
      });
    }
  }

  async metrics(workspaceRoot: string): Promise<unknown> {
    const result = await this.#exec(
      this.#node,
      [this.#cliPath, "metrics", "--workspace", workspaceRoot],
      {
        timeoutMs: this.#statusTimeoutMs,
      },
    );
    if (result.code !== 0) {
      throw new RealmRefusal({
        code: "realm_unavailable",
        message: `realm metrics failed: ${result.stderr.trim() || result.stdout.trim() || "could not be started"}`,
        upstreamCode: upstreamCodeOf(result.stdout, result.stderr),
        retryable: true,
      });
    }
    try {
      return JSON.parse(result.stdout) as unknown;
    } catch {
      throw new RealmRefusal({
        code: "malformed_tool_result",
        message: "realm metrics returned non-JSON output",
      });
    }
  }

  /** Dispatches one tool call through the injected transport. Refusals are values. */
  async callTool(call: RealmToolCall): Promise<RealmToolOutcome> {
    if (this.#toolCaller === undefined) {
      throw new RealmRefusal({
        code: "tool_transport_unavailable",
        message:
          "no Realm tool transport injected; tool dispatch requires the daemon connection wired by the boot task (UR-8)",
      });
    }
    try {
      return await this.#toolCaller.call(call);
    } catch (cause) {
      throw new RealmRefusal({
        code: "realm_unavailable",
        message: "Realm tool transport failed",
        retryable: true,
        cause,
      });
    }
  }
}
