// Bootstrap public API surface.

export * from "./app/create-app.js";
export type {
  ListKanbanOSSessionsOptions,
  PromptInput,
  ResolveLatestSessionOptions,
  ResumeOptions,
  RunKanbanOSProtocolAgentOptions,
  SendInputOptions,
  SendInputResult,
  SetLocaleResult,
  SteerTurnOptions,
  SubmitPromptOptions,
  UserPromptInput,
  KanbanOSApp,
  KanbanOSAppOptions,
  KanbanOSModelOption,
} from "./app/types.js";
export * from "./auth-login.js";
export {
  inspectKanbanOSCustomCommand,
  listKanbanOSCustomCommands,
  loadKanbanOSCustomCommand,
} from "./custom-commands.js";
export type {
  InspectKanbanOSCustomCommandOptions,
  ListKanbanOSCustomCommandsOptions,
  KanbanOSCustomCommandInspection,
} from "./custom-commands.js";
export { createModelAdapter } from "./model-factory.js";
export type { CreateModelAdapterOptions } from "./model-factory.js";
export {
  createDefaultProviderEndpointRoutingPort,
  resolveProcessProviderEndpointRoutingPort,
} from "./provider-endpoint-routing.js";
export type {
  CreateDefaultProviderEndpointRoutingPortOptions,
  ResolveProcessProviderEndpointRoutingPortOptions,
} from "./provider-endpoint-routing.js";
export { startProcessProviderRegistryRuntime } from "./app/process-provider-registry-runtime.js";
export type { ProcessProviderRegistryRuntimeOptions } from "./app/process-provider-registry-runtime.js";
export {
  addKanbanOSPluginMarketplace,
  getKanbanOSPluginsOverview,
  installKanbanOSMarketplacePlugin,
  listKanbanOSPlugins,
  removeKanbanOSPluginMarketplace,
  resolveKanbanOSPlugins,
  setKanbanOSPluginEnabled,
  uninstallKanbanOSMarketplacePlugin,
  updateKanbanOSMarketplacePlugin,
  updateKanbanOSPluginMarketplace,
  validateKanbanOSPluginPath,
} from "./plugins.js";
export type {
  AddKanbanOSMarketplaceOptions,
  InstallKanbanOSMarketplacePluginOptions,
  ListKanbanOSPluginsOptions,
  RemoveKanbanOSMarketplaceOptions,
  ResolveKanbanOSPluginsOptions,
  SetKanbanOSPluginEnabledOptions,
  SetKanbanOSPluginEnabledResult,
  UninstallKanbanOSMarketplacePluginOptions,
  UpdateKanbanOSMarketplaceOptions,
  UpdateKanbanOSMarketplacePluginOptions,
  ValidateKanbanOSPluginPathOptions,
  KanbanOSAvailablePluginData,
  KanbanOSInstalledPluginData,
  KanbanOSMarketplaceSummaryData,
  KanbanOSMarketplaceUpdateData,
  KanbanOSPluginInstallData,
  KanbanOSPluginUpdateData,
  KanbanOSPluginsOverviewData,
} from "./plugins.js";
export { runKanbanOSProtocolAgent } from "./kanbanos-protocol-entrypoint.js";
export {
  collectConnectorDisableAttempts,
  CONNECTOR_ROOT_PRIORITY_BASE,
  CONNECTOR_SKILL_DIRS,
  resolveConnectorsRoot,
  startConnectorBoot,
} from "./connectors-boot/index.js";
export type {
  ConnectorBootHandle,
  ConnectorBootOptions,
  ConnectorBootState,
  ConnectorDisableAttempt,
} from "./connectors-boot/index.js";
// Exposed for the CLI's --output-format stream-json: it needs the same event
// shape the protocol server emits, rather than inventing a second one.
export { mapSessionEvent } from "./kanbanos-protocol/session-mapper.js";
export { prepareKanbanOSTelemetryEnv, shutdownKanbanOSTelemetry } from "./telemetry-bootstrap.js";
export type { SessionTranscriptMessage, SessionTranscriptPart } from "./session-transcript.js";
export { listKanbanOSSessions, resolveLatestSession } from "./sessions.js";
export { inspectKanbanOSSkill, listKanbanOSSkills } from "./skills.js";
export type {
  InspectKanbanOSSkillOptions,
  ListKanbanOSSkillsOptions,
  KanbanOSSkillInspection,
} from "./skills.js";
// Exposed for the CLI's headless slash routing: it must decide "is this a real
// custom command?" with the *same* reserved-name gate the app facade's
// customCommandPromptResolver applies, or the two disagree and a reserved name
// reaches the model as literal prompt text. See prompt-command.ts.
export { isReservedKanbanOSSlashCommandName } from "./slash-command-surface.js";
export {
  grantWorkspaceHookTrust,
  inspectWorkspaceHookTrust,
  revokeWorkspaceHookTrustCli,
} from "./workspace-hook-trust-cli.js";
export type {
  WorkspaceHookTrustCliItem,
  WorkspaceHookTrustCliStatus,
  WorkspaceHookTrustCliTarget,
} from "./workspace-hook-trust-cli.js";

export {
  createOfficialPluginPreparation,
  type OfficialPluginPreparation,
} from "./app/bundled-plugins.js";
// 嵌入式调用复用产品请求装配，避免来源头与网络配置漂移。
export { createRuntimeAiSdkModelExecutionConfig } from "./model-config.js";
