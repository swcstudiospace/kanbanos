import { resolve } from "node:path";
import { createConfigWithPluginMigrations } from "@kanbanos/adapters/config";
import { createNodeCustomCommandAdapter } from "@kanbanos/adapters/commands";
import type {
  CustomCommandContent,
  CustomCommandDiagnostic,
  CustomCommandLoadOutcome,
  CustomCommandRoot,
  Logger,
} from "@kanbanos/contracts";
import { resolveKanbanOSPlugins, type ResolveKanbanOSPluginsOptions } from "./plugins.js";
import { collectDisabledPaths } from "./skill-command-overrides.js";

export interface ListKanbanOSCustomCommandsOptions {
  workspaceIdentity?: string;
  remoteSessionId?: string;
  pluginPreparation?: ResolveKanbanOSPluginsOptions["pluginPreparation"];
  pluginDiscovery?: ResolveKanbanOSPluginsOptions["pluginDiscovery"];
  env?: NodeJS.ProcessEnv;
  homeDirectory?: string;
  logger?: Logger;
  projectConfigPath?: string;
  skipUserConfig?: boolean;
  userConfigPath?: string;
  workingDirectory?: string;
  additionalDirectories?: readonly string[];
  /** 内置 connector 命令根（connectors-boot 的 handle.commandRoots()）；优先级排在所有用户/项目根之前。 */
  connectorCommandRoots?: readonly CustomCommandRoot[];
  /** 被 KanbanOS 内置命令遮蔽的 connector 命令名（aggregate() 的 shadowedBuiltins）；命名的命令若来自 connector 根则被排除——内置命令永不被 connector 命令遮蔽。 */
  connectorShadowedCommandNames?: ReadonlySet<string>;
  /** aggregate() 碰撞落选名单（按根路径）：裸名已判给另一 connector 的命令，其 markdown 副本不得在发现中绑定裸名（见 ConnectorBootHandle.collisionLosersByRoot）。 */
  connectorCollisionLoserNamesByRoot?: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface InspectKanbanOSCustomCommandOptions extends ListKanbanOSCustomCommandsOptions {
  name: string;
}

export interface KanbanOSCustomCommandInspection {
  command: CustomCommandContent;
  diagnostics: CustomCommandDiagnostic[];
}

export async function listKanbanOSCustomCommands(
  options: ListKanbanOSCustomCommandsOptions = {},
): Promise<CustomCommandLoadOutcome> {
  const discovery = await createCustomCommandDiscovery(options);
  const outcome = await discovery.adapter.discoverCommands({
    workingDirectory: discovery.workingDirectory,
  });
  if (options.connectorShadowedCommandNames === undefined && options.connectorCollisionLoserNamesByRoot === undefined) return outcome;
  return {
    ...outcome,
    commands: outcome.commands.filter(
      (command) => !isShadowedConnectorCommand(command, options),
    ),
  };
}

/** True when the command must be withheld: it came from a connector root and its bare name is owned by a KanbanOS built-in, or the aggregate assigned the bare name to another connector (collision loser for this root). */
function isShadowedConnectorCommand(
  command: { name: string; rootPath: string },
  options: ListKanbanOSCustomCommandsOptions,
): boolean {
  if (options.connectorCollisionLoserNamesByRoot?.get(command.rootPath)?.has(command.name)) return true;
  const shadowed = options.connectorShadowedCommandNames;
  if (shadowed === undefined || !shadowed.has(command.name)) return false;
  return (options.connectorCommandRoots ?? []).some((root) => root.path === command.rootPath);
}

export async function inspectKanbanOSCustomCommand(
  options: InspectKanbanOSCustomCommandOptions,
): Promise<KanbanOSCustomCommandInspection> {
  const discovery = await createCustomCommandDiscovery(options);
  const workingDirectory = discovery.workingDirectory;
  const adapter = discovery.adapter;
  const outcome = await adapter.discoverCommands({ workingDirectory });
  const normalizedName = normalizeCommandName(options.name);
  if (
    !outcome.commands.some(
      (command) => command.name === normalizedName && !isShadowedConnectorCommand(command, options),
    )
  ) {
    throw new Error(`Custom command not found: ${options.name}`);
  }

  return {
    command: await adapter.loadCommand({
      name: normalizedName,
      workingDirectory,
    }),
    diagnostics: outcome.diagnostics,
  };
}

export async function loadKanbanOSCustomCommand(
  options: InspectKanbanOSCustomCommandOptions,
): Promise<CustomCommandContent> {
  const discovery = await createCustomCommandDiscovery(options);
  const command = await discovery.adapter.loadCommand({
    name: normalizeCommandName(options.name),
    workingDirectory: discovery.workingDirectory,
  });
  if (isShadowedConnectorCommand(command.metadata, options)) {
    throw new Error(`Custom command not found: ${options.name}`);
  }
  return command;
}

async function createCustomCommandDiscovery(options: ListKanbanOSCustomCommandsOptions) {
  const workingDirectory = resolve(options.workingDirectory ?? process.cwd());
  const configResult = await createConfigWithPluginMigrations({
    env: options.env,
    projectConfigPath: options.projectConfigPath,
    workingDirectory,
    skipUserConfig: options.skipUserConfig,
    userConfigPath: options.userConfigPath,
  });
  const pluginOutcome = await resolveKanbanOSPlugins({
    pluginPreparation: options.pluginPreparation,
    pluginDiscovery: options.pluginDiscovery,
    workspaceIdentity: options.workspaceIdentity,
    remoteSessionId: options.remoteSessionId,
    configResult,
    env: options.env,
    logger: options.logger,
    projectConfigPath: options.projectConfigPath,
    skipUserConfig: options.skipUserConfig,
    userConfigPath: options.userConfigPath,
    workingDirectory,
  });
  return {
    adapter: createNodeCustomCommandAdapter({
      extraResolvedRoots: [...(options.connectorCommandRoots ?? []), ...pluginOutcome.commandRoots],
      // shadowedBuiltins 对每个 connector 根生效，碰撞落选名单按根生效；
      // 两者合并为按根扣留名单交给 adapter 在去重前剔除（后置过滤会误杀胜者副本）。
      withheldRootCommandNames: buildWithheldRootCommandNames(options),
      frontmatterNameRoots: new Set((options.connectorCommandRoots ?? []).map((root) => root.path)),
      disabledPaths: collectDisabledPaths(configResult.config.commandOverrides),
      homeDirectory: options.homeDirectory,
      additionalDirectories: options.additionalDirectories,
    }),
    workingDirectory,
  };
}

function buildWithheldRootCommandNames(
  options: ListKanbanOSCustomCommandsOptions,
): ReadonlyMap<string, ReadonlySet<string>> {
  const byRoot = new Map<string, Set<string>>();
  const add = (rootPath: string, names: Iterable<string>): void => {
    const existing = byRoot.get(rootPath) ?? new Set<string>();
    for (const name of names) existing.add(name);
    byRoot.set(rootPath, existing);
  };
  if (options.connectorShadowedCommandNames !== undefined) {
    for (const root of options.connectorCommandRoots ?? []) {
      add(root.path, options.connectorShadowedCommandNames);
    }
  }
  for (const [rootPath, names] of options.connectorCollisionLoserNamesByRoot ?? []) {
    add(rootPath, names);
  }
  return byRoot;
}

function normalizeCommandName(name: string): string {
  return name.trim().replace(/^\/+/, "").toLowerCase();
}
