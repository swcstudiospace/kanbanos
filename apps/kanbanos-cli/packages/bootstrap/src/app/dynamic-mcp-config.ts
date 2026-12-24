import { join } from "node:path";
import {
  createDynamicMcpConfigSource,
  type McpConfigurationSourceOptions,
} from "@kanbanos/adapters/mcp";
import { resolvePath, type ConfigResult } from "@kanbanos/adapters/config";
import { discoverWorkspaceHookConfigPathsAsync } from "@kanbanos/shared/workspace-hook-discovery";
import type { AgentRuntimeConfig } from "@kanbanos/core";
import type { Logger, McpServerConfig, PluginLoadOutcome } from "@kanbanos/contracts";
import { mcpConfigKey } from "@kanbanos/contracts";
import type { KanbanOSAppOptions } from "./types.js";
import { getPluginStorageRoot } from "./paths.js";
import { DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS } from "./official-plugin-definitions.js";
import { resolveEffectiveMcpConfiguration } from "../mcp-config.js";
import {
  injectNodeReplBrowserBroker,
  type NodeReplBrowserBroker,
} from "./node-repl-browser-broker.js";

export async function createAppMcpConfigurationSource(input: {
  options: KanbanOSAppOptions;
  configResult: ConfigResult;
  runtimeFeatures: AgentRuntimeConfig["runtimeFeatures"];
  pluginOutcome: PluginLoadOutcome;
  builtInMcpServers: Record<string, McpServerConfig>;
  cliStorageRoot: string;
  workingDirectory: string;
  getNodeReplBrowserBroker?: () => NodeReplBrowserBroker | undefined;
  logger: Logger;
}) {
  const { options, workingDirectory, configResult } = input;
  // app（包括 fork）拥有自己的连接；借用 child 由 runtime 工厂装配，不经过此入口。
  const projectPaths = await discoverWorkspaceHookConfigPathsAsync({
    workingDirectory,
    explicitProjectConfigPath: options.projectConfigPath,
    includeMissing: true,
  });
  const userPath = options.skipUserConfig ? undefined : configResult.sources.user.path;
  let prepareCache:
    | { servers: unknown; pluginServers: unknown; enabled: unknown; substrateEnabled: unknown; computerUse: unknown; explicit: unknown; builtInServers: unknown; builtInKey: string; result: ReturnType<typeof resolveEffectiveMcpConfiguration> }
    | undefined;
  const paths = projectPaths.map((ref) => ref.path);
  // MCP 的既有专用优先级是 user 覆盖 project，与配置来源标记无关。
  if (userPath) paths.push(userPath);
  const sourceOptions: McpConfigurationSourceOptions = {
    configPaths: paths,
    userConfigPath: userPath,
    fallbackPaths: {
      ...(userPath ? { [userPath]: join(resolvePath("~/"), ".agents", "mcp.json") } : {}),
      [join(workingDirectory, ".kanbanos", "config.json")]: join(
        workingDirectory,
        ".agents",
        "mcp.json",
      ),
    },
    pluginStorageRoot: options.pluginStorageRoot ?? getPluginStorageRoot(input.cliStorageRoot),
    pluginRoots: input.pluginOutcome.plugins,
    explicitServers: options.runtimeConfig?.mcp?.servers,
    workingDirectory,
    env: options.env,
    defaultEnabledPlugins: new Set(DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS),
    logger: input.logger,
    prepare(servers, pluginServers, enabled) {
      // F-10: memoize on input identity + cheap getter values so frequent
      // getSnapshot reads do not redo full assembly when nothing changed.
      // F-11: substrateEnabled only drives toggle-off removal; no built-in
      // substrate entry is auto-merged when enabled (phoenix-supervision §7).
      const substrateEnabled =
        options.env?.["KANBANOS_SUBSTRATE_ENABLED"] === undefined
          ? undefined
          : options.env["KANBANOS_SUBSTRATE_ENABLED"] === "1";
      const computerUse = input.runtimeFeatures?.computerUse === true;
      const explicit = options.runtimeConfig?.mcp;
      const builtInKey = mcpConfigKey(input.builtInMcpServers);
      const cache = prepareCache;
      let effective: ReturnType<typeof resolveEffectiveMcpConfiguration>;
      if (cache && cache.servers === servers && cache.pluginServers === pluginServers && cache.enabled === enabled && cache.substrateEnabled === substrateEnabled && cache.computerUse === computerUse && cache.explicit === explicit && cache.builtInServers === input.builtInMcpServers && cache.builtInKey === builtInKey) {
        effective = cache.result;
      } else {
        effective = resolveEffectiveMcpConfiguration({
          enabled, servers, pluginServers, explicit,
          builtInServers: input.builtInMcpServers, computerUse, substrateEnabled,
        });
        prepareCache = { servers, pluginServers, enabled, substrateEnabled, computerUse, explicit, builtInServers: input.builtInMcpServers, builtInKey, result: effective };
      }
      const broker =
        effective.mcp.servers.node_repl?.type === "stdio"
          ? input.getNodeReplBrowserBroker?.()
          : undefined;
      return broker
        ? { ...effective.mcp, servers: injectNodeReplBrowserBroker(effective.mcp.servers, broker) }
        : effective.mcp;
    },
  };
  // 同一进程内输入相同的会话共用一组 watcher 与读盘结果；prepare 仍按会话执行。
  return options.mcpConfigSourceRegistry
    ? options.mcpConfigSourceRegistry.acquire(sourceOptions)
    : createDynamicMcpConfigSource(sourceOptions);
}
