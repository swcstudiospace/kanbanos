import type {
  V4SessionDeletionParams,
  V4SessionDeletionExecuteParams,
  V4SessionDeletionPreview,
  V4SessionDeletionPreviewBatchParams,
  V4SessionDeletionPreviewBatchResult,
  V4SessionDeletionResult,
} from "@kanbanos/shared/kanbanos-protocol-v4";
import type { PluginUiToolResultNotification } from "@kanbanos/shared/mcp-apps";
import type {
  ContextComposition,
  ContextCompositionChangedEvent,
  ModelRequestMetricsFact,
} from "@kanbanos/shared/kanbanos-protocol-v4";
import type { KanbanOSAgentContextCompositionParams } from "#src/kanbanos-agent/contextCompositionClient.js";
import type {
  KanbanOSAgentPluginMentionItemsParams,
  KanbanOSAgentPluginMentionItemsResult,
} from "#src/kanbanos-agent/pluginHostQueriesClient.js";
import type {
  BackgroundBashOutputResult,
  SessionDebugSnapshot,
  KanbanOSSessionContentProfile,
} from "@kanbanos/shared";
/* eslint-disable max-lines -- KanbanOS agent service 接口集中声明 protocol/session/workspace 方法，拆分会增加 service descriptor 迁移成本。 */
import type { RemoteConversationTelemetryEvent } from "@kanbanos/shared/conversation-telemetry";
import type { Event, IDisposable } from "@kanbanos/rpc";
import { ServiceChannels } from "@kanbanos/shared";
import type {
  AppUsageRange,
  AppUsageSnapshot,
  KanbanOSTaskTokenUsageResult,
} from "@kanbanos/shared";
import type { DynamicWorkflowMode } from "@kanbanos/shared";
import type {
  KanbanOSProviderLoginBeginParams,
  KanbanOSProviderLoginBeginResult,
  KanbanOSProviderLoginCancelParams,
  KanbanOSProviderLoginCatalogResult,
  KanbanOSProviderLoginPollParams,
  KanbanOSProviderLoginPollResult,
  KanbanOSProviderValidateParams,
  KanbanOSProviderValidateResult,
  KanbanOSMuseBridgeConnectParams,
  KanbanOSMuseBridgeConnectResult,
  KanbanOSMuseBridgeStatus,
  KanbanOSMuseBridgeVerifyResult,
  KanbanOSToolkitSnapshot,
  KanbanOSToolkitToolId,
  KanbanOSSteeringApplication,
  KanbanOSSteeringPauseResult,
  KanbanOSSteeringReceiveResult,
  KanbanOSSteeringRequest,
  KanbanOSSteeringSender,
  KanbanOSTrustedSteeringSendersParams,
  KanbanOSSwarmHealth,
  KanbanOSSubstrateAttachStatusResult,
  KanbanOSSubstrateAttachStatus,
  KanbanOSSubstrateSessionBindingParams,
} from "@kanbanos/shared";
import type { KanbanOSAutomation, KanbanOSAutomationRun } from "@kanbanos/shared";
import type {
  KanbanOSStorageStartupState,
  KanbanOSDeliveryKind,
  KanbanOSAgentMcpServer,
  KanbanOSBackgroundTurnAttribution,
  TraceId,
  KanbanOSSessionCompactResult,
  KanbanOSSessionGoalAction,
  KanbanOSSessionGoalResult,
  KanbanOSMessageWithParts,
  ModelSelection,
  KanbanOSSessionImportHistory,
  KanbanOSPermissionRequestParams,
  AgentLaneResourceSample,
  KanbanOSMcpTelemetryEvent,
  KanbanOSMcpResourceSample,
  KanbanOSToolExecResource,
  KanbanOSProcessChildProcess,
  KanbanOSMcpListResult,
  WorkspaceMcpTrustDecision,
  KanbanOSWorkspaceMcpTrustResult,
  KanbanOSPluginsListResult,
  KanbanOSPluginsOverviewResult,
  KanbanOSPluginsMarketplaceMutationResult,
  KanbanOSPluginsInstallResult,
  KanbanOSPluginsReferenceCatalogResult,
  KanbanOSSkillsReferenceCatalogResult,
  KanbanOSMcpReadResourceResult,
  KanbanOSMcpUiCallToolResult,
  KanbanOSMcpUiCancelCallResult,
  KanbanOSMcpUiReadResourceResult,
  KanbanOSMcpUiListResourcesResult,
  KanbanOSMcpUiAppToolAcceptedResult,
  KanbanOSMcpUiRegisterAppToolsResult,
  KanbanOSMcpUiUnregisterAppToolsResult,
  KanbanOSMcpUiListResourceTemplatesResult,
  KanbanOSPluginsListUiSurfacesResult,
  KanbanOSWorkflowsDeleteResult,
  KanbanOSWorkflowsForRunResult,
  KanbanOSWorkflowsGetResult,
  KanbanOSWorkflowsListResult,
  KanbanOSWorkflowsMoveResult,
  KanbanOSWorkflowsRunsResult,
  KanbanOSWorkflowsSaveResult,
  KanbanOSWorkflowsUpdateMetaResult,
  KanbanOSPluginsUninstallResult,
  KanbanOSPluginsRestoreBuiltinResult,
  KanbanOSPluginsConfigureResult,
  KanbanOSPluginsDescribeResult,
  KanbanOSPluginsValidateResult,
  KanbanOSPluginsSetEnabledResult,
  KanbanOSPluginsWorkspaceTrustResult,
  KanbanOSPluginsCancelOperationResult,
  KanbanOSPluginOperationProgressNotification,
  KanbanOSProviderRuntimeHeadersRequestParams,
  RequestVerificationConfig,
  KanbanOSProviderRuntimeHeadersCancelled,
  KanbanOSProviderTestModelConnectivityParams,
  KanbanOSProviderTestModelConnectivityResult,
  KanbanOSUserInputRequestParams,
  KanbanOSUserInputResponse,
  KanbanOSSessionEvent,
  KanbanOSSessionInfo,
  KanbanOSSessionMode,
  KanbanOSSessionPersistence,
  KanbanOSSessionSendResult,
  KanbanOSSessionRequestRuntimePreferencesParams,
  KanbanOSSessionRuntimePreferencesResult,
  KanbanOSSessionStateSnapshot,
  KanbanOSSessionSubagentsResult,
  KanbanOSStateUpdatedNotification,
  KanbanOSTaskClientMode,
  KanbanOSBrowserAmbientContext,
  KanbanOSWorkspacePresentation,
  KanbanOSWorkspaceGenerateTextResult,
  KanbanOSWorkspaceGenerateTextParams,
  KanbanOSWorkspaceHookTrustGrantResult,
  KanbanOSAutomationBotDeliveryTarget,
} from "@kanbanos/shared";
import type {
  ClientHello,
  CommandAck,
  CommandEnvelope,
  CommandKey,
  CommandsQueryResult,
  ConversationTopicWireCandidate,
  ConversationTelemetryInput,
  CuaPermissionObservation,
  ConversationRowTarget,
  HelloMessage,
  SessionsIndexTopicWireCandidate,
  SessionsIndexReconcileResult,
  V4AttachmentBeginResult,
  V4AttachmentChunkResult,
  V4AttachmentCommitResult,
  V4AttachmentPreviewSourceResult,
  V4AttachmentReadResult,
  V4ConversationAttachmentReadResult,
  V4ConversationAttachmentStatResult,
  V4ConnectionFlowState,
  V4ConversationFileChangesResult,
  V4ConversationFileRewindPreviewResult,
  V4ConversationInputPredictionResult,
  V4ConversationPlansResult,
  V4ConversationWorkflowRunEventsResult,
  V4ConversationWorkflowRunArtifactDataResult,
  V4ConversationWorkflowRunArtifactReadResult,
  V4ConversationWorkflowRunArtifactsResult,
  V4ConversationWorkflowRunNodeResultResult,
  V4ConversationWorkflowRunWorkspaceResult,
  V4ConversationWorkflowRunsResult,
  V4ConversationRowsRangeResult,
  V4ConversationResyncResult,
  V4ConversationSubscribeResult,
  V4SessionsIndexSubscribeResult,
  V4WorkspaceConfigSubscribeResult,
  WorkspaceConfigTopicWireCandidate,
} from "@kanbanos/shared/kanbanos-protocol-v4";
import type {
  V4SessionDataMeasureResult,
  V4SessionDataParams,
  V4SessionDataPurgeResult,
} from "@kanbanos/shared/kanbanos-protocol-v4";
import { createServiceDescriptor } from "../descriptors.js";

export * from "./kanbanosAgentPluginParams.js";
export * from "./kanbanosAgentWorkflowParams.js";
export type { KanbanOSAgentContextCompositionParams } from "#src/kanbanos-agent/contextCompositionClient.js";
export type {
  KanbanOSAgentPluginMentionItemsParams,
  KanbanOSAgentPluginMentionItemsResult,
} from "#src/kanbanos-agent/pluginHostQueriesClient.js";
import type {
  KanbanOSAgentAddPluginMarketplaceParams,
  KanbanOSAgentAutomationIdParams,
  KanbanOSAgentCancelPluginOperationParams,
  KanbanOSAgentConfigurePluginParams,
  KanbanOSAgentResetPluginConfigParams,
  KanbanOSAgentCreateAutomationParams,
  KanbanOSAgentDeleteAutomationRunParams,
  KanbanOSAgentDescribePluginParams,
  KanbanOSAgentInstallPluginParams,
  KanbanOSAgentListMcpServerStatusesParams,
  KanbanOSAgentPluginViewParams,
  KanbanOSAgentPluginReferenceCatalogParams,
  KanbanOSAgentSkillReferenceCatalogParams,
  KanbanOSAgentReadMcpResourceParams,
  KanbanOSAgentReadMcpResourceForUiParams,
  KanbanOSAgentListMcpResourcesForUiParams,
  KanbanOSAgentAppToolCallForUiParams,
  KanbanOSAgentAppToolInstanceForUiParams,
  KanbanOSAgentRegisterAppToolsForUiParams,
  KanbanOSAgentResolveAppToolCallForUiParams,
  KanbanOSAgentMcpResourceSubscriptionForUiParams,
  KanbanOSAgentCallMcpToolForUiParams,
  KanbanOSAgentCancelMcpToolCallForUiParams,
  KanbanOSAgentResolveSuggestedPluginReferenceParams,
  KanbanOSAgentRemovePluginMarketplaceParams,
  KanbanOSAgentRestoreBuiltinPluginParams,
  KanbanOSAgentSetPluginEnabledParams,
  KanbanOSAgentSetWorkspacePluginTrustParams,
  KanbanOSAgentSetAutomationEnabledParams,
  KanbanOSAgentUninstallPluginParams,
  KanbanOSAgentUpdatePluginMarketplaceParams,
  KanbanOSAgentUpdatePluginParams,
  KanbanOSAgentUpdateAutomationParams,
  KanbanOSAgentValidatePluginParams,
  KanbanOSAgentWorkspaceTarget,
} from "./kanbanosAgentPluginParams.js";
import type {
  KanbanOSAgentDeleteSavedWorkflowParams,
  KanbanOSAgentFindSavedWorkflowForRunParams,
  KanbanOSAgentGetSavedWorkflowParams,
  KanbanOSAgentListSavedWorkflowRunsParams,
  KanbanOSAgentListSavedWorkflowsParams,
  KanbanOSAgentMoveSavedWorkflowParams,
  KanbanOSAgentSaveSavedWorkflowFromRunParams,
  KanbanOSAgentUpdateSavedWorkflowMetaParams,
} from "./kanbanosAgentWorkflowParams.js";

export interface KanbanOSAgentSessionTarget extends KanbanOSAgentWorkspaceTarget {
  sessionId: string;
}

export interface KanbanOSAgentResumeSessionParams extends KanbanOSAgentSessionTarget {
  additionalDirectories?: string[];
  model?: ModelSelection;
  thoughtLevel?: string;
  mcpServers?: KanbanOSAgentMcpServer[];
  // 冷恢复会重建 runtime，工具面隔离必须和 create 保持同一安全边界（CUA 只放行 kanbanos-cua 工具、
  // 禁 Bash 等）。否则 resume 后模型可见工具面/执行权限会比创建时更宽。
  toolAllowlist?: string[];
  toolDenylist?: string[];
}

export interface KanbanOSAgentInitializeResult {
  available: boolean;
  workspaceKey: string;
  protocolName?: string;
  protocolVersion?: number;
  transportKind?: "stdio" | "websocket";
  reason?: string;
  reasonCode?: "provider_not_ready";
}

export interface KanbanOSAgentRunAutomationNowResult {
  status: "queued" | "duplicate";
}

export interface KanbanOSAgentWorkspaceRuntimeIdentity {
  generation: number;
  identity: string;
  processId?: number;
  workspaceKey: string;
}

export const KANBANOS_AGENT_RUNTIME_UNAVAILABLE_CODE = "KANBANOS_AGENT_RUNTIME_UNAVAILABLE";

export type KanbanOSAgentRuntimePolicy = "start-if-needed" | "existing-only";

export interface KanbanOSAgentRuntimeLifecycleEvent extends KanbanOSAgentWorkspaceTarget {
  workspaceKey: string;
  runtimeIdentity: KanbanOSAgentWorkspaceRuntimeIdentity;
  state: "available" | "unavailable";
}

/**
 * runtime 进程意外退出（晚于同一进程的 unavailable，退出码已知）。只用于向用户说明原因；
 * 回合、子代理的收口由 CLI 投影在重连后给出，界面不据此改写会话状态。
 */
export interface KanbanOSAgentRuntimeExitedEvent extends KanbanOSAgentWorkspaceTarget {
  workspaceKey: string;
  runtimeIdentity: KanbanOSAgentWorkspaceRuntimeIdentity;
  exitCode: number | null;
  signal: string | null;
  /** `native_out_of_memory`：Windows 0xE0000008，系统可提交内存耗尽。 */
  cause?: "native_out_of_memory";
  exitedAt: number;
}

export type KanbanOSAgentCuaPermissionObservation = CuaPermissionObservation &
  KanbanOSAgentWorkspaceTarget;

export interface KanbanOSAgentCreateSessionParams extends KanbanOSAgentWorkspaceTarget {
  projectId?: string | null;
  additionalDirectories?: string[];
  sessionId?: string;
  sessionTraceId?: TraceId;
  parentSessionId?: string;
  mode?: KanbanOSSessionMode;
  model?: ModelSelection;
  persistence?: KanbanOSSessionPersistence;
  thoughtLevel?: string;
  /** automation 执行会话关闭模型二次命名，保持首条用户 query 作为稳定标题。 */
  titleGenerationEnabled?: boolean;
  mcpServers?: KanbanOSAgentMcpServer[];
  toolAllowlist?: string[];
  toolDenylist?: string[];
  importedHistory?: KanbanOSSessionImportHistory;
}

export interface KanbanOSAgentListSessionsParams extends KanbanOSAgentWorkspaceTarget {
  sessionIds?: string[];
  runtimePolicy?: KanbanOSAgentRuntimePolicy;
  limit?: number;
}

export interface KanbanOSAgentListSessionSubagentsParams extends KanbanOSAgentSessionTarget {
  endedCursor?: string;
  endedLimit?: number;
  /** 远程 workspace 的宿主连接身份；只用于选择现有 Host，不进入 CLI wire query。 */
  remoteSessionId?: string;
}

export interface KanbanOSAgentAppUsageParams {
  range: AppUsageRange;
  timeZone?: string;
}

export interface KanbanOSAgentTaskTokenUsageParams extends KanbanOSAgentSessionTarget {}

export interface KanbanOSAgentReadSessionParams extends KanbanOSAgentSessionTarget {
  deliveryKind?: KanbanOSDeliveryKind;
  messageLimit?: number;
  afterSeq?: number;
  /** 被动索引/观察者只能读取现有 runtime，禁止为了读快照拉起 session。 */
  runtimePolicy?: KanbanOSAgentRuntimePolicy;
  /** "index" 仅供 task index：返回剥离大载荷的同结构 snapshot，禁止回写 UI 状态。 */
  contentProfile?: KanbanOSSessionContentProfile;
}

export interface KanbanOSAgentReadSessionMessagesParams extends KanbanOSAgentSessionTarget {
  afterMessageId?: string;
  limit?: number;
  direction?: "forward" | "backward";
}

export interface KanbanOSAgentReadSessionEventsParams extends KanbanOSAgentSessionTarget {
  afterSeq?: number;
  limit?: number;
  /** App 后台状态读取只观察现有 CLI，不因 runtime 消失重启。 */
  runtimePolicy?: KanbanOSAgentRuntimePolicy;
}

export type KanbanOSAgentReadWorkspacePresentationParams = KanbanOSAgentWorkspaceTarget;

export interface KanbanOSAgentGrantWorkspaceHookTrustParams extends KanbanOSAgentWorkspaceTarget {
  bundleDigest: string;
  hookDeclarationDigest: string;
}

export interface KanbanOSAgentSendPromptParamsBase extends KanbanOSAgentSessionTarget {
  modelSelection?: ModelSelection;
  modelSelectionBasis?: ModelSelection;
  modelExecution?: import("@kanbanos/shared/kanbanos-protocol-v4").CommandPayloadMap["sendText"]["modelExecution"];
  inputId?: string;
  queryId?: string;
  messageId?: string;
  sessionTraceId?: TraceId;
  content: string;
  attachments?: Record<string, unknown>[];
  /** provider-only 的当前 IAB 状态；UI/session persistence 仍使用 content 原文。 */
  browserAmbientContext?: KanbanOSBrowserAmbientContext;
  clientMode?: KanbanOSTaskClientMode;
  expectedRevision?: number;
  expectedProviderRevision?: string;
  runtimeProviderHeaders?: Record<string, string>;
  toolDenylist?: string[];
  /** Bot 来源 turn 的稳定回推地址；只在当前 turn 内供 CronCreate 读取。 */
  botDeliveryTarget?: KanbanOSAutomationBotDeliveryTarget;
}

export type KanbanOSAgentSendPromptParams = KanbanOSAgentSendPromptParamsBase &
  KanbanOSBackgroundTurnAttribution;

export interface KanbanOSAgentCompactParams extends KanbanOSAgentSessionTarget {
  inputId?: string;
  instructions?: string;
  expectedRevision?: number;
}

export interface KanbanOSAgentGoalParams extends KanbanOSAgentSessionTarget {
  inputId?: string;
  action: KanbanOSSessionGoalAction;
  objective?: string;
  expectedRevision?: number;
}

export interface KanbanOSAgentSetModelParams extends KanbanOSAgentSessionTarget {
  model: ModelSelection;
  expectedRevision?: number;
  persistAsWorkspaceLastUsed?: boolean;
}

export interface KanbanOSAgentSetThoughtLevelParams extends KanbanOSAgentSessionTarget {
  thoughtLevel?: string;
  expectedRevision?: number;
  persistAsWorkspaceLastUsed?: boolean;
}

export interface KanbanOSAgentSetModeParams extends KanbanOSAgentSessionTarget {
  mode: KanbanOSSessionMode;
  expectedRevision?: number;
}

export interface KanbanOSAgentGenerateWorkspaceTextParams extends KanbanOSAgentWorkspaceTarget {
  selection: KanbanOSWorkspaceGenerateTextParams["selection"];
  prompt?: string;
  messages?: KanbanOSWorkspaceGenerateTextParams["messages"];
  tools?: KanbanOSWorkspaceGenerateTextParams["tools"];
  querySource: string;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  /**
   * 协议层 RPC 超时。thinking 模型的长请求会超过协议 client 默认的
   * 3 分钟；调用方必须把自身 deadline 透传到这里，否则默认超时先触发、
   * 还会被 onRequestTimeout 误判 stale 杀进程。
   */
  requestTimeoutMs?: number;
}

export interface KanbanOSAgentTestModelConnectivityParams extends KanbanOSAgentWorkspaceTarget {
  selection: KanbanOSProviderTestModelConnectivityParams["selection"];
  signal?: AbortSignal;
}

// 合并时曾混用 Agent 完整鉴权响应；UI 只能回传请求校验，账号鉴权必须由 Host 合成。
export type ProviderRuntimeHeadersUiResponse =
  | { headersApplied: true; runtimeProviderHeaders: Record<string, string>; errorMessage?: string }
  | { headersApplied: false; errorMessage?: string };

export interface KanbanOSAgentRespondProviderRuntimeHeadersParams extends KanbanOSAgentSessionTarget {
  requestId: string;
  response: ProviderRuntimeHeadersUiResponse;
}

export interface KanbanOSAgentSessionRuntimePreferencesRequest extends KanbanOSSessionRequestRuntimePreferencesParams {
  requestId: string;
}

export interface KanbanOSAgentRespondSessionRuntimePreferencesParams {
  requestId: string;
  resolution:
    | { status: "resolved"; preferences: KanbanOSSessionRuntimePreferencesResult }
    | { status: "failed"; message: string };
}

export interface KanbanOSAgentSessionSubscribeParams extends KanbanOSAgentSessionTarget {
  deliveryKind: KanbanOSDeliveryKind;
  afterSeq?: number;
  includeSnapshot?: boolean;
  eventCoalescing?: {
    mode: "background-summary";
    intervalMs?: number;
  };
}

// ── v4 conversation 通道（竖切）──
// host 只做转发：subscribe/unsubscribe/command 透传给 CLI v4 gateway，
// v4/conversation/frame 通知按 workspace fan-out 给 renderer。

export interface KanbanOSAgentConversationSubscribeParams extends KanbanOSAgentSessionTarget {
  retryInitialization?: string;
  /** 水位不变量：仅当客户端真持有该时刻一致状态才允许带。 */
  base?: { logEpoch: string; seq: number };
  visibility?: "foreground" | "background";
}

export interface KanbanOSAgentConversationUnsubscribeParams extends KanbanOSAgentWorkspaceTarget {
  subscriptionId: string;
  runtimePolicy?: KanbanOSAgentRuntimePolicy;
}

export interface KanbanOSAgentConversationResyncParams extends KanbanOSAgentWorkspaceTarget {
  subscriptionId: string;
  base: { logEpoch: string; seq: number } | null;
  forceSnapshot?: boolean;
  runtimePolicy?: KanbanOSAgentRuntimePolicy;
}

/** 行分页 query（rows/range）：按游标向上取一窗历史行。 */
export interface KanbanOSAgentConversationRowsRangeParams extends KanbanOSAgentSessionTarget {
  /** 取 rowId < beforeRowId 的行；缺省 = 从当前尾部向前。 */
  beforeRowId?: number;
  /** 1..rowsRangeMaxLimit（200）。 */
  limit: number;
  /**
   * 手机预加载：只读热会话。工作区 CLI 未运行、执行端不支持、会话不在内存都报
   * proto.sessionNotResident，不拉起进程、不冷恢复。
   */
  residency?: "resident-only";
}

/** 当前有效分支里的终态 ExitPlanMode 目录。 */
export type KanbanOSAgentConversationPlansParams = KanbanOSAgentSessionTarget;

/** 手机远控输入预测（ghost hint）；线格式见 docs/web-remote-control/mobile-input-prediction.md。 */
export interface KanbanOSAgentConversationInputPredictionParams extends KanbanOSAgentSessionTarget {
  /** 手机当前看到的会话 revision；参与 CLI 侧缓存键，回包据此丢弃过期结果。 */
  revision: number;
  /** 当前草稿；缺省/空 = 预测下一条输入，非空 = 续写草稿。 */
  draft?: string;
  /** 手机侧请求 id，原样回声，用于丢弃过期回包。 */
  requestId?: string;
}

/** workflow run 的事件日志分页（详情页审计面）；cursor = journal sequence。 */
export interface KanbanOSAgentConversationWorkflowRunEventsParams extends KanbanOSAgentSessionTarget {
  runId: string;
  afterSequence?: number;
  limit?: number;
}

/** dwf run 的枚举（重启后的发现查询）。 */
export interface KanbanOSAgentConversationWorkflowRunsParams extends KanbanOSAgentSessionTarget {
  limit?: number;
}

// ── dwf 用户面产物──
// ⚠ 术语：artifact = 脚本经 `artifact.*` 发布给**用户**看的产出（文件 / markdown / 预置看板），
// 不是 run 的顶层返回值（引擎内部对后者的同名叫法）。

/** 产物清单；UI 冷恢复与中枢详情的 durable 读法。 */
export interface KanbanOSAgentConversationWorkflowRunArtifactsParams extends KanbanOSAgentSessionTarget {
  runId: string;
}

/** 预置看板的取数面；cursor = journal sequence（严格大于）。 */
export interface KanbanOSAgentConversationWorkflowRunArtifactDataParams extends KanbanOSAgentSessionTarget {
  runId: string;
  artifactId: string;
  afterSequence?: number;
  limit?: number;
}

/** 内容产物的字节，一次一块（≤ 512 KiB，形状逐字照 attachmentRead）。 */
export interface KanbanOSAgentConversationWorkflowRunArtifactReadParams extends KanbanOSAgentSessionTarget {
  runId: string;
  artifactId: string;
  version: number;
  offset: number;
  limit: number;
}

// ── dwf 工作区 transcript──
/** 轻行清单：一个 run 的 files.* / git.* / world.run 行，不带正文。 */
export interface KanbanOSAgentConversationWorkflowRunWorkspaceParams extends KanbanOSAgentSessionTarget {
  runId: string;
}

/** 一个工作区节点的正文，按 maxBytes 保形有界化（缺省与上限在 CLI 网关侧）。 */
export interface KanbanOSAgentConversationWorkflowRunNodeResultParams extends KanbanOSAgentSessionTarget {
  runId: string;
  siteId: string;
  ordinal: number;
  maxBytes?: number;
}

export interface KanbanOSAgentBackgroundBashOutputParams extends KanbanOSAgentSessionTarget {
  workId: string;
}

export interface KanbanOSAgentConversationFileChangesParams extends KanbanOSAgentSessionTarget {
  target: ConversationRowTarget;
  baseRevision: number;
  baseLogEpoch: string;
}

export interface KanbanOSAgentConversationFileRewindPreviewParams extends KanbanOSAgentSessionTarget {
  target: ConversationRowTarget;
  baseRevision: number;
  baseLogEpoch: string;
}

/**
 * Host 进程内的受管 worktree 服务发送命令时设置的标记。只有带此标记的命令可以携带
 * createSession.cwd / worktreeCreation 与 forkAssistant.targetCwd；Symbol 键无法经 RPC 序列化伪造。
 */
export const HOST_WORKTREE_COMMAND: unique symbol = Symbol("kanbanos.hostWorktreeCommand");

export interface KanbanOSAgentConversationCommandParams extends KanbanOSAgentWorkspaceTarget {
  /** 仅 Host 消费；显式 NULL 表示全局任务，不向 CLI 发送项目概念。 */
  projectId?: string | null;
  envelope: CommandEnvelope;
  /** 只有 Host 进程内的受管 worktree 服务设置（见 HOST_WORKTREE_COMMAND）。 */
  [HOST_WORKTREE_COMMAND]?: true;
  /** 仅 host 内部用于 Browser Use runtime 边界，不进入 v4 wire envelope。 */
  clientMode?: KanbanOSTaskClientMode;
}

export interface KanbanOSAgentCommandsQueryParams extends KanbanOSAgentWorkspaceTarget {
  clock?: true;
  commands: CommandKey[];
}

/** UI 不携带 connectionId；connection scope 以 trusted carrier 注入 wire identity。 */
export interface KanbanOSAgentAttachmentBeginParams extends KanbanOSAgentSessionTarget {
  uploadId: string;
  fileName: string;
  mime: string;
  totalBytes: number;
  totalChunks: number;
  checksum: string;
}

export interface KanbanOSAgentAttachmentChunkParams extends KanbanOSAgentSessionTarget {
  uploadId: string;
  chunkIndex: number;
  dataBase64: string;
}

export interface KanbanOSAgentAttachmentTerminalParams extends KanbanOSAgentSessionTarget {
  uploadId: string;
}

export interface KanbanOSAgentAttachmentReadParams extends KanbanOSAgentSessionTarget {
  ref: string;
  target?: ConversationRowTarget;
  attachmentIndex?: number;
  offset: number;
  limit: number;
}

export interface KanbanOSAgentConversationAttachmentReadParams extends KanbanOSAgentSessionTarget {
  ref: string;
  target: ConversationRowTarget;
  attachmentIndex: number;
  offset: number;
  limit: number;
}

export interface KanbanOSAgentConversationAttachmentStatParams extends KanbanOSAgentSessionTarget {
  ref: string;
  target: ConversationRowTarget;
  attachmentIndex: number;
}

export interface KanbanOSAgentAttachmentPreviewSourceParams extends KanbanOSAgentSessionTarget {
  ref: string;
  target?: ConversationRowTarget;
  attachmentIndex?: number;
}

/** host scope 内部 transport 控制面；connectionId 只能经 trusted carrier 注入。 */
export interface KanbanOSAgentConnectionFlowParams extends KanbanOSAgentWorkspaceTarget {
  state: V4ConnectionFlowState;
}

/** sessions-index：workspace 级列表订阅（无 sessionId 维度）。 */
export interface KanbanOSAgentSessionsIndexSubscribeParams extends KanbanOSAgentWorkspaceTarget {
  base?: { logEpoch: string; seq: number };
  visibility?: "foreground" | "background";
  /**
   * 订阅者作用域后缀：CLI 侧重订阅替换按 (connectionId, topic) 判定，
   * host 进程内多个独立消费者（renderer 侧栏 / task-index syncer）订阅同一 topic 时
   * 必须用不同 connectionId，否则互相替换对方的订阅代际。缺省共享 host 连接 id。
   */
  subscriberScope?: string;
  /**
   * task-list 等被动观察者必须使用 existing-only；runtime 不存在时返回稳定 unavailable，
   * 禁止为了建立列表订阅而启动 Agent。缺省保持显式会话入口的旧行为。
   */
  runtimePolicy?: KanbanOSAgentRuntimePolicy;
}

/** workspace-config：workspace 级配置目录订阅（config options + slash 目录）。 */
export interface KanbanOSAgentWorkspaceConfigSubscribeParams extends KanbanOSAgentWorkspaceTarget {
  base?: { logEpoch: string; seq: number };
  visibility?: "foreground" | "background";
  subscriberScope?: string;
  runtimePolicy?: KanbanOSAgentRuntimePolicy;
}

/** Host 为 App 应答方绑定的本次配置；不扩展 Agent wire 协议。 */
export type KanbanOSAgentProviderRuntimeHeadersRequest =
  KanbanOSProviderRuntimeHeadersRequestParams & {
    requestVerificationConfig?: RequestVerificationConfig;
  };

export type KanbanOSAgentServiceEvent =
  | { type: "session.event"; event: KanbanOSSessionEvent }
  | { type: "state.updated"; notification: KanbanOSStateUpdatedNotification }
  | { type: "permission.request"; request: KanbanOSPermissionRequestParams }
  | { type: "userInput.request"; request: KanbanOSUserInputRequestParams }
  | {
      type: "userInput.response";
      requestId: string;
      response: KanbanOSUserInputResponse;
    }
  | { type: "providerRuntimeHeaders.request"; request: KanbanOSAgentProviderRuntimeHeadersRequest }
  | { type: "snapshot"; snapshot: KanbanOSSessionStateSnapshot };

export interface KanbanOSAgentAppRuntimePreferences {
  askUserQuestionAutoResolutionEnabled: boolean;
  modelIoFullRetentionEnabled?: boolean;
  pluginAutoRecommendationEnabled?: boolean;
  /** 用户关闭的内置工具；Host 把它重放成每个 CLI 的 toolkit/toggle，缺省全部启用。 */
  toolkitDisabledTools?: readonly KanbanOSToolkitToolId[];
}

/**
 * Substrate 接入端口。接入注册表与 MCP 代理归 Electron Main（specs/phoenix-supervision.md §7），
 * 桌面 Window Host 经 parentPort 注入；其他装配不注入，接入仍由各工作区 CLI 处理且无代理条目。
 */
export interface KanbanOSSubstrateAttachPort {
  setEnabled(enabled: boolean): void;
  /** `clientPid` 是承载会话的 CLI 进程；代理按它做对端身份核对。 */
  sessionStart(sessionId: string, clientPid: number): void;
  sessionEnd(sessionId: string): void;
  clientExit(clientPid: number): void;
  /** 本平台能否给会话下发代理条目、Main 是否持有 token；Substrate 工具状态据此呈现。 */
  availability(): Promise<{ supported: boolean; hasCredential: boolean }>;
  status(sessionId?: string): Promise<KanbanOSSubstrateAttachStatus[]>;
  setSteeringPaused(sessionId: string, paused: boolean): Promise<KanbanOSSubstrateAttachStatus>;
  /** `substrate/steering` 接收口：验签、名单、幂等都在 Main。 */
  receiveSteering(request: KanbanOSSteeringRequest): Promise<KanbanOSSteeringReceiveResult>;
  /** 承载会话的 CLI 在轮次边界取走已验证的 steering。 */
  drainSteering(
    sessionId: string,
    clientPid: number,
    visible: boolean,
    deadlineMs: number,
  ): Promise<KanbanOSSteeringApplication[]>;
  releaseSteering(sessionId: string, clientPid: number, requestIds: string[]): void;
  /** Settings 可信发送方选择器的候选名单（fabric Agent 登记表）。 */
  steeringSenders(sessionId: string): Promise<KanbanOSSteeringSender[]>;
  setTrustedSteeringSender(params: KanbanOSTrustedSteeringSendersParams): Promise<void>;
  /** 会话绑定下发/撤销。 */
  onBinding(
    listener: (binding: KanbanOSSubstrateSessionBindingParams & { clientPid: number }) => void,
  ): { dispose(): void };
}

/**
 * Phoenix 监管端口。监管归 Electron Main（全应用唯一一个 supervisor），桌面 Window Host 经
 * parentPort 注入；其他装配不注入，健康状态如实报 `down`。
 */
export interface KanbanOSSwarmSupervisionPort {
  /** 用户偏好的期望状态；首次调用之前监管方不得启动 Phoenix。 */
  setEnabled(enabled: boolean): void;
  health(): Promise<KanbanOSSwarmHealth>;
}

export interface KanbanOSAgentLocalRuntimeChildProcesses {
  pid: number;
  provider: string;
  workspacePath: string;
  lane?: string;
  children: KanbanOSProcessChildProcess[];
}

export interface KanbanOSAgentStorageStartupSnapshot {
  generation: number;
  state: KanbanOSStorageStartupState | null;
}

export interface IKanbanOSAgentService {
  /** 控制面不需要账号或模型，且不发送普通协议请求。 */
  prepareStorage(params: KanbanOSAgentWorkspaceTarget): Promise<void>;
  getStorageStartupState(
    params: KanbanOSAgentWorkspaceTarget,
  ): Promise<KanbanOSAgentStorageStartupSnapshot | null>;
  onDynamicStorageStartupState(
    params: KanbanOSAgentWorkspaceTarget,
  ): Event<KanbanOSAgentStorageStartupSnapshot>;
  initialize(params: KanbanOSAgentWorkspaceTarget): Promise<KanbanOSAgentInitializeResult>;
  /**
   * 同步 App 全局运行时偏好到所有已活动 workspace；不得为此启动空闲 Agent。
   */
  syncAppRuntimePreferences(preferences: KanbanOSAgentAppRuntimePreferences): Promise<void>;
  /**
   * 五个内置工具（Core/Ultrathink/Substrate/Swarm/Realm）的当前状态。Host 先把用户关闭的工具重放到
   * 管理面 CLI，再读 toolkit/snapshot，所以返回值总是「用户偏好 + 探测事实」。
   */
  getToolkitSnapshot(): Promise<KanbanOSToolkitSnapshot>;
  /** Swarm 名册与 Phoenix 监督健康；来自注入的监管端口（桌面为 Electron Main）。 */
  getSwarmHealth(): Promise<KanbanOSSwarmHealth>;
  /**
   * 单个会话的 Substrate 接入状态（substrate/attachStatus）。注册表在承载该会话的工作区 CLI
   * 进程内，因此按工作区路由，且只观察已运行的 runtime；runtime 不在时抛 runtime-unavailable。
   * 注册表无此会话时 `sessions` 为空。
   */
  getSubstrateAttachStatus(
    params: KanbanOSAgentSessionTarget,
  ): Promise<KanbanOSSubstrateAttachStatusResult>;
  /**
   * 暂停/恢复该会话的 Live Session Steering 自动应用（substrate/steeringPause），路由同上；
   * 未知会话返回 typed unknown-session 错误且不新建状态。
   */
  pauseSubstrateSteering(
    params: KanbanOSAgentSessionTarget & { paused: boolean },
  ): Promise<KanbanOSSteeringPauseResult>;
  /** `substrate/steering`：只有 Main 消费；没有接入端口的装配拒绝。 */
  receiveSubstrateSteering(params: KanbanOSSteeringRequest): Promise<KanbanOSSteeringReceiveResult>;
  /** Settings：Main 注册表里的会话（非桌面装配为空）。 */
  listSubstrateSteeringSessions(): Promise<KanbanOSSubstrateAttachStatusResult>;
  getSubstrateSteeringSenders(params: {
    sessionId: string;
  }): Promise<{ senders: KanbanOSSteeringSender[] }>;
  /** `substrate/trustedSteeringSenders`：一次用户操作增删一个可信发送方。 */
  setSubstrateTrustedSteeringSender(params: KanbanOSTrustedSteeringSendersParams): Promise<void>;
  /** 需要登录的 provider 目录（authKind 与当前登录引擎是否可执行）。 */
  getProviderLoginCatalog(): Promise<KanbanOSProviderLoginCatalogResult>;
  /** 开始一个 provider 登录会话（device-code / oauth-code）。 */
  beginProviderLogin(
    params: KanbanOSProviderLoginBeginParams,
  ): Promise<KanbanOSProviderLoginBeginResult>;
  pollProviderLogin(
    params: KanbanOSProviderLoginPollParams,
  ): Promise<KanbanOSProviderLoginPollResult>;
  cancelProviderLogin(params: KanbanOSProviderLoginCancelParams): Promise<void>;
  /** 校验 provider 字段（本地完整性；凭据只出现在请求里，结果只回报结论）。 */
  validateProviderCredentials(
    params: KanbanOSProviderValidateParams,
  ): Promise<KanbanOSProviderValidateResult>;
  /** Muse AI 桥接连接状态（不返回 token）。 */
  getMuseBridgeStatus(): Promise<KanbanOSMuseBridgeStatus>;
  /** 用不透明桥接 token 主动校验并连接（token 仅出现在请求里）。 */
  connectMuseBridge(
    params: KanbanOSMuseBridgeConnectParams,
  ): Promise<KanbanOSMuseBridgeConnectResult>;
  /** 用已保存的 token 重新主动校验桥接连接。 */
  verifyMuseBridge(): Promise<KanbanOSMuseBridgeVerifyResult>;
  /** 断开 Muse AI 桥接并清除已保存的 token。 */
  disconnectMuseBridge(): Promise<KanbanOSMuseBridgeStatus>;
  /**
   * 动态工作流用户选择变化的信号（docs/dynamic-workflow/launch.md「The user's choice」）：Host 重新计算
   * 生效模式并串行重发 workspace/updateDynamicWorkflowPolicy。有本机设置权威的 Host 以设置文件为准；
   * desktop-attached remote Host 以传入值为准（缺席 = 跟随服务端）。不得为此启动空闲 Agent。
   * Host 记下选择即返回，不等 CLI 应答；返回后重读的可用性快照已是新模式。
   */
  syncDynamicWorkflowUserMode(params: { mode?: DynamicWorkflowMode }): Promise<void>;
  getWorkspaceRuntimeIdentity(
    params: KanbanOSAgentWorkspaceTarget,
  ): Promise<KanbanOSAgentWorkspaceRuntimeIdentity>;
  createSession(params: KanbanOSAgentCreateSessionParams): Promise<KanbanOSSessionStateSnapshot>;
  resumeSession(params: KanbanOSAgentResumeSessionParams): Promise<KanbanOSSessionStateSnapshot>;
  listSessions(params: KanbanOSAgentListSessionsParams): Promise<KanbanOSSessionInfo[]>;
  listSessionSubagents(
    params: KanbanOSAgentListSessionSubagentsParams,
  ): Promise<KanbanOSSessionSubagentsResult>;
  getAppUsageStats(params: KanbanOSAgentAppUsageParams): Promise<AppUsageSnapshot>;
  previewSessionDeletion?(params: V4SessionDeletionParams): Promise<V4SessionDeletionPreview>;
  /** 批量预检：按 workspace 分组，每组整批一次 CLI 扫描；结果按 items 顺序逐项返回。 */
  previewSessionDeletions?(
    params: V4SessionDeletionPreviewBatchParams,
  ): Promise<V4SessionDeletionPreviewBatchResult>;
  executeSessionDeletion?(params: V4SessionDeletionExecuteParams): Promise<V4SessionDeletionResult>;
  /** 项目数据删除前的测量：只读，用本机已有 runtime 或管理面进程，不为某个项目拉起 Agent。 */
  measureSessionData?(params: V4SessionDataParams): Promise<V4SessionDataMeasureResult>;
  /**
   * 彻底删除会话与目录记忆。workspace 已有 Agent 进程时交给它（它持有会话运行态，能判断运行中
   * 并释放已加载会话）；否则交给管理面进程。只用于本机。
   */
  purgeSessionData?(
    params: V4SessionDataParams & { workspace: KanbanOSAgentWorkspaceTarget },
  ): Promise<V4SessionDataPurgeResult>;
  /** 该 workspace 的 CLI 是否在 runtime/capabilities 中声明 worktreeCwd（只供 Host 进程内调用）。 */
  supportsWorktreeCwd?(target: KanbanOSAgentWorkspaceTarget): Promise<boolean>;
  /**
   * 该 workspace 的 CLI 是否在 runtime/capabilities 中声明 extensionInputSource（只供 Host 进程内调用）。
   * 代扩展发消息前必须确认；false 时调用方报 unavailable，不去掉来源后发送
   * （apps/kanbanos-cli/docs/design/v2/conversation-input-source.md §7）。
   */
  supportsExtensionInputSource?(target: KanbanOSAgentWorkspaceTarget): Promise<boolean>;
  /**
   * 该 workspace 的 CLI 是否在 runtime/capabilities 中声明 conversationQuoteComment。
   * renderer 据此决定是否提供选区“批注”入口；未实现（旧 Host / 远端）按不支持处理。
   */
  supportsConversationQuoteComment?(target: KanbanOSAgentWorkspaceTarget): Promise<boolean>;
  getTaskTokenUsage(
    params: KanbanOSAgentTaskTokenUsageParams,
  ): Promise<KanbanOSTaskTokenUsageResult>;
  readSession(params: KanbanOSAgentReadSessionParams): Promise<KanbanOSSessionStateSnapshot>;
  readSessionMessages(
    params: KanbanOSAgentReadSessionMessagesParams,
  ): Promise<KanbanOSMessageWithParts[]>;
  readSessionDebug(params: KanbanOSAgentSessionTarget): Promise<SessionDebugSnapshot>;
  readSessionEvents(params: KanbanOSAgentReadSessionEventsParams): Promise<KanbanOSSessionEvent[]>;
  readWorkspacePresentation(
    params: KanbanOSAgentReadWorkspacePresentationParams,
  ): Promise<KanbanOSWorkspacePresentation>;
  /** 无 task/session 的 Settings 预信任；Agent 会重新发现并校验 canonical snapshot。 */
  grantWorkspaceHookTrust(
    params: KanbanOSAgentGrantWorkspaceHookTrustParams,
  ): Promise<KanbanOSWorkspaceHookTrustGrantResult>;
  setWorkspaceMcpTrust(params: WorkspaceMcpTrustDecision): Promise<KanbanOSWorkspaceMcpTrustResult>;
  listMcpServerStatuses(
    params: KanbanOSAgentListMcpServerStatusesParams,
  ): Promise<KanbanOSMcpListResult>;
  listPlugins(params: KanbanOSAgentPluginViewParams): Promise<KanbanOSPluginsListResult>;
  /**
   * Plugin 对话引用 catalog：session-scoped 只读投影。
   * 走 workspace 级 agent client（session 记录只存在于该进程），不走独立插件管理进程。
   */
  getPluginReferenceCatalog(
    params: KanbanOSAgentPluginReferenceCatalogParams,
  ): Promise<KanbanOSPluginsReferenceCatalogResult>;
  /** Composer Skill 引用 catalog；带 sessionId 时读取该 runtime 的冻结快照。 */
  getSkillReferenceCatalog(
    params: KanbanOSAgentSkillReferenceCatalogParams,
  ): Promise<KanbanOSSkillsReferenceCatalogResult>;
  /** 插件 UI：读取插件 MCP 的 `ui://` 资源；走 session 所在 workspace agent 进程。 */
  openMcpUiInstance(
    params: import("../plugin-ui-bridge/contract.js").PluginUiPrepareSandboxParams & {
      accountContext?: string;
    },
  ): Promise<import("@kanbanos/shared/mcp-apps").McpAppInstance>;
  validateMcpUiInstance(
    params: import("../plugin-ui-bridge/contract.js").PluginUiPluginScope,
  ): Promise<void>;
  recycleMcpUiInstance(
    params: import("../plugin-ui-bridge/contract.js").PluginUiPluginScope,
  ): Promise<boolean>;
  closeMcpUiInstance(
    params: import("../plugin-ui-bridge/contract.js").PluginUiPluginScope,
  ): Promise<void>;
  readMcpResource(
    params: KanbanOSAgentReadMcpResourceParams,
  ): Promise<KanbanOSMcpReadResourceResult>;
  /** 插件 UI：UI 发起的工具调用；复用既有权限审批，不产生 transcript row。 */
  sampleMcpApp(
    params: import("../plugin-ui-bridge/samplingContract.js").PluginUiSamplingParams,
  ): Promise<import("@kanbanos/shared/mcp-apps").McpAppsSamplingResult>;
  cancelMcpAppSampling(
    params: import("../plugin-ui-bridge/samplingContract.js").PluginUiCancelSamplingParams,
  ): Promise<{ cancelled: boolean }>;
  callMcpToolForUi(
    params: KanbanOSAgentCallMcpToolForUiParams,
  ): Promise<KanbanOSMcpUiCallToolResult>;
  /** 插件 UI 取消带 callId 的进行中 UI 工具调用；agent 侧 abort 到 MCP client。 */
  cancelMcpToolCallForUi(
    params: KanbanOSAgentCancelMcpToolCallForUiParams,
  ): Promise<KanbanOSMcpUiCancelCallResult>;
  /** 插件 UI 页面发起的 `resources/read`，agent 侧限同插件服务器、8 MiB、mimeType 白名单。 */
  readMcpResourceForUi(
    params: KanbanOSAgentReadMcpResourceForUiParams,
  ): Promise<KanbanOSMcpUiReadResourceResult>;
  /** 插件 UI 页面发起的 resources/list、resources/templates/list、subscribe、unsubscribe 代理。 */
  listMcpResourcesForUi(
    params: KanbanOSAgentListMcpResourcesForUiParams,
  ): Promise<KanbanOSMcpUiListResourcesResult>;
  listMcpResourceTemplatesForUi(
    params: KanbanOSAgentListMcpResourcesForUiParams,
  ): Promise<KanbanOSMcpUiListResourceTemplatesResult>;
  subscribeMcpResourceForUi(params: KanbanOSAgentMcpResourceSubscriptionForUiParams): Promise<void>;
  unsubscribeMcpResourceForUi(
    params: KanbanOSAgentMcpResourceSubscriptionForUiParams,
  ): Promise<void>;
  /** App-Provided Tools：页面工具登记 / 注销与模型调用的认领 / 回传（信箱投递走 v4 live 增量）。 */
  registerAppToolsForUi(
    params: KanbanOSAgentRegisterAppToolsForUiParams,
  ): Promise<KanbanOSMcpUiRegisterAppToolsResult>;
  unregisterAppToolsForUi(
    params: KanbanOSAgentAppToolInstanceForUiParams,
  ): Promise<KanbanOSMcpUiUnregisterAppToolsResult>;
  claimAppToolCallForUi(
    params: KanbanOSAgentAppToolCallForUiParams,
  ): Promise<KanbanOSMcpUiAppToolAcceptedResult>;
  resolveAppToolCallForUi(
    params: KanbanOSAgentResolveAppToolCallForUiParams,
  ): Promise<KanbanOSMcpUiAppToolAcceptedResult>;
  /** 插件 UI 工作区级面板入口（已启用插件清单 `ui.surfaces[]`）。 */
  listPluginUiSurfaces(
    params: KanbanOSAgentWorkspaceTarget,
  ): Promise<KanbanOSPluginsListUiSurfacesResult>;
  // 已保存工作流的 GUI 中枢：workspace 级、无会话，每次调用现扫 `<cwd>/.kanbanos/workflows/`。
  // 全局档传 `scope: "global"`：带 workspace 就用它当载体，不带则由 services 层自选本机载体运行时。
  listSavedWorkflows(
    params: KanbanOSAgentListSavedWorkflowsParams,
  ): Promise<KanbanOSWorkflowsListResult>;
  getSavedWorkflow(
    params: KanbanOSAgentGetSavedWorkflowParams,
  ): Promise<KanbanOSWorkflowsGetResult>;
  updateSavedWorkflowMeta(
    params: KanbanOSAgentUpdateSavedWorkflowMetaParams,
  ): Promise<KanbanOSWorkflowsUpdateMetaResult>;
  deleteSavedWorkflow(
    params: KanbanOSAgentDeleteSavedWorkflowParams,
  ): Promise<KanbanOSWorkflowsDeleteResult>;
  listSavedWorkflowRuns(
    params: KanbanOSAgentListSavedWorkflowRunsParams,
  ): Promise<KanbanOSWorkflowsRunsResult>;
  // 在项目档 / 全局档之间移动同名文件：
  // `workspace` 是载体（移到项目传目标项目、移到全局传源项目），`to` 是落点档；不覆盖已存在的目标。
  moveSavedWorkflow(
    params: KanbanOSAgentMoveSavedWorkflowParams,
  ): Promise<KanbanOSWorkflowsMoveResult>;
  // 完成卡的「直接保存」（docs/dynamic-workflow/transcript-and-notifications.md）：按 runId 从
  // journal 取这次 run 实际跑过的脚本落盘，不经模型回合。两者都必带 workspace（journal 在那里）。
  saveSavedWorkflowFromRun(
    params: KanbanOSAgentSaveSavedWorkflowFromRunParams,
  ): Promise<KanbanOSWorkflowsSaveResult>;
  /** 这次 run 对应哪个已保存工作流（推导，不记忆）；顺带回 run 的实参供「再次运行」预填。 */
  findSavedWorkflowForRun(
    params: KanbanOSAgentFindSavedWorkflowForRunParams,
  ): Promise<KanbanOSWorkflowsForRunResult>;
  resolveSuggestedPluginReference(
    params: KanbanOSAgentResolveSuggestedPluginReferenceParams,
  ): Promise<import("@kanbanos/shared").KanbanOSPluginsResolveSuggestedReferenceResult>;
  /** 推荐项 Plugin 首次本地检查缺失后的 operation-scoped 刷新进度。 */
  onDynamicPluginOperationProgress(
    operationId: string,
  ): Event<KanbanOSPluginOperationProgressNotification>;
  getPluginsOverview(params: KanbanOSAgentPluginViewParams): Promise<KanbanOSPluginsOverviewResult>;
  /**
   * 资源管理器：枚举本 Host 内全部本地 Agent 进程（含 plugin / mcp-status 泳道），
   * 并向每个存活 runtime 请求 `process/childProcesses`；单个 runtime 失败只让它的 children 为空。
   */
  collectLocalRuntimeChildProcesses(
    signal?: AbortSignal,
  ): Promise<KanbanOSAgentLocalRuntimeChildProcesses[]>;
  addPluginMarketplace(
    params: KanbanOSAgentAddPluginMarketplaceParams,
  ): Promise<KanbanOSPluginsMarketplaceMutationResult>;
  removePluginMarketplace(
    params: KanbanOSAgentRemovePluginMarketplaceParams,
  ): Promise<KanbanOSPluginsMarketplaceMutationResult>;
  updatePluginMarketplace(
    params: KanbanOSAgentUpdatePluginMarketplaceParams,
  ): Promise<KanbanOSPluginsMarketplaceMutationResult>;
  installPlugin(params: KanbanOSAgentInstallPluginParams): Promise<KanbanOSPluginsInstallResult>;
  cancelPluginOperation(
    params: KanbanOSAgentCancelPluginOperationParams,
  ): Promise<KanbanOSPluginsCancelOperationResult>;
  uninstallPlugin(
    params: KanbanOSAgentUninstallPluginParams,
  ): Promise<KanbanOSPluginsUninstallResult>;
  updatePlugin(params: KanbanOSAgentUpdatePluginParams): Promise<KanbanOSPluginsInstallResult>;
  restoreBuiltinPlugin(
    params: KanbanOSAgentRestoreBuiltinPluginParams,
  ): Promise<KanbanOSPluginsRestoreBuiltinResult>;
  configurePlugin(
    params: KanbanOSAgentConfigurePluginParams,
  ): Promise<KanbanOSPluginsConfigureResult>;
  resetPluginConfig(
    params: KanbanOSAgentResetPluginConfigParams,
  ): Promise<KanbanOSPluginsConfigureResult>;
  validatePlugin(params: KanbanOSAgentValidatePluginParams): Promise<KanbanOSPluginsValidateResult>;
  describePlugin(params: KanbanOSAgentDescribePluginParams): Promise<KanbanOSPluginsDescribeResult>;
  setPluginEnabled(
    params: KanbanOSAgentSetPluginEnabledParams,
  ): Promise<KanbanOSPluginsSetEnabledResult>;
  setWorkspacePluginTrust(
    params: KanbanOSAgentSetWorkspacePluginTrustParams,
  ): Promise<KanbanOSPluginsWorkspaceTrustResult>;
  // ---- 定时任务(automation)管理 ----
  listAutomations(params: KanbanOSAgentWorkspaceTarget): Promise<KanbanOSAutomation[]>;
  listAllAutomations(): Promise<KanbanOSAutomation[]>;
  createAutomation(params: KanbanOSAgentCreateAutomationParams): Promise<KanbanOSAutomation>;
  updateAutomation(params: KanbanOSAgentUpdateAutomationParams): Promise<KanbanOSAutomation | null>;
  deleteAutomation(params: KanbanOSAgentAutomationIdParams): Promise<void>;
  setAutomationEnabled(params: KanbanOSAgentSetAutomationEnabledParams): Promise<void>;
  restartAutomation(params: KanbanOSAgentAutomationIdParams): Promise<void>;
  runAutomationNow(
    params: KanbanOSAgentAutomationIdParams,
  ): Promise<KanbanOSAgentRunAutomationNowResult>;
  listAutomationRuns(params: KanbanOSAgentAutomationIdParams): Promise<KanbanOSAutomationRun[]>;
  deleteAutomationRun(params: KanbanOSAgentDeleteAutomationRunParams): Promise<void>;
  generateWorkspaceText(
    params: KanbanOSAgentGenerateWorkspaceTextParams,
  ): Promise<KanbanOSWorkspaceGenerateTextResult>;
  testModelConnectivity(
    params: KanbanOSAgentTestModelConnectivityParams,
  ): Promise<KanbanOSProviderTestModelConnectivityResult>;
  /**
   * @deprecated：send 主路径已收敛 v4 sendText 命令。仅剩两个消费点——
   * adapter 带附件输入回退（待附件命令面落地后移除）与 kanbanosSessionService
   * pass-through；新代码禁止回用。
   */
  sendPrompt(params: KanbanOSAgentSendPromptParams): Promise<KanbanOSSessionSendResult>;
  compactSession(params: KanbanOSAgentCompactParams): Promise<KanbanOSSessionCompactResult>;
  goalSession(params: KanbanOSAgentGoalParams): Promise<KanbanOSSessionGoalResult>;
  closeSession(
    params: KanbanOSAgentSessionTarget & { expectedPersistence?: "deferred" | "immediate" },
  ): Promise<boolean>;
  /**
   * 请求全部存活的 CLI 进程卸载 cwd 位于 directory 内的驻留会话（session/releaseUnderDirectory，
   * docs/git/worktree.md §8.3）。会话选择与忙闲由 CLI 判断，一个进程内任一会话忙时该进程全部不卸载，
   * 任一进程报告忙即停止。不按 workspace 选择进程，也不为卸载启动进程。
   */
  releaseSessionsUnderDirectory?(params: {
    directory: string;
  }): Promise<{ released: string[]; busy: string[] }>;
  /**
   * 按 commandId 查询 CLI 对一条命令的裁决（commands/query）；Host 内部用于确认失败的会话命令
   * 是否实际执行（docs/git/worktree.md §3.5）。CLI 没有记录时返回 "unknown"。
   */
  queryCommandResult?(
    params: KanbanOSAgentWorkspaceTarget & { key: CommandKey },
  ): Promise<CommandAck | "unknown">;
  setModel(params: KanbanOSAgentSetModelParams): Promise<KanbanOSSessionStateSnapshot>;
  setThoughtLevel(
    params: KanbanOSAgentSetThoughtLevelParams,
  ): Promise<KanbanOSSessionStateSnapshot>;
  setMode(params: KanbanOSAgentSetModeParams): Promise<KanbanOSSessionStateSnapshot>;
  respondProviderRuntimeHeaders(
    params: KanbanOSAgentRespondProviderRuntimeHeadersParams,
  ): Promise<void>;
  respondSessionRuntimePreferences(
    params: KanbanOSAgentRespondSessionRuntimePreferencesParams,
  ): Promise<void>;
  /**
   * v4 UI 的 Start Plan runtime-auth bridge 只需要本地 pending request 事件，
   * 不能为此额外打开旧 `session/subscribe`，否则会把旧 replay/continuous 读路径
   * 重新带回 v4 pane。
   */
  onDynamicProviderRuntimeHeadersRequest(
    params: KanbanOSAgentSessionTarget,
  ): Event<KanbanOSAgentProviderRuntimeHeadersRequest>;
  /**
   * Start Plan runtime headers 的 workspace 级订阅入口（生产应答方使用）。
   * Bug 原因（2026-08-16 web 远控卡死）：session 级入口只随桌面 pane 挂载订阅，
   * web 远控新建会话在桌面没有 pane、web 端无应答方，请求校验请求滞留 pending，
   * 任务永久「工作中」。桌面窗口用本入口为每个打开的 workspace tab 维持常驻应答方；
   * 订阅时先注册 live listener 再按 workspaceKey 前缀补投 pending，与 session 级同语义。
   */
  onDynamicWorkspaceProviderRuntimeHeadersRequest(
    params: KanbanOSAgentWorkspaceTarget,
  ): Event<KanbanOSAgentProviderRuntimeHeadersRequest>;
  /** 只投递本 workspace 的校验取消，不属于 conversation stream。 */
  onDynamicWorkspaceProviderRuntimeHeadersCancelled(
    params: KanbanOSAgentWorkspaceTarget,
  ): Event<KanbanOSProviderRuntimeHeadersCancelled>;
  onDynamicSessionRuntimePreferencesRequest(): Event<KanbanOSAgentSessionRuntimePreferencesRequest>;
  /**
   * CLI 进程级资源样本，带 services 打的 lane 标签（CLI 自己不知道 lane）。
   * 使用 dynamic event 避免 RPC 服务在无人订阅时缓冲周期事件；
   * 该事件不属于 session/conversation continuous 或 replayable 状态。
   */
  onDynamicProcessResourceSample(): Event<AgentLaneResourceSample>;
  /** 插件启动超时的工作区提示；订阅时补投当前进程的降级事实。 */
  onDynamicPluginStartupDegraded(params: KanbanOSAgentWorkspaceTarget): Event<void>;
  /** MCP 进程生命周期与低频内存事件，仅供可信 Host relay 上报 ARMS。 */
  /** 仅 trusted Host relay 订阅；手机统计不依赖 renderer 生命周期。 */
  onDynamicRemoteConversationTelemetry(): Event<RemoteConversationTelemetryEvent>;

  onDynamicMcpTelemetry(): Event<KanbanOSMcpTelemetryEvent>;
  /** MCP 进程树资源事实，只供可信 Host 汇总上报。 */
  onDynamicMcpResourceSamples(): Event<KanbanOSMcpResourceSample[]>;
  /** Bash 完成事实，仅可信 Host 资源旁路订阅。 */
  onDynamicToolExecResource(): Event<KanbanOSToolExecResource>;
  /**
   * @deprecated 旧协议订阅面（session/subscribe + session/event + state.updated）。
   * task-index syncer 已迁 v4 sessions-index/workspace-config 帧；
   * 仅剩 kanbanosTaskServiceAdapter.onDynamicTaskEvent（replayable 读路径）消费。
   * 写路径已收敛 v4 命令面；本订阅是读路径投影源。
   */
  onDynamicSessionEvent(
    params: KanbanOSAgentSessionSubscribeParams,
  ): Event<KanbanOSAgentServiceEvent>;
  // ── v4 conversation 通道（竖切）──
  /** RPC attachment 建立后先读取 host 可信 hello。 */
  helloConversationV4(): Promise<HelloMessage>;
  /** hello 校验后回送 clientHello；metadata 不能覆盖 connection mode/profile。 */
  initializeConversationV4(clientHello: ClientHello): Promise<void>;
  /** 仅供 trusted host relay/facade；terminal RPC caller 必须被 connection scope 拒绝。 */
  setConnectionFlowStateV4(params: KanbanOSAgentConnectionFlowParams): Promise<void>;
  subscribeConversationV4(
    params: KanbanOSAgentConversationSubscribeParams,
  ): Promise<V4ConversationSubscribeResult>;
  resyncConversationV4(
    params: KanbanOSAgentConversationResyncParams,
  ): Promise<V4ConversationResyncResult>;
  unsubscribeConversationV4(params: KanbanOSAgentConversationUnsubscribeParams): Promise<void>;
  /** rows/range 行分页 query（loadOlder 游标向上补历史）。 */
  conversationRowsRangeV4(
    params: KanbanOSAgentConversationRowsRangeParams,
  ): Promise<V4ConversationRowsRangeResult>;
  conversationPlansV4(
    params: KanbanOSAgentConversationPlansParams,
  ): Promise<V4ConversationPlansResult>;
  /** 输入预测：只读、无状态；Host 开关关闭 / 无运行时 / 失败一律回空结果，不抛错。 */
  conversationInputPredictionV4(
    params: KanbanOSAgentConversationInputPredictionParams,
  ): Promise<V4ConversationInputPredictionResult>;
  /** workflow run 事件日志分页；与 plans 同族（只读、无状态、超时重发安全）。 */
  conversationWorkflowRunEventsV4(
    params: KanbanOSAgentConversationWorkflowRunEventsParams,
  ): Promise<V4ConversationWorkflowRunEventsResult>;
  /** workflow run 枚举；journal-backed 的重启后发现面。 */
  conversationWorkflowRunsV4(
    params: KanbanOSAgentConversationWorkflowRunsParams,
  ): Promise<V4ConversationWorkflowRunsResult>;
  /** workflow run 的用户面产物清单；与 plans 同族（只读、无状态、超时重发安全）。 */
  conversationWorkflowRunArtifactsV4(
    params: KanbanOSAgentConversationWorkflowRunArtifactsParams,
  ): Promise<V4ConversationWorkflowRunArtifactsResult>;
  /** 预置看板的条目分页；hook 以 itemCount 变化为信号增量拉取。 */
  conversationWorkflowRunArtifactDataV4(
    params: KanbanOSAgentConversationWorkflowRunArtifactDataParams,
  ): Promise<V4ConversationWorkflowRunArtifactDataResult>;
  /** 内容产物的字节，一次一块；授权在 CLI 侧（journal 行才是取字节的依据）。 */
  conversationWorkflowRunArtifactReadV4(
    params: KanbanOSAgentConversationWorkflowRunArtifactReadParams,
  ): Promise<V4ConversationWorkflowRunArtifactReadResult>;
  /** dwf 工作区 transcript 的清单。 */
  conversationWorkflowRunWorkspaceV4(
    params: KanbanOSAgentConversationWorkflowRunWorkspaceParams,
  ): Promise<V4ConversationWorkflowRunWorkspaceResult>;
  /** 一个工作区节点的有界正文。 */
  conversationWorkflowRunNodeResultV4(
    params: KanbanOSAgentConversationWorkflowRunNodeResultParams,
  ): Promise<V4ConversationWorkflowRunNodeResultResult>;
  backgroundBashOutputV4(
    params: KanbanOSAgentBackgroundBashOutputParams,
  ): Promise<BackgroundBashOutputResult>;
  conversationFileChangesV4(
    params: KanbanOSAgentConversationFileChangesParams,
  ): Promise<V4ConversationFileChangesResult>;
  conversationFileRewindPreviewV4(
    params: KanbanOSAgentConversationFileRewindPreviewParams,
  ): Promise<V4ConversationFileRewindPreviewResult>;
  sendConversationCommandV4(params: KanbanOSAgentConversationCommandParams): Promise<CommandAck>;
  queryConversationCommandsV4(
    params: KanbanOSAgentCommandsQueryParams,
  ): Promise<CommandsQueryResult>;
  attachmentBeginV4(params: KanbanOSAgentAttachmentBeginParams): Promise<V4AttachmentBeginResult>;
  attachmentChunkV4(params: KanbanOSAgentAttachmentChunkParams): Promise<V4AttachmentChunkResult>;
  attachmentCommitV4(
    params: KanbanOSAgentAttachmentTerminalParams,
  ): Promise<V4AttachmentCommitResult>;
  attachmentAbortV4(params: KanbanOSAgentAttachmentTerminalParams): Promise<void>;
  /** Desktop local 已发送视频 source query；远端与 Web 返回 chunked。 */
  attachmentPreviewSourceV4(
    params: KanbanOSAgentAttachmentPreviewSourceParams,
  ): Promise<V4AttachmentPreviewSourceResult>;
  /** 已发送 image/video 只读分块查询；connection scope 注入可信 workspace 连接。 */
  attachmentReadV4(params: KanbanOSAgentAttachmentReadParams): Promise<V4AttachmentReadResult>;
  /** Share 读取 userInput 附件，允许 text/plain 等非媒体类型。 */
  conversationAttachmentReadV4(
    params: KanbanOSAgentConversationAttachmentReadParams,
  ): Promise<V4ConversationAttachmentReadResult>;
  /** Share 选择阶段只读 userInput 附件元数据，不读取完整内容。 */
  conversationAttachmentStatV4(
    params: KanbanOSAgentConversationAttachmentStatParams,
  ): Promise<V4ConversationAttachmentStatResult>;
  getSessionLifecycle(
    params: KanbanOSAgentSessionTarget,
  ): Promise<import("@kanbanos/shared").SessionLifecycleSnapshot | null>;
  ensureSessionReady(params: KanbanOSAgentSessionTarget): Promise<void>;
  stopSessionRuntime(params: KanbanOSAgentSessionTarget): Promise<void>;
  restartSessionRuntime(params: KanbanOSAgentSessionTarget): Promise<void>;
  /** 独立于可被释放的 conversation publisher 的生命周期事实。 */
  onDynamicSessionLifecycle(
    params: KanbanOSAgentWorkspaceTarget,
  ): Event<import("@kanbanos/shared").SessionLifecycleSnapshot>;
  /** workspace 级下行帧流（v4/conversation/frame），renderer 侧按 topic 自行路由。 */
  onDynamicConversationFrame(
    params: KanbanOSAgentWorkspaceTarget,
  ): Event<ConversationTopicWireCandidate>;
  /** workspace 级 live telemetry 事实；connection facade 仅向可信 desktop-continuous 下游暴露。 */
  onDynamicLocalTtftFacts(
    params: KanbanOSAgentWorkspaceTarget,
  ): Event<import("@kanbanos/shared").LocalTtftFacts>;
  onDynamicConversationTelemetryFact(
    params: KanbanOSAgentWorkspaceTarget,
  ): Event<ConversationTelemetryInput>;
  /**
   * context 组成（apps/kanbanos-cli/docs/design/v2/model/context-composition.md §3.6）。
   * existing-only：工作区没有运行中的 CLI、会话不在内存、旧 CLI（method-not-found）都返回 null，不启动 CLI。
   */
  getContextComposition?(
    params: KanbanOSAgentContextCompositionParams,
  ): Promise<ContextComposition | null>;
  // 注意：读本插件 user 层设置（含敏感值）的 readPluginUserOptions 故意不在本接口上。本服务整个
  // KanbanOSAgent 频道经 RPC 暴露（桌面 Renderer；手机远控 allowlist 也含它），挂在这里就会被任意客户端调到。
  // Window Host 经 node.ts 的 getPluginUserOptionsReader(services) 在进程内取得（见 pluginHostQueriesClient.ts）。
  /**
   * 输入框 `@` 面板 `tool` target 的候选项（docs/plugins/extension-host.md §16.6）。existing-only：
   * 没有运行中的 CLI 抛 runtime-unavailable；会话不在 CLI 内存抛 -32004；其他失败的 `data.code` 是
   * `plugin_mention_*`。工具调用走会话的 MCP App 授权链，首次可能在会话里等待用户审批。
   * 旧 CLI（method-not-found）→ `{ supported: false }`。不设计取消，调用方只采用最新一次结果。
   */
  getPluginMentionItems?(
    params: KanbanOSAgentPluginMentionItemsParams,
  ): Promise<KanbanOSAgentPluginMentionItemsResult>;
  /** context 组成变更：只带修订号，live-only；收到后按需调 getContextComposition。 */
  onDynamicContextCompositionChanged?(
    target: KanbanOSAgentWorkspaceTarget,
  ): Event<ContextCompositionChangedEvent>;
  /**
   * 模型请求指标（docs/monitoring/conversation-telemetry-v4.md「模型请求指标」）：每个完成的请求一条，
   * 带 usage 与首内容时间；按 querySource 区分主轮与旁路。旧 CLI 不发。
   */
  onDynamicModelRequestMetrics?(
    target: KanbanOSAgentWorkspaceTarget,
  ): Event<ModelRequestMetricsFact>;
  /** Host 消费驻留 CLI 的闲时生命周期；不参与聊天快照恢复。 */
  onDynamicOffPeakLifecycle(
    params: KanbanOSAgentWorkspaceTarget,
  ): Event<import("@kanbanos/shared").OffPeakLifecycleNotification>;
  controlOffPeakExecutionV4(
    params: KanbanOSAgentWorkspaceTarget & {
      control: import("@kanbanos/shared").OffPeakControlParams;
    },
  ): Promise<import("@kanbanos/shared").OffPeakControlResult>;
  /** 当前窗口全部本地 live task 的 CUA 权限观察；历史、远程与 replayable 不在此事件面。 */
  onDynamicCuaPermissionObservation(): Event<KanbanOSAgentCuaPermissionObservation>;
  /** 本地桌面窗口创建插件页面，不依赖 conversation 订阅。 */
  onDynamicPluginUiToolResult(): Event<
    PluginUiToolResultNotification & { workspacePath: string; workspaceIdentity?: string }
  >;
  /** 只读 CLI 持久事实；不恢复会话运行实例。旧远端可以不提供此能力。 */
  reconcileSessionsIndexV4?(
    params: KanbanOSAgentWorkspaceTarget & { sessionIds: string[] },
  ): Promise<SessionsIndexReconcileResult>;
  // ── M5 sessions-index 通道（列表活性）──
  subscribeSessionsIndexV4(
    params: KanbanOSAgentSessionsIndexSubscribeParams,
  ): Promise<V4SessionsIndexSubscribeResult>;
  resyncSessionsIndexV4(
    params: KanbanOSAgentConversationResyncParams,
  ): Promise<V4ConversationResyncResult>;
  unsubscribeSessionsIndexV4(params: KanbanOSAgentConversationUnsubscribeParams): Promise<void>;
  /** workspace 级 sessions-index 下行帧流（与 conversation 同一通知，按 topic 前缀分流）。 */
  onDynamicSessionsIndexFrame(
    params: KanbanOSAgentWorkspaceTarget,
  ): Event<SessionsIndexTopicWireCandidate>;
  // ── workspace-config 通道（配置目录活性；task-index syncer 消费）──
  subscribeWorkspaceConfigV4(
    params: KanbanOSAgentWorkspaceConfigSubscribeParams,
  ): Promise<V4WorkspaceConfigSubscribeResult>;
  resyncWorkspaceConfigV4(
    params: KanbanOSAgentConversationResyncParams,
  ): Promise<V4ConversationResyncResult>;
  unsubscribeWorkspaceConfigV4(params: KanbanOSAgentConversationUnsubscribeParams): Promise<void>;
  /** workspace 级 workspace-config 下行帧流（与 conversation 同一通知，按 topic 前缀分流）。 */
  onDynamicWorkspaceConfigFrame(
    params: KanbanOSAgentWorkspaceTarget,
  ): Event<WorkspaceConfigTopicWireCandidate>;
  /**
   * （CLI 重连重订）：agent 进程换代通知（超时回收/崩溃后重新拉起）。
   * v4 订阅活在 CLI 进程内存，进程换代即失效；订阅方（task-index syncer 等）
   * 收到后必须对该 workspaceKey 重发 subscribe，否则帧流静默中断。
   */
  onAgentRuntimeRestarted(listener: (event: { workspaceKey: string }) => void): IDisposable;
  /**
   * Agent client 在 service 内完成登记后发布 available，当前 client 关闭后发布 unavailable。
   * 这是被动 observer attach/detach 的唯一生命周期信号，不表达用户使用租约。
   */
  onAgentRuntimeLifecycle?: (
    listener: (event: KanbanOSAgentRuntimeLifecycleEvent) => void,
  ) => IDisposable;
  /** 当前 runtime 进程意外退出；界面据此提示原因并提供重新连接。 */
  onAgentRuntimeExited?: (
    listener: (event: KanbanOSAgentRuntimeExitedEvent) => void,
  ) => IDisposable;
  /** 当前 desktop-local CUA turn 是否仍在执行，用于 Helper recovery 避免中途回收 Agent。 */
  hasActiveCuaOperationTurn(): boolean;
  disposeWorkspace(
    params: KanbanOSAgentWorkspaceTarget & { releasePreparation?: boolean },
  ): Promise<void>;
  disposeAll(): void;
}

export const IKanbanOSAgentService = createServiceDescriptor<IKanbanOSAgentService>(
  ServiceChannels.KanbanOSAgent,
);
