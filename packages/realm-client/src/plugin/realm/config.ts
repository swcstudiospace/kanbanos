// 根因：agent 打成 CJS 单文件后 import.meta.url 为空，按路径读清单时 new URL 抛 Invalid URL：
// Realm 插件建不出来，之后每个会话按需建插件又失败关闭，打包版无法新建任何会话。清单静态导入后内联进产物。
import realmManifest from "../../../plugin-manifest.json" with { type: "json" };
import type { RealmCliClient, RealmToolCall, RealmToolOutcome } from "../../client.js";
import { parseDaemonStatusJson } from "../../client.js";
import { defaultExec, type Exec } from "../../exec.js";
import type { RealmDaemonState } from "../../state.js";
import type {
  HostContractDeclaration,
  InvocationCaller,
  PluginHealth,
  PluginLogger,
  PluginSink,
} from "../contract/types.js";
import {
  resolveRealmCliCommand,
  type RealmPluginTransport,
  type RealmSurfaceOutcome,
  type RealmTransportDispatchRecord,
  type RealmTransportSpawnRecord,
} from "./transport.js";

export const DEFAULT_REALM_MANIFEST: unknown = realmManifest;

export interface DaemonProbe {
  readonly kind: "active" | "present" | "absent" | "unreachable";
  readonly state?: RealmDaemonState;
  readonly detail?: string;
}

export interface RealmPluginOptions {
  readonly workspaceRoot: string;
  readonly repoRoot?: string;
  readonly manifest?: unknown;
  readonly manifestPath?: string;
  readonly hostContract?: HostContractDeclaration;
  readonly logger?: PluginLogger;
  readonly sink?: PluginSink;
  readonly now?: () => Date;
  readonly ttlSeconds?: number;
  readonly settleTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly requestTimeoutMs?: number;
  readonly realmCliPath?: string;
  readonly realmCommand?: string;
  readonly nodeCommand?: string;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Honour an explicit `KANBANOS_REALM=read_only` in `env` over a proven-active
   * provision when resolving this plugin's mode (see `resolveRealmMode`).
   * The protocol entrypoint sets this for envs produced by
   * `applyRealmEnvOverlay`/`buildPerSessionRealmEnv`, whose `read_only` pins
   * (caller narrowing, missing-plan and unset-failure) must not fall through
   * to a provision-derived `on` while the session env advertises `read_only`.
   */
  readonly honourExplicitReadOnly?: boolean;
  readonly transport?: RealmPluginTransport;
  readonly client?: RealmCliClient;
  readonly exec?: Exec;
  readonly statusProbe?: () => Promise<DaemonProbe>;
  readonly autoDiscover?: boolean;
}

export interface RealmPluginRefreshRound {
  readonly trigger: "registration" | "refresh" | "invoke-expiry";
  readonly at: string;
  readonly outcome: "ok" | "failed";
  readonly health: PluginHealth;
  readonly reason: string | null;
  readonly fingerprint: string | null;
}

export interface RealmPluginRecord {
  readonly plugin_id: string;
  readonly manifest_version: string;
  readonly contract: {
    readonly host_version: string;
    readonly host_supported_majors: readonly number[];
    readonly version_range: string;
    readonly negotiated: boolean;
    readonly reason: string | null;
  };
  readonly lifecycle: "DECLARED" | "REGISTERED" | "DISABLED";
  readonly health: PluginHealth;
  readonly health_reason: string;
  readonly fingerprint: string | null;
  readonly last_refresh_at: string | null;
  readonly discovered_at: string | null;
  readonly ttl_seconds: number;
  readonly invocable: readonly string[];
  readonly blocked_surfaces: readonly string[];
  readonly blocked_discovered: readonly string[];
  readonly unpinned_discovered: readonly string[];
  readonly missing_pinned: readonly string[];
  readonly catalogue: {
    readonly name: string;
    readonly version: string;
    readonly tools: readonly {
      readonly name: string;
      readonly inputSchema: Record<string, unknown>;
    }[];
  } | null;
  readonly last_boot_failure: { readonly code: string; readonly detail: string } | null;
  readonly spawns: readonly RealmTransportSpawnRecord[];
  readonly dispatches: readonly RealmTransportDispatchRecord[];
  readonly refresh_rounds: readonly RealmPluginRefreshRound[];
  readonly disable_attempts: readonly { readonly source: string; readonly at: string }[];
}

export interface NormalizedInvocation {
  readonly contract_version?: string;
  readonly plugin_id?: string;
  readonly correlation_id: string;
  readonly idempotency_key: string;
  readonly caller: InvocationCaller;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly deadline_ms?: number;
}

export type EnvelopeParse =
  | { readonly ok: true; readonly value: NormalizedInvocation }
  | {
      readonly ok: false;
      readonly detail: string;
      readonly tool: string;
      readonly correlation_id: string;
      readonly caller: InvocationCaller;
    };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeEnvelope(request: unknown): EnvelopeParse {
  const record = isRecord(request) ? request : {};
  const rawCaller = isRecord(record["caller"]) ? record["caller"] : {};
  const caller: InvocationCaller = {
    harness:
      typeof rawCaller["harness"] === "string" && rawCaller["harness"].length > 0
        ? rawCaller["harness"]
        : "unknown",
    ...(typeof rawCaller["identity"] === "string" ? { identity: rawCaller["identity"] } : {}),
  };
  const tool = typeof record["tool"] === "string" ? record["tool"] : "";
  const correlationId =
    typeof record["correlation_id"] === "string" && record["correlation_id"].length > 0
      ? record["correlation_id"]
      : "";
  const errors: string[] = [];
  if (!isRecord(request)) errors.push("request must be an object");
  if (correlationId.length === 0) errors.push("correlation_id must be a non-empty string");
  if (typeof record["idempotency_key"] !== "string" || record["idempotency_key"].length === 0) {
    errors.push("idempotency_key must be a non-empty string");
  }
  if (
    !isRecord(record["caller"]) ||
    typeof rawCaller["harness"] !== "string" ||
    rawCaller["harness"].length === 0
  ) {
    errors.push("caller.harness must be a non-empty string");
  }
  if (tool.length === 0) errors.push("tool must be a non-empty string");
  const args = record["arguments"];
  if (args !== undefined && !isRecord(args)) errors.push("arguments must be an object");
  const deadline = record["deadline_ms"];
  if (
    deadline !== undefined &&
    (typeof deadline !== "number" || !Number.isFinite(deadline) || deadline <= 0)
  ) {
    errors.push("deadline_ms must be a positive number");
  }
  if (record["contract_version"] !== undefined && typeof record["contract_version"] !== "string") {
    errors.push("contract_version must be a string");
  }
  if (record["plugin_id"] !== undefined && typeof record["plugin_id"] !== "string") {
    errors.push("plugin_id must be a string");
  }
  if (errors.length > 0) {
    return {
      ok: false,
      detail: `envelope validation: ${errors.join("; ")}`,
      tool,
      correlation_id: correlationId,
      caller,
    };
  }
  return {
    ok: true,
    value: {
      ...(typeof record["contract_version"] === "string"
        ? { contract_version: record["contract_version"] }
        : {}),
      ...(typeof record["plugin_id"] === "string" ? { plugin_id: record["plugin_id"] } : {}),
      correlation_id: correlationId,
      idempotency_key: record["idempotency_key"] as string,
      caller,
      tool,
      arguments: isRecord(args) ? { ...args } : {},
      ...(typeof deadline === "number" ? { deadline_ms: deadline } : {}),
    },
  };
}

export function commandProbe(options: RealmPluginOptions): () => Promise<DaemonProbe> {
  const cli = resolveRealmCliCommand({
    ...(options.realmCliPath === undefined ? {} : { realmCliPath: options.realmCliPath }),
    ...(options.realmCommand === undefined ? {} : { realmCommand: options.realmCommand }),
    ...(options.repoRoot === undefined ? {} : { repoRoot: options.repoRoot }),
    ...(options.nodeCommand === undefined ? {} : { nodeCommand: options.nodeCommand }),
  });
  const exec = options.exec ?? defaultExec;
  return async () => {
    const result = await exec(
      cli.command,
      [...cli.argsPrefix, "status", "--workspace", options.workspaceRoot],
      { timeoutMs: 15_000 },
    );
    if (result.code === null) {
      return { kind: "unreachable", detail: "realm status could not be started or timed out" };
    }
    if (result.stdout.trim() === "disconnected") {
      return { kind: "absent", detail: "daemon absent (local disconnected report)" };
    }
    if (result.code !== 0) {
      return {
        kind: "unreachable",
        detail: `realm status failed: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`}`,
      };
    }
    const status = parseDaemonStatusJson(result.stdout);
    if (status === undefined) {
      return { kind: "unreachable", detail: "realm status returned an unparseable status value" };
    }
    if (status.daemonAbsent === true) return { kind: "absent", detail: status.reason };
    return {
      kind: status.state === "active" ? "active" : "present",
      state: status.state,
      detail: status.reason,
    };
  };
}

export function toolOutcomeFromSurface(
  call: { readonly tool: RealmToolCall["tool"] },
  outcome: RealmSurfaceOutcome,
): RealmToolOutcome {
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
