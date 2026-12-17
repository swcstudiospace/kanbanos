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
  /** aggregate() qualified 改名表（按根路径）：裸名已判给内置/另一 connector 的命令，其 markdown 副本在发现中改名为 qualified 名（见 ConnectorBootHandle.qualifiedNamesByRoot）。 */
  connectorQualifiedCommandNamesByRoot?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** aggregate() 代码命令扣留表（按根路径）：与代码命令同名的 markdown 文件在发现中扣留（见 ConnectorBootHandle.withheldNamesByRoot）。 */
  connectorWithheldCommandNamesByRoot?: ReadonlyMap<string, ReadonlySet<string>>;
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
  if (options.connectorShadowedCommandNames === undefined && options.connectorQualifiedCommandNamesByRoot === undefined && options.connectorWithheldCommandNamesByRoot === undefined) return outcome;
  return {
    ...outcome,
    commands: outcome.commands.filter(
      (command) => !isShadowedConnectorCommand(command, options) && !isWithheldConnectorCommand(command, options),
    ),
  };
}

/** True when the command must be withheld: it came from a connector root and its bare name is owned by a KanbanOS built-in. (Collision losers are not withheld — discovery renames them to their qualified name; see connectorQualifiedCommandNamesByRoot.) */
function isShadowedConnectorCommand(
  command: { name: string; rootPath: string },
  options: ListKanbanOSCustomCommandsOptions,
): boolean {
  const shadowed = options.connectorShadowedCommandNames;
  if (shadowed === undefined || !shadowed.has(command.name)) return false;
  // Both sides are resolve()-normalized: a root spelled with a trailing
  // separator, `..` segments or a symlinked alias must still match the
  // adapter-reported rootPath, or this backstop silently stops filtering.
  return (options.connectorCommandRoots ?? []).some(
    (root) => resolve(root.path) === resolve(command.rootPath),
  );
}

/** True when the command came from a connector root and its name is on that root's withheld list (code-command markdown twins). The adapter already withholds these in discovery/load via the merged withheld map; this is the same defence-in-depth backstop as isShadowedConnectorCommand, so list/inspect/load all reject a withheld twin even if a caller's adapter was built without the tables. Root matching is resolve()-normalized on both sides, for the same reason as the shadowed backstop. */
function isWithheldConnectorCommand(
  command: { name: string; rootPath: string },
  options: ListKanbanOSCustomCommandsOptions,
): boolean {
  for (const [rootPath, names] of options.connectorWithheldCommandNamesByRoot ?? []) {
    if (resolve(rootPath) === resolve(command.rootPath) && names.has(command.name)) return true;
  }
  return false;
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
      (command) => command.name === normalizedName && !isShadowedConnectorCommand(command, options) && !isWithheldConnectorCommand(command, options),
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
  if (isShadowedConnectorCommand(command.metadata, options) || isWithheldConnectorCommand(command.metadata, options)) {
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
      qualifiedRootCommandNames: buildQualifiedRootCommandNames(options),
      withheldRootCommandNames: buildWithheldRootCommandNames(options),
      frontmatterNameRoots: new Set((options.connectorCommandRoots ?? []).map((root) => root.path)),
      disabledPaths: collectDisabledPaths(configResult.config.commandOverrides),
      homeDirectory: options.homeDirectory,
      additionalDirectories: options.additionalDirectories,
    }),
    workingDirectory,
  };
}

function buildQualifiedRootCommandNames(
  options: ListKanbanOSCustomCommandsOptions,
): ReadonlyMap<string, ReadonlyMap<string, string>> {
  // 改名表由 boot handle 按聚合结果给出（仅碰撞落选者）；这里只做透传。
  return options.connectorQualifiedCommandNamesByRoot ?? new Map();
}

function buildWithheldRootCommandNames(
  options: ListKanbanOSCustomCommandsOptions,
): ReadonlyMap<string, ReadonlySet<string>> {
  // shadowedBuiltins 对每个 connector 根生效：adapter 在去重前整体扣留，
  // isShadowedConnectorCommand 的后置过滤只是兜底。
  const byRoot = new Map<string, ReadonlySet<string>>();
  if (options.connectorShadowedCommandNames !== undefined) {
    for (const root of options.connectorCommandRoots ?? []) {
      byRoot.set(root.path, options.connectorShadowedCommandNames);
    }
  }
  // 代码命令的 markdown 孪生按根扣留（与 shadowed 合并到同一根的集合）。
  for (const [rootPath, names] of options.connectorWithheldCommandNamesByRoot ?? []) {
    const merged = new Set(byRoot.get(rootPath) ?? []);
    for (const name of names) merged.add(name);
    byRoot.set(rootPath, merged);
  }
  return byRoot;
}

function normalizeCommandName(name: string): string {
  return name.trim().replace(/^\/+/, "").toLowerCase();
}
