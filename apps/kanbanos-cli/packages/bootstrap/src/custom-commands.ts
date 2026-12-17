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
  if (options.connectorShadowedCommandNames === undefined) return outcome;
  return {
    ...outcome,
    commands: outcome.commands.filter(
      (command) => !isShadowedConnectorCommand(command, options),
    ),
  };
}

/** True when the command came from a connector root and its bare name is owned by a KanbanOS built-in. */
function isShadowedConnectorCommand(
  command: { name: string; rootPath: string },
  options: ListKanbanOSCustomCommandsOptions,
): boolean {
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
      disabledPaths: collectDisabledPaths(configResult.config.commandOverrides),
      homeDirectory: options.homeDirectory,
      additionalDirectories: options.additionalDirectories,
    }),
    workingDirectory,
  };
}

function normalizeCommandName(name: string): string {
  return name.trim().replace(/^\/+/, "").toLowerCase();
}
