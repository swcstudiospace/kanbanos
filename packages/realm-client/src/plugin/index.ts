/**
 * Dual-Harness plugin layer for @kanbanos/realm-client (Wave 3). The generic contract
 * machinery is under `./contract/`; the Realm wrapper + held MCP transport under `./realm/`.
 */
export {
  validatePluginManifest,
  loadPluginManifest,
  negotiateContractVersion,
  admittedMajors,
  parseSemver,
} from "./contract/manifest.js";
export {
  canonicalJson,
  computeCatalogueFingerprint,
  diffCatalogues,
  sha256Hex,
} from "./contract/fingerprint.js";
export { validateJsonSchema } from "./contract/json-schema.js";
export { PluginBus } from "./contract/bus.js";
export {
  PLUGIN_CONTRACT_VERSION,
  PLUGIN_ERROR_CODES,
  PLUGIN_HEALTH_STATES,
  PLUGIN_EVENT_CLASSES,
} from "./contract/types.js";
export type {
  DiscoveredTool,
  FingerprintAlgorithm,
  HostContractDeclaration,
  InvocationCaller,
  InvocationRequest,
  PluginBlockedSurface,
  PluginDiscoveryRecord,
  PluginErrorCode,
  PluginEventClass,
  PluginEventEnvelope,
  PluginHealth,
  PluginHealthDetail,
  PluginInvocationResult,
  PluginLifecycleState,
  PluginLogger,
  PluginManifest,
  PluginReceipt,
  PluginSink,
  ReceiptOutcome,
  SurfaceCatalogue,
} from "./contract/types.js";
export { RealmPlugin, createRealmPlugin, defaultRealmManifestPath } from "./realm/plugin.js";
export type {
  DaemonProbe,
  RealmPluginOptions,
  RealmPluginRecord,
  RealmPluginRefreshRound,
} from "./realm/config.js";
export {
  HeldRealmMcpTransport,
  RealmTransportError,
  resolveRealmCliCommand,
} from "./realm/transport.js";
export type {
  HeldRealmMcpTransportOptions,
  RealmPluginTransport,
  RealmSurfaceOutcome,
  RealmTransportDispatchRecord,
  RealmTransportFailureKind,
  RealmTransportSpawnRecord,
} from "./realm/transport.js";
export { mapClientRefusal, mapSurfaceRefusal } from "./realm/taxonomy.js";
export type { RefusalMapping } from "./realm/taxonomy.js";
export {
  REALM_ADMITTED_TOOL_NAMES,
  REALM_GIT_OPS,
  validateToolArguments,
  isWorkspaceRelativePath,
} from "./realm/arguments.js";
export type { ToolValidation, ToolValidationFail, ToolValidationOk } from "./realm/arguments.js";
