import type {
  McpPort,
  McpConfigurationSnapshot,
  McpServerConfig,
  McpServerStatus,
  McpStdioServerConfig,
} from "@kanbanos/contracts";
import {
  getCapturedKanbanOSCuaBrokerCredentials,
  isKanbanOSCuaMcpCommand,
  isKanbanOSCuaMcpPackageArg,
  KANBANOS_CUA_BROKER_SOCKET_ENV_KEY,
  KANBANOS_CUA_NODE_REPL_HOST_ENV_KEY,
  KANBANOS_CUA_OFFICIAL_PLUGIN_ID,
  KANBANOS_CUA_PLUGIN_AUTHORITY_ENV_KEY,
  KANBANOS_PLUGIN_ID_ENV_KEY,
} from "@kanbanos/shared";
import {
  mergeSubstrateMcpEntry,
  removeSubstrateMcpEntry,
  SUBSTRATE_DEFAULT_URL,
  SUBSTRATE_TOKEN_ENV_VAR,
} from "@kanbanos/connectors";

export { KANBANOS_CUA_BROKER_SOCKET_ENV_KEY as KANBANOS_CUA_BROKER_SOCKET_ENV } from "@kanbanos/shared";
// 保留环境变量名供旧诊断脚本读取；迁移后的配置路径不会据此启动独立 CUA MCP。
export const KANBANOS_CUA_BROKER_UNAVAILABLE_ENV = "KANBANOS_CUA_PERMISSION_BROKER_UNAVAILABLE";
// CLI 入口会先清理 broker 凭据；shared node_repl 的可信配置随后从进程内捕获快照恢复它们。
function resolveKanbanOSCuaBrokerSocket(): string | undefined {
  // captured 优先；运行时残留的 stale socket 不能覆盖可信快照。
  return (
    getCapturedKanbanOSCuaBrokerCredentials().socket ||
    process.env[KANBANOS_CUA_BROKER_SOCKET_ENV_KEY]?.trim()
  );
}

function resolveKanbanOSCuaBrokerToken(): string | undefined {
  return undefined;
}

const NODE_REPL_SERVER_NAME = "node_repl";
const REFRESH_MARKER_ENV = "KANBANOS_CUA_PERMISSION_BROKER_REFRESH_MARKER";

/**
 * Derive official CUA provenance from the in-memory plugin registry rather than
 * from serializable MCP fields. A user/project override replaces the config
 * object in `configuredServers`, so copied names, commands, and env values do
 * not inherit the bundled plugin's authority.
 */
export function resolveTrustedOfficialCuaServerNames(
  configuredServers: Record<string, McpServerConfig>,
  pluginServers: Record<string, McpServerConfig>,
): Set<string> {
  return new Set(
    Object.entries(pluginServers)
      .filter(
        ([name, config]) =>
          configuredServers[name] === config &&
          config.type === "stdio" &&
          config.env?.[KANBANOS_PLUGIN_ID_ENV_KEY]?.trim().toLowerCase() ===
            KANBANOS_CUA_OFFICIAL_PLUGIN_ID,
      )
      .map(([name]) => name),
  );
}

export async function listMcpServerStatuses(
  mcpPort: McpPort | undefined,
  servers: Record<string, McpServerConfig>,
  untrustedServerNames: ReadonlySet<string> = new Set(),
): Promise<Record<string, McpServerStatus>> {
  const liveStatuses = mcpPort ? await mcpPort.status() : {};
  const updatedAt = new Date().toISOString();
  const statuses: Record<string, McpServerStatus> = {};

  for (const [name, config] of Object.entries(servers)) {
    // 迁移后旧的 kanbanos-cua MCP 只是历史配置，不再进入状态投影；CUA
    // 由 shared node_repl 承载，避免设置页继续把已删除的 server 显示为可用。
    if (isRetiredCuaMcpServer(name, config)) continue;
    const configuredStatus = getConfiguredServerStatus(name, config, untrustedServerNames);
    statuses[name] = liveStatuses[name] ?? {
      status: configuredStatus,
      transport: config.type,
      toolCount: 0,
      updatedAt,
    };
  }

  for (const [name, status] of Object.entries(liveStatuses)) {
    if (!(name in statuses) && !isRetiredCuaMcpServer(name, servers[name])) statuses[name] = status;
  }

  return statuses;
}

export function omitMcpServers(
  servers: Record<string, McpServerConfig>,
  omittedNames: ReadonlySet<string>,
  trustedOfficialCuaServerNames: ReadonlySet<string> = new Set(),
): Record<string, McpServerConfig> {
  const kept = Object.fromEntries(
    Object.entries(servers).filter(
      ([name, config]) => !omittedNames.has(name) && !isRetiredCuaMcpServer(name, config),
    ),
  );

  return injectKanbanOSCuaBrokerMcpServers(
    kept,
    resolveKanbanOSCuaBrokerSocket(),
    resolveKanbanOSCuaBrokerToken(),
    trustedOfficialCuaServerNames,
  );
}

export function injectKanbanOSCuaBrokerMcpServers(
  servers: Record<string, McpServerConfig>,
  socketPath: string | undefined,
  token: string | undefined = undefined,
  trustedOfficialCuaServerNames: ReadonlySet<string> = new Set(),
): Record<string, McpServerConfig> {
  const normalizedSocketPath = socketPath?.trim();
  const normalizedToken = token?.trim();

  let changed = false;
  const next: Record<string, McpServerConfig> = {};
  for (const [name, config] of Object.entries(servers)) {
    if (isRetiredCuaMcpServer(name, config)) {
      changed = true;
      continue;
    }
    if (
      name !== NODE_REPL_SERVER_NAME ||
      !normalizedSocketPath ||
      !trustedOfficialCuaServerNames.has(name)
    ) {
      next[name] = config;
      continue;
    }
    const injected = injectCuaCredentialsIntoNodeRepl(
      config,
      normalizedSocketPath,
      normalizedToken,
    );
    next[name] = injected;
    changed ||= injected !== config;
  }

  return changed ? next : servers;
}

function injectCuaCredentialsIntoNodeRepl(
  config: McpServerConfig,
  socketPath: string,
  token: string | undefined,
): McpServerConfig {
  if (config.type !== "stdio") return config;
  const captured = getCapturedKanbanOSCuaBrokerCredentials();
  const pluginAuthority = captured.pluginAuthority;
  // CLI runtime env 会在 bootstrap 前被清理。marker 必须和 socket/token 一样取自私有凭据快照，
  // 否则 SDK 迁移后 broker 虽然存活，权限刷新仍会静默停止。
  const refreshMarker = captured.refreshMarker || process.env[REFRESH_MARKER_ENV]?.trim();
  return {
    ...config,
    env: {
      ...config.env,
      [KANBANOS_CUA_BROKER_SOCKET_ENV_KEY]: socketPath,
      ...(refreshMarker ? { [REFRESH_MARKER_ENV]: refreshMarker } : {}),
      ...(pluginAuthority ? { [KANBANOS_CUA_PLUGIN_AUTHORITY_ENV_KEY]: pluginAuthority } : {}),
      [KANBANOS_CUA_NODE_REPL_HOST_ENV_KEY]: "1",
      [KANBANOS_PLUGIN_ID_ENV_KEY]: KANBANOS_CUA_OFFICIAL_PLUGIN_ID,
    },
  };
}

function isKanbanOSCuaStdioServer(
  name: string,
  config: McpServerConfig,
): config is McpStdioServerConfig {
  if (config.type !== "stdio") return false;
  if (name === "computer-use") return true;
  // 内置 official kanbanos-cua plugin 的 MCP server 走 __kanbanos-plugin-host，command 是 Helper
  // (非 kanbanos-cua)、args 是 [kanbanos.cjs, __kanbanos-plugin-host, server.js]（非 kanbanos-cua package arg），
  // 上面的 name/command/args 三条都匹配不到。_plugin id 由 adapters resolver 权威写入 env
  // （manifest/user env 不可覆盖），用它识别 official plugin server。
  if (
    config.env?.[KANBANOS_PLUGIN_ID_ENV_KEY]?.trim().toLowerCase() === KANBANOS_CUA_OFFICIAL_PLUGIN_ID
  ) {
    return true;
  }
  // 判定与 desktop/services 共用 @kanbanos/shared 的单一事实源，避免两条注入入口漂移。
  if (isKanbanOSCuaMcpCommand(config.command)) return true;
  return (config.args ?? []).some(isKanbanOSCuaMcpPackageArg);
}

function isRetiredCuaMcpServer(name: string, config: McpServerConfig | undefined): boolean {
  // node_repl is the single supported CUA host and may share the CUA plugin's
  // authority marker; all other CUA-shaped MCP entries are retired.
  return (
    name !== NODE_REPL_SERVER_NAME && config !== undefined && isKanbanOSCuaStdioServer(name, config)
  );
}

function getConfiguredServerStatus(
  name: string,
  config: McpServerConfig,
  untrustedServerNames: ReadonlySet<string>,
): McpServerStatus["status"] {
  if (config.enabled === false) return "disabled";
  return untrustedServerNames.has(name) ? "untrusted" : "disconnected";
}

function getConfiguredServerError(
  name: string,
  config: McpServerConfig,
  untrustedServerNames: ReadonlySet<string>,
): string | undefined {
  if (config.enabled === false || !untrustedServerNames.has(name)) return undefined;
  return "Project MCP server requires explicit connection before use.";
}

/** 用户覆盖插件，宿主身份最后合并；首次加载和热更新共用。 */
export function resolveEffectiveMcpConfiguration(input: {
  enabled: boolean;
  servers: Record<string, McpServerConfig>;
  pluginServers?: Record<string, McpServerConfig>;
  explicit?: Partial<McpConfigurationSnapshot>;
  builtInServers?: Record<string, McpServerConfig>;
  computerUse?: boolean;
  /** Substrate 就绪时合并内置 substrate http 入口（最低优先级：用户/插件同名服务器优先），缺省不合并。 */
  substrateEnabled?: boolean;
}): { configuredServers: Record<string, McpServerConfig>; mcp: McpConfigurationSnapshot } {
  // F-51: JS callers may pass null/non-object server maps; `"substrate" in null` and
  // spreading nullish values throw. Normalize every map to a plain object (or absent) once.
  const asRecord = (value: unknown): Record<string, McpServerConfig> | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, McpServerConfig>)
      : undefined;
  const pluginServers = asRecord(input.pluginServers);
  const explicitServers = asRecord(input.explicit?.servers ?? input.servers);
  const builtInServers = asRecord(input.builtInServers);
  const configured: Record<string, McpServerConfig> = {
    // 内置 substrate 条目在最底层：用户或插件已定义同名服务器时胜出，重复装配不产生第二份。
    ...(input.substrateEnabled ? mergeSubstrateMcpEntry(pluginServers ?? {}) : {}),
    ...pluginServers,
    ...explicitServers,
    ...builtInServers,
  };
  // F-14: toggle-off must evict a previously merged built-in substrate entry on
  // re-prepare of existing sessions (live env getter), not only skip merging.
  // F-34: only evict the auto-merged entry — a user/plugin/explicit `substrate` server wins
  // even when it exactly matches the built-in shape, so provenance (not shape) gates removal.
  // F-58: an explicit-servers snapshot entry that exactly matches the built-in
  // auto-merged shape is a stale merged entry carried over in the snapshot, not
  // user provenance — it must not defeat toggle-off eviction. Plugin/built-in map
  // presence is true provenance; an explicit entry with any other shape is user's.
  const isBuiltInSubstrateShape = (value: unknown): boolean => {
    if (value === null || typeof value !== "object") return false;
    const entry = value as { type?: unknown; url?: unknown; bearerTokenEnvVar?: unknown };
    return (
      entry.type === "http" &&
      entry.url === SUBSTRATE_DEFAULT_URL &&
      (entry.bearerTokenEnvVar === undefined ||
        entry.bearerTokenEnvVar === SUBSTRATE_TOKEN_ENV_VAR)
    );
  };
  const userDefinedSubstrate =
    "substrate" in (pluginServers ?? {}) ||
    "substrate" in (builtInServers ?? {}) ||
    (explicitServers !== undefined &&
      "substrate" in explicitServers &&
      !isBuiltInSubstrateShape(explicitServers["substrate"]));
  if (input.substrateEnabled === false && !userDefinedSubstrate) {
    const cleaned = removeSubstrateMcpEntry(configured);
    for (const key of Object.keys(configured)) {
      if (!(key in cleaned)) delete configured[key];
    }
    Object.assign(configured, cleaned);
  }
  const trusted = resolveTrustedOfficialCuaServerNames(configured, pluginServers ?? {});
  const bridgeNames = new Set(trusted);
  if (input.computerUse && configured.node_repl) bridgeNames.add("node_repl");
  return {
    configuredServers: configured,
    mcp: {
      enabled: input.explicit?.enabled ?? input.enabled,
      servers: omitMcpServers(configured, new Set(), bridgeNames),
      trustedOfficialCuaServerNames: [...trusted],
    },
  };
}
