import type { TuiReadClipboardImage, TuiWriteClipboardText } from "@kanbanos/tui";
import type { UiLocale } from "@kanbanos/i18n";
import type { Logger } from "@kanbanos/contracts";
import type {
  createManagedCdpBrowserRuntime,
  ManagedCdpBrowserRuntimeOptions,
} from "@kanbanos/adapters/browser";
import type {
  createDefaultProviderEndpointRoutingPort,
  createModelAdapter,
  createKanbanOSApp,
  CreateDefaultProviderEndpointRoutingPortOptions,
  CreateModelAdapterOptions,
  configureCodingPlanApiKey,
  ConfigureCodingPlanApiKeyOptions,
  inspectKanbanOSSkill,
  inspectWorkspaceHookTrust,
  grantWorkspaceHookTrust,
  revokeWorkspaceHookTrustCli,
  inspectKanbanOSCustomCommand,
  InspectKanbanOSCustomCommandOptions,
  InspectKanbanOSSkillOptions,
  loginKanbanOSCli,
  loginBigmodelCodingPlan,
  LoginBigmodelCodingPlanOptions,
  LoginKanbanOSCliOptions,
  listKanbanOSCustomCommands,
  ListKanbanOSCustomCommandsOptions,
  loadKanbanOSCustomCommand,
  listKanbanOSSessions,
  listKanbanOSSkills,
  ListKanbanOSSessionsOptions,
  ListKanbanOSSkillsOptions,
  logoutKanbanOSCli,
  LogoutKanbanOSCliOptions,
  resolveLatestSession,
  ResolveLatestSessionOptions,
  RunKanbanOSProtocolAgentOptions,
  prepareKanbanOSTelemetryEnv,
  startProcessProviderRegistryRuntime,
  shutdownKanbanOSTelemetry,
  KanbanOSAppOptions,
} from "@kanbanos/bootstrap";
import type { CliEnv, DotenvLoadResult, LoadCliDotenvOptions } from "./env.js";
import type { PluginsCommandOverrides } from "./plugins-command.js";
import type { CliShutdownProcess } from "./shutdown.js";
import type { resolveWorkspaceGitBranch } from "./tui-workspace-git.js";

export type BootstrapModule = typeof import("@kanbanos/bootstrap");

export interface RunDependencies extends PluginsCommandOverrides {
  migrateStorage?: () => Promise<import("@kanbanos/shared/sqlite-migrations").MigrationResult>;
  protocolLifecycle?: RunKanbanOSProtocolAgentOptions["lifecycle"];
  protocolInput?: NodeJS.ReadableStream;
  createManagedCdpBrowserRuntime?: (
    options?: ManagedCdpBrowserRuntimeOptions,
  ) => ReturnType<typeof createManagedCdpBrowserRuntime>;
  createModelAdapter?: (
    options?: CreateModelAdapterOptions,
  ) => ReturnType<typeof createModelAdapter>;
  createProviderEndpointRoutingPort?: (
    options: CreateDefaultProviderEndpointRoutingPortOptions,
  ) => ReturnType<typeof createDefaultProviderEndpointRoutingPort>;
  createKanbanOSApp?: (
    options?: KanbanOSAppOptions,
  ) => Awaited<ReturnType<typeof createKanbanOSApp>> | ReturnType<typeof createKanbanOSApp>;
  /**
   * Session-event shaper for --output-format stream-json. Defaults to the
   * bootstrap module's, which is also what the protocol server uses; injectable
   * so a caller that supplies its own `createKanbanOSApp` (tests, embedders) can
   * still stream, since the bootstrap module is not loaded on that path.
   */
  mapSessionEvent?: BootstrapModule["mapSessionEvent"];
  cwd?: () => string;
  env?: CliEnv;
  inspectSkill?: (options: InspectKanbanOSSkillOptions) => ReturnType<typeof inspectKanbanOSSkill>;
  inspectWorkspaceHookTrust?: typeof inspectWorkspaceHookTrust;
  grantWorkspaceHookTrust?: typeof grantWorkspaceHookTrust;
  revokeWorkspaceHookTrustCli?: typeof revokeWorkspaceHookTrustCli;
  inspectCustomCommand?: (
    options: InspectKanbanOSCustomCommandOptions,
  ) => ReturnType<typeof inspectKanbanOSCustomCommand>;
  loginKanbanOSCli?: (options?: LoginKanbanOSCliOptions) => ReturnType<typeof loginKanbanOSCli>;
  loginBigmodelCodingPlan?: (
    options?: LoginBigmodelCodingPlanOptions,
  ) => ReturnType<typeof loginBigmodelCodingPlan>;
  configureCodingPlanApiKey?: (
    options: ConfigureCodingPlanApiKeyOptions,
  ) => ReturnType<typeof configureCodingPlanApiKey>;
  loadDotenv?: (options?: LoadCliDotenvOptions) => DotenvLoadResult;
  prepareKanbanOSTelemetryEnv?: typeof prepareKanbanOSTelemetryEnv;
  projectConfigPath?: string;
  listSessions?: (options: ListKanbanOSSessionsOptions) => ReturnType<typeof listKanbanOSSessions>;
  listCustomCommands?: (
    options: ListKanbanOSCustomCommandsOptions,
  ) => ReturnType<typeof listKanbanOSCustomCommands>;
  loadCustomCommand?: (
    options: InspectKanbanOSCustomCommandOptions,
  ) => ReturnType<typeof loadKanbanOSCustomCommand>;
  // headless slash 路由要和 app facade 的保留名 gate 用同一个判据；默认取 bootstrap 的，
  // 注入点只为让单测不必拉起整个 bootstrap 模块。见 prompt-command.ts。
  isReservedSlashCommandName?: BootstrapModule["isReservedKanbanOSSlashCommandName"];
  listSkills?: (options: ListKanbanOSSkillsOptions) => ReturnType<typeof listKanbanOSSkills>;
  logger?: Logger;
  readClipboardImage?: TuiReadClipboardImage;
  writeClipboardText?: TuiWriteClipboardText;
  resolveLatestSession?: (
    options: ResolveLatestSessionOptions,
  ) => ReturnType<typeof resolveLatestSession>;
  resolveWorkspaceGitBranch?: typeof resolveWorkspaceGitBranch;
  logoutKanbanOSCli?: (options?: LogoutKanbanOSCliOptions) => ReturnType<typeof logoutKanbanOSCli>;
  runKanbanOSProtocolAgent?: (options?: RunKanbanOSProtocolAgentOptions) => Promise<void>;
  runTui?: typeof import("@kanbanos/tui").runTui;
  skipUserConfig?: boolean;
  userConfigPath?: string;
  exitProcess?: (code: number) => void;
  shutdownCleanupTimeoutMs?: number;
  shutdownProcess?: CliShutdownProcess;
  startProcessProviderRegistryRuntime?: typeof startProcessProviderRegistryRuntime;
  shutdownKanbanOSTelemetry?: typeof shutdownKanbanOSTelemetry;
}

export type CliPermissionMode = "build" | "plan" | "edit" | "yolo" | "guarded";
export type CliRuntimeMode = CliPermissionMode | "auto";

export interface CliModeState {
  current?: CliRuntimeMode;
  override?: CliPermissionMode;
}

export interface CliTargetRequest {
  objective: string;
  replaceExisting: boolean;
}

export type ModeCapableApp = Awaited<ReturnType<typeof createKanbanOSApp>> & {
  getMode?: () => CliRuntimeMode;
  setLocale?: (locale: UiLocale) => Promise<{ locale: "en-US" | "zh-CN" }>;
  setMode?: (mode: CliRuntimeMode) => Promise<{ mode: CliRuntimeMode }>;
};

export interface CliResumeRequest {
  continueSession: boolean;
  resumeSessionId?: string;
}
