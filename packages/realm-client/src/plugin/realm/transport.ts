import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { RealmToolCall, RealmToolCaller, RealmToolOutcome } from "../../client.js";
import type { DiscoveredTool, SurfaceCatalogue } from "../contract/types.js";

/**
 * The held labelled MCP connection to Realm (brief §5.2–§5.5).
 *
 * One process per host session, never one process per call: spawn
 * `realm mcp --workspace <ws> --host <label>`, send JSON-RPC `initialize`, poll the
 * `status` tool until REALM_NOT_ACTIVE clears (settle), then keep the connection open
 * for tool calls and `tools/list` discovery. The host label comes from the manifest
 * (config), never from per-call arguments. NDJSON only on stdout; stderr is captured for
 * the verbatim refusal text (SCHEMA_INVALID when no live designated session/broker exists).
 *
 * Failure posture: SCHEMA_INVALID / POLICY_DENIED at boot → binding failure (SESSION_REQUIRED);
 * spawn/CLI failure, initialize failure, settle timeout → unreachable (SURFACE_DOWN);
 * a transport that dies mid-call → ambiguous outcome for write-class calls (never auto-retried).
 */

export type RealmTransportFailureKind = "binding" | "unreachable" | "malformed" | "ambiguous";

export class RealmTransportError extends Error {
  readonly kind: RealmTransportFailureKind;
  readonly code: string;
  readonly detail: string;
  readonly retryable: boolean;

  constructor(input: {
    readonly kind: RealmTransportFailureKind;
    readonly code: string;
    readonly detail: string;
    readonly retryable?: boolean;
  }) {
    super(input.detail);
    this.name = "RealmTransportError";
    this.kind = input.kind;
    this.code = input.code;
    this.detail = input.detail;
    this.retryable = input.retryable ?? false;
  }
}

export interface RealmTransportSpawnRecord {
  readonly at: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly host_label: string;
  readonly workspace: string;
  readonly pid: number | null;
}

export interface RealmCliResolution {
  readonly command: string;
  readonly argsPrefix: readonly string[];
  readonly source: "explicit-path" | "explicit-command" | "pinned-dist" | "path";
}

/**
 * Resolves the Realm CLI: explicit path → explicit command → `<repoRoot>/connectors/realm/dist/src/cli/main.js`
 * when that build exists → `realm` on PATH (the live wrapper on this host). The pinned
 * checkout in this repo has no dist (STEP 0 divergence 3), so the live CLI is used.
 */
export function resolveRealmCliCommand(options: {
  readonly realmCliPath?: string;
  readonly realmCommand?: string;
  readonly repoRoot?: string;
  readonly nodeCommand?: string;
}): RealmCliResolution {
  const node = options.nodeCommand ?? process.execPath;
  if (options.realmCliPath !== undefined) {
    return { command: node, argsPrefix: [options.realmCliPath], source: "explicit-path" };
  }
  if (options.realmCommand !== undefined) {
    return { command: options.realmCommand, argsPrefix: [], source: "explicit-command" };
  }
  if (options.repoRoot !== undefined) {
    const pinned = join(options.repoRoot, "connectors", "realm", "dist", "src", "cli", "main.js");
    if (existsSync(pinned)) {
      return { command: node, argsPrefix: [pinned], source: "pinned-dist" };
    }
  }
  return { command: "realm", argsPrefix: [], source: "path" };
}

export interface RealmSurfaceDone {
  readonly outcome: "done";
  readonly tool: string;
  readonly value: unknown;
}
export interface RealmSurfaceRefused {
  readonly outcome: "refused";
  readonly tool: string | null;
  readonly code: string;
  readonly retryable: boolean;
  readonly reason?: string;
}
export interface RealmSurfaceMalformed {
  readonly outcome: "malformed";
  readonly tool: string;
  readonly detail: string;
}
export interface RealmSurfaceParked {
  readonly outcome: "parked";
  readonly tool: string;
  readonly detail?: string;
}
export type RealmSurfaceOutcome =
  | RealmSurfaceDone
  | RealmSurfaceRefused
  | RealmSurfaceMalformed
  | RealmSurfaceParked;

export interface RealmTransportDispatchRecord {
  readonly at: string;
  readonly tool: string;
}

export interface RealmPluginTransport {
  discover(): Promise<SurfaceCatalogue>;
  callRaw(tool: string, args: Record<string, unknown>): Promise<RealmSurfaceOutcome>;
  isHeld?(): boolean;
  spawnLog?(): readonly RealmTransportSpawnRecord[];
  dispatchLog?(): readonly RealmTransportDispatchRecord[];
  close?(): Promise<void>;
}

export interface HeldRealmMcpTransportOptions {
  readonly workspaceRoot: string;
  readonly hostLabel: string;
  readonly repoRoot?: string;
  readonly realmCliPath?: string;
  readonly realmCommand?: string;
  readonly nodeCommand?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly settleTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly initializeTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
}

interface PendingRequest {
  readonly resolve: (message: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly method: string;
}

const STDERR_LIMIT = 16_384;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function extractCatalogueCode(stderr: string): string | undefined {
  const match = /\b([A-Z][A-Z0-9_]{2,})\s*:/.exec(stderr);
  return match?.[1];
}

export class HeldRealmMcpTransport implements RealmToolCaller, RealmPluginTransport {
  readonly #workspaceRoot: string;
  readonly #hostLabel: string;
  readonly #cli: RealmCliResolution;
  readonly #env: NodeJS.ProcessEnv;
  readonly #now: () => number;
  readonly #settleTimeoutMs: number;
  readonly #pollIntervalMs: number;
  readonly #initializeTimeoutMs: number;
  readonly #requestTimeoutMs: number;
  readonly #spawnLog: RealmTransportSpawnRecord[] = [];
  readonly #dispatchLog: RealmTransportDispatchRecord[] = [];
  #child: ChildProcessWithoutNullStreams | undefined;
  #pending = new Map<number, PendingRequest>();
  #nextId = 1;
  #stdoutBuffer = "";
  #stderr = "";
  #serverInfo: { name: string; version: string } | undefined;
  #settled = false;
  #booting = false;
  #exitError: RealmTransportError | undefined;
  #bootPromise: Promise<void> | undefined;
  #closed = false;

  constructor(options: HeldRealmMcpTransportOptions) {
    this.#workspaceRoot = options.workspaceRoot;
    this.#hostLabel = options.hostLabel;
    this.#cli = resolveRealmCliCommand(options);
    this.#env = options.env ?? process.env;
    this.#now = options.now ?? (() => Date.now());
    this.#settleTimeoutMs = options.settleTimeoutMs ?? 180_000;
    this.#pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.#initializeTimeoutMs = options.initializeTimeoutMs ?? 30_000;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  spawnLog(): readonly RealmTransportSpawnRecord[] {
    return this.#spawnLog.map((entry) => ({ ...entry }));
  }

  dispatchLog(): readonly RealmTransportDispatchRecord[] {
    return this.#dispatchLog.map((entry) => ({ ...entry }));
  }

  isHeld(): boolean {
    return (
      this.#settled &&
      this.#child !== undefined &&
      this.#child.exitCode === null &&
      this.#child.killed === false
    );
  }

  async discover(): Promise<SurfaceCatalogue> {
    await this.#ensureBooted();
    return await this.#toolsList();
  }

  async callRaw(tool: string, args: Record<string, unknown>): Promise<RealmSurfaceOutcome> {
    await this.#ensureBooted();
    return await this.#callToolRaw(tool, args);
  }

  /** RealmToolCaller seam injected into RealmCliClientOptions.toolCaller (UR-8). */
  async call(call: RealmToolCall): Promise<RealmToolOutcome> {
    const outcome = await this.callRaw(call.tool, call.input as unknown as Record<string, unknown>);
    switch (outcome.outcome) {
      case "done":
        return { outcome: "done", tool: call.tool, value: outcome.value };
      case "refused":
        return {
          outcome: "refused",
          tool: call.tool,
          code: outcome.code,
          retryable: outcome.retryable,
          ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        };
      case "malformed":
        return {
          outcome: "refused",
          tool: call.tool,
          code: "malformed_tool_result",
          retryable: false,
          reason: outcome.detail,
        };
      case "parked":
        return {
          outcome: "refused",
          tool: call.tool,
          code: "malformed_tool_result",
          retryable: false,
          reason: outcome.detail ?? "unrecognised outcome shape (Realm v1 has no parked outcome)",
        };
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#settled = false;
    this.#rejectPending(
      new RealmTransportError({
        kind: "ambiguous",
        code: "TRANSPORT_CLOSED",
        detail: "transport closed by the plugin",
      }),
    );
    const child = this.#child;
    this.#child = undefined;
    if (child === undefined || child.exitCode !== null) return;
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
    });
    try {
      child.stdin.end();
      child.kill("SIGTERM");
      await Promise.race([exited, sleep(1_000)]);
      if (child.exitCode === null) child.kill("SIGKILL");
    } catch {
      // best effort shutdown
    }
  }

  #spawnKey(): string {
    return `${this.#cli.command}\u0000${this.#cli.argsPrefix.join("\u0000")}`;
  }

  #startChild(): ChildProcessWithoutNullStreams {
    const args = [
      ...this.#cli.argsPrefix,
      "mcp",
      "--workspace",
      this.#workspaceRoot,
      "--host",
      this.#hostLabel,
    ];
    const child = spawn(this.#cli.command, args, {
      env: this.#env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.#spawnLog.push({
      at: new Date(this.#now()).toISOString(),
      command: this.#cli.command,
      args: [...args],
      host_label: this.#hostLabel,
      workspace: this.#workspaceRoot,
      pid: child.pid ?? null,
    });
    this.#child = child;
    this.#stdoutBuffer = "";
    this.#stderr = "";
    this.#serverInfo = undefined;
    this.#settled = false;
    this.#exitError = undefined;
    child.stdin.on("error", () => undefined);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.#onStdout(chunk));
    child.stderr.on("data", (chunk: string) => {
      this.#stderr = `${this.#stderr}${chunk}`;
      if (this.#stderr.length > STDERR_LIMIT) this.#stderr = this.#stderr.slice(-STDERR_LIMIT);
    });
    child.once("error", (error: Error) => {
      this.#rejectPending(
        new RealmTransportError({
          kind: "unreachable",
          code: "SPAWN_FAILED",
          detail: `realm CLI could not start (${this.#cli.source}, ${this.#spawnKey()}): ${error.message}`,
        }),
      );
    });
    child.once("exit", (code, signal) => {
      if (this.#child === child) this.#child = undefined;
      this.#settled = false;
      const failure = this.#exitFailure(code, signal);
      this.#exitError = failure;
      this.#rejectPending(failure);
    });
    return child;
  }

  #exitFailure(code: number | null, signal: NodeJS.Signals | null): RealmTransportError {
    const stderr = this.#stderr.trim();
    const catalogueCode = extractCatalogueCode(stderr);
    if (this.#booting) {
      if (catalogueCode === "SCHEMA_INVALID" || catalogueCode === "POLICY_DENIED") {
        return new RealmTransportError({
          kind: "binding",
          code: catalogueCode,
          detail: stderr.length > 0 ? stderr : `${catalogueCode}: boot closed`,
        });
      }
      return new RealmTransportError({
        kind: "unreachable",
        code: catalogueCode ?? "BOOT_EXITED",
        detail:
          stderr.length > 0
            ? stderr
            : `realm mcp exited before boot settled (code ${String(code)}, signal ${String(signal)})`,
      });
    }
    return new RealmTransportError({
      kind: "ambiguous",
      code: "TRANSPORT_DIED",
      detail: `transport exited mid-call (code ${String(code)}, signal ${String(signal)}); outcome may be ambiguous${
        stderr.length > 0 ? `; stderr: ${stderr}` : ""
      }`,
    });
  }

  #onStdout(chunk: string): void {
    this.#stdoutBuffer += chunk;
    for (;;) {
      const newline = this.#stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.#stdoutBuffer.slice(0, newline).trim();
      this.#stdoutBuffer = this.#stdoutBuffer.slice(newline + 1);
      if (line.length === 0) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(message)) continue;
      const id = message["id"];
      if (typeof id !== "number") continue;
      const pending = this.#pending.get(id);
      if (pending === undefined) continue;
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      pending.resolve(message);
    }
  }

  #rejectPending(error: RealmTransportError): void {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  #send(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const child = this.#child;
    if (this.#exitError !== undefined) return Promise.reject(this.#exitError);
    if (child === undefined || child.exitCode !== null) {
      return Promise.reject(
        new RealmTransportError({
          kind: "unreachable",
          code: "TRANSPORT_NOT_RUNNING",
          detail: "realm mcp is not running",
        }),
      );
    }
    const id = this.#nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new RealmTransportError({
            kind: "unreachable",
            code: "REQUEST_TIMEOUT",
            detail: `${method} timed out after ${timeoutMs} ms`,
            retryable: true,
          }),
        );
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(id, { resolve, reject, timer, method });
      // A child that exited between the guard above and this point must not strand the request.
      if (this.#exitError !== undefined) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(this.#exitError);
        return;
      }
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (error) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(
          new RealmTransportError({
            kind: "unreachable",
            code: "WRITE_FAILED",
            detail: `failed to write ${method}: ${error instanceof Error ? error.message : String(error)}`,
          }),
        );
      }
    });
  }

  async #ensureBooted(): Promise<void> {
    if (this.#closed) {
      throw new RealmTransportError({
        kind: "unreachable",
        code: "TRANSPORT_CLOSED",
        detail: "realm plugin transport is closed",
      });
    }
    if (this.isHeld()) return;
    if (this.#bootPromise !== undefined) return await this.#bootPromise;
    this.#bootPromise = this.#runBoot().finally(() => {
      this.#bootPromise = undefined;
    });
    return await this.#bootPromise;
  }

  async #runBoot(): Promise<void> {
    if (this.#child !== undefined && this.#child.exitCode === null) {
      this.#child.kill("SIGTERM");
      this.#child = undefined;
    }
    this.#booting = true;
    try {
      this.#startChild();
      const init = await this.#send(
        "initialize",
        {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "kanbanos-realm-plugin", version: "0.1.0" },
        },
        this.#initializeTimeoutMs,
      );
      this.#recordServerInfo(init);
      await this.#settle();
      this.#settled = true;
    } catch (error) {
      this.#settled = false;
      const child = this.#child;
      this.#child = undefined;
      if (child !== undefined && child.exitCode === null) {
        try {
          child.stdin.end();
          child.kill("SIGTERM");
        } catch {
          // best effort
        }
      }
      if (error instanceof RealmTransportError) throw error;
      throw new RealmTransportError({
        kind: "unreachable",
        code: "BOOT_FAILED",
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.#booting = false;
    }
  }

  #recordServerInfo(init: Record<string, unknown>): void {
    const result = init["result"];
    if (!isRecord(result)) {
      throw new RealmTransportError({
        kind: "malformed",
        code: "INITIALIZE_MALFORMED",
        detail: "initialize reply carried no result object",
      });
    }
    const info = result["serverInfo"];
    if (
      !isRecord(info) ||
      typeof info["name"] !== "string" ||
      typeof info["version"] !== "string"
    ) {
      throw new RealmTransportError({
        kind: "malformed",
        code: "INITIALIZE_MALFORMED",
        detail: "initialize reply carried no serverInfo.name/version",
      });
    }
    this.#serverInfo = { name: info["name"], version: info["version"] };
  }

  async #settle(): Promise<void> {
    const deadline = this.#now() + this.#settleTimeoutMs;
    let lastRefusal: RealmSurfaceRefused | undefined;
    for (;;) {
      const outcome = await this.#callToolRaw("status", {});
      if (outcome.outcome === "done") return;
      if (outcome.outcome === "refused") {
        if (outcome.code === "SCHEMA_INVALID" || outcome.code === "POLICY_DENIED") {
          throw new RealmTransportError({
            kind: "binding",
            code: outcome.code,
            detail:
              this.#stderr.trim().length > 0
                ? this.#stderr.trim()
                : `${outcome.code}: ${outcome.reason ?? "refused at boot"}`,
          });
        }
        if (outcome.code === "REALM_NOT_ACTIVE" && outcome.retryable) {
          lastRefusal = outcome;
          const remaining = deadline - this.#now();
          if (remaining <= 0) break;
          await sleep(Math.min(this.#pollIntervalMs, remaining));
          continue;
        }
        throw new RealmTransportError({
          kind: "unreachable",
          code: "SETTLE_REFUSED",
          detail: `${outcome.code}: ${outcome.reason ?? "status refused"}`,
        });
      }
      if (outcome.outcome === "malformed") {
        throw new RealmTransportError({
          kind: "malformed",
          code: "SETTLE_MALFORMED",
          detail: outcome.detail,
        });
      }
      throw new RealmTransportError({
        kind: "malformed",
        code: "SETTLE_MALFORMED",
        detail: outcome.detail ?? "unrecognised status outcome",
      });
    }
    throw new RealmTransportError({
      kind: "unreachable",
      code: "SETTLE_TIMEOUT",
      detail: lastRefusal
        ? `settle did not clear within ${this.#settleTimeoutMs} ms; last refusal ${lastRefusal.code}: ${lastRefusal.reason ?? ""}`.trim()
        : `settle did not clear within ${this.#settleTimeoutMs} ms`,
      retryable: true,
    });
  }

  async #toolsList(): Promise<SurfaceCatalogue> {
    const reply = await this.#send("tools/list", {}, this.#requestTimeoutMs);
    if (!this.#serverInfo) {
      throw new RealmTransportError({
        kind: "malformed",
        code: "TOOLS_LIST_MALFORMED",
        detail: "serverInfo missing before tools/list",
      });
    }
    const result = reply["result"];
    if (!isRecord(result) || !Array.isArray(result["tools"])) {
      throw new RealmTransportError({
        kind: "malformed",
        code: "TOOLS_LIST_MALFORMED",
        detail: "tools/list result carried no tools array",
      });
    }
    const tools: DiscoveredTool[] = [];
    for (const [index, raw] of (result["tools"] as unknown[]).entries()) {
      if (!isRecord(raw) || typeof raw["name"] !== "string") {
        throw new RealmTransportError({
          kind: "malformed",
          code: "TOOLS_LIST_MALFORMED",
          detail: `tools/list entry ${index} has no name`,
        });
      }
      const inputSchema = raw["inputSchema"];
      if (!isRecord(inputSchema)) {
        throw new RealmTransportError({
          kind: "malformed",
          code: "TOOLS_LIST_MALFORMED",
          detail: `tools/list entry ${raw["name"]} has no inputSchema object`,
        });
      }
      tools.push({
        name: raw["name"],
        inputSchema,
        ...(typeof raw["title"] === "string" ? { title: raw["title"] } : {}),
        ...(typeof raw["description"] === "string" ? { description: raw["description"] } : {}),
      });
    }
    return { name: this.#serverInfo.name, version: this.#serverInfo.version, tools };
  }

  async #callToolRaw(tool: string, args: Record<string, unknown>): Promise<RealmSurfaceOutcome> {
    this.#dispatchLog.push({ at: new Date(this.#now()).toISOString(), tool });
    let reply: Record<string, unknown>;
    try {
      reply = await this.#send(
        "tools/call",
        { name: tool, arguments: args },
        this.#requestTimeoutMs,
      );
    } catch (error) {
      if (error instanceof RealmTransportError) {
        if (
          this.#booting &&
          (error.kind === "binding" ||
            error.code === "BOOT_EXITED" ||
            error.code === "SPAWN_FAILED")
        ) {
          throw error;
        }
        if (error.code === "SPAWN_FAILED" || error.code === "TRANSPORT_NOT_RUNNING") throw error;
        if (error.kind === "unreachable" && error.code === "REQUEST_TIMEOUT") {
          return {
            outcome: "refused",
            tool,
            code: "REQUEST_TIMEOUT",
            retryable: true,
            reason: error.detail,
          };
        }
        throw error;
      }
      throw error;
    }
    const rpcError = reply["error"];
    if (isRecord(rpcError)) {
      return {
        outcome: "refused",
        tool,
        code: "JSON_RPC_ERROR",
        retryable: false,
        reason: typeof rpcError["message"] === "string" ? rpcError["message"] : "JSON-RPC error",
      };
    }
    const result = reply["result"];
    if (!isRecord(result)) {
      return { outcome: "malformed", tool, detail: "tools/call reply carried no result object" };
    }
    let payload: unknown = result["structuredContent"];
    if (!isRecord(payload)) {
      const content = result["content"];
      if (Array.isArray(content)) {
        const text = content.find(
          (entry): entry is { type: string; text: string } =>
            isRecord(entry) && entry["type"] === "text" && typeof entry["text"] === "string",
        );
        if (text !== undefined) {
          try {
            payload = JSON.parse(text.text) as unknown;
          } catch {
            return { outcome: "malformed", tool, detail: "tools/call content is not JSON" };
          }
        }
      }
    }
    if (!isRecord(payload)) {
      return {
        outcome: "malformed",
        tool,
        detail: "tools/call result carried no structured outcome",
      };
    }
    const outcome = payload["outcome"];
    if (outcome === "done") {
      if (!("value" in payload)) {
        return { outcome: "malformed", tool, detail: "done outcome carried no value" };
      }
      return { outcome: "done", tool, value: payload["value"] };
    }
    if (outcome === "refused") {
      if (typeof payload["code"] !== "string") {
        return { outcome: "malformed", tool, detail: "refused outcome carried no code" };
      }
      return {
        outcome: "refused",
        tool: typeof payload["tool"] === "string" ? payload["tool"] : tool,
        code: payload["code"],
        retryable: payload["retryable"] === true,
        ...(typeof payload["reason"] === "string" ? { reason: payload["reason"] } : {}),
      };
    }
    if (outcome === "parked") {
      return {
        outcome: "parked",
        tool,
        ...(typeof payload["detail"] === "string" ? { detail: payload["detail"] } : {}),
      };
    }
    // toolErrorResult: a RealmError surfaced as a tool failure carrying the catalogue code.
    if (typeof payload["code"] === "string") {
      return {
        outcome: "refused",
        tool,
        code: payload["code"],
        retryable: payload["retryable"] === true,
        ...(typeof payload["message"] === "string" ? { reason: payload["message"] } : {}),
      };
    }
    return { outcome: "malformed", tool, detail: "unrecognised tool outcome shape" };
  }
}
