import { ServiceChannels } from "@kanbanos/shared";
import type {
  TraceId,
  KanbanOSAgentMcpServer,
  KanbanOSDeliveryKind,
  KanbanOSMessageWithParts,
  ModelSelection,
  KanbanOSPermissionRequestParams,
  KanbanOSProviderRuntimeHeadersRequestParams,
  KanbanOSUserInputRequestParams,
  KanbanOSUserInputResponse,
  KanbanOSSessionInfo,
  KanbanOSSessionImportHistory,
  KanbanOSSessionEvent,
  KanbanOSSessionMode,
  KanbanOSSessionPersistence,
  KanbanOSSessionStateSnapshot,
  KanbanOSStateUpdatedNotification,
  KanbanOSWorkspacePresentation,
} from "@kanbanos/shared";
import { createServiceDescriptor } from "#src/descriptors.js";
import type { ProviderRuntimeHeadersUiResponse } from "#src/kanbanos-agent/kanbanosAgent.js";

export interface KanbanOSSessionWorkspaceTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export type KanbanOSSessionReadWorkspacePresentationParams = KanbanOSSessionWorkspaceTarget;

export interface KanbanOSTaskTarget extends KanbanOSSessionWorkspaceTarget {
  sessionId: string;
}

export interface KanbanOSSessionCreateParams extends KanbanOSSessionWorkspaceTarget {
  /** 仅导入事务使用的预分配 ID；普通新会话继续由 Agent 分配。 */
  sessionId?: string;
  sessionTraceId?: TraceId;
  parentSessionId?: string;
  mode?: KanbanOSSessionMode;
  model?: ModelSelection;
  persistence?: KanbanOSSessionPersistence;
  thoughtLevel?: string;
  mcpServers?: KanbanOSAgentMcpServer[];
  importedHistory?: KanbanOSSessionImportHistory;
}

export interface KanbanOSSessionResumeParams extends KanbanOSTaskTarget {
  model?: ModelSelection;
  thoughtLevel?: string;
  mcpServers?: KanbanOSAgentMcpServer[];
  /**
   * 默认广播 resume 得到的历史快照，并让 shadow 订阅请求初始 snapshot。
   * 续聊发送前的 runtime 预恢复会关闭它，避免旧终态快照覆盖本地已开始的新输入运行态。
   */
  broadcastSnapshot?: boolean;
}

export interface KanbanOSSessionListParams extends KanbanOSSessionWorkspaceTarget {
  limit?: number;
}

export interface KanbanOSSessionReadParams extends KanbanOSTaskTarget {
  deliveryKind?: KanbanOSDeliveryKind;
  messageLimit?: number;
  afterSeq?: number;
}

export interface KanbanOSSessionMessagesParams extends KanbanOSTaskTarget {
  afterMessageId?: string;
  limit?: number;
}

export interface KanbanOSSessionEventsParams extends KanbanOSTaskTarget {
  afterSeq?: number;
  limit?: number;
}

export interface KanbanOSSessionSetModelParams extends KanbanOSTaskTarget {
  model: ModelSelection;
  expectedRevision?: number;
  persistAsWorkspaceLastUsed?: boolean;
}

export interface KanbanOSSessionSetThoughtLevelParams extends KanbanOSTaskTarget {
  thoughtLevel?: string;
  expectedRevision?: number;
  persistAsWorkspaceLastUsed?: boolean;
}

export interface KanbanOSSessionSetModeParams extends KanbanOSTaskTarget {
  mode: KanbanOSSessionMode;
  expectedRevision?: number;
}

export interface KanbanOSSessionRespondProviderRuntimeHeadersParams extends KanbanOSTaskTarget {
  requestId: string;
  response: ProviderRuntimeHeadersUiResponse;
}

export interface KanbanOSSessionSubscribeParams extends KanbanOSTaskTarget {
  deliveryKind: KanbanOSDeliveryKind;
  afterSeq?: number;
  includeSnapshot?: boolean;
  eventCoalescing?: {
    mode: "background-summary";
    intervalMs?: number;
  };
}

export type KanbanOSSessionServiceEvent =
  | { type: "session.event"; event: KanbanOSSessionEvent }
  | { type: "state.updated"; notification: KanbanOSStateUpdatedNotification }
  | { type: "permission.request"; request: KanbanOSPermissionRequestParams }
  | { type: "userInput.request"; request: KanbanOSUserInputRequestParams }
  | {
      type: "userInput.response";
      requestId: string;
      response: KanbanOSUserInputResponse;
    }
  | { type: "providerRuntimeHeaders.request"; request: KanbanOSProviderRuntimeHeadersRequestParams }
  | { type: "snapshot"; snapshot: KanbanOSSessionStateSnapshot };

export interface KanbanOSSessionInitializeResult {
  available: boolean;
  workspaceKey: string;
  protocolName?: string;
  protocolVersion?: number;
  transportKind?: "stdio" | "websocket";
  reason?: string;
  reasonCode?: "provider_not_ready";
}

export interface KanbanOSSessionWorkspaceRuntimeIdentity {
  generation: number;
  identity: string;
  processId?: number;
  workspaceKey: string;
}

export interface IKanbanOSSessionService {
  initializeWorkspace(
    params: KanbanOSSessionWorkspaceTarget,
  ): Promise<KanbanOSSessionInitializeResult>;
  getWorkspaceRuntimeIdentity(
    params: KanbanOSSessionWorkspaceTarget,
  ): Promise<KanbanOSSessionWorkspaceRuntimeIdentity>;
  readWorkspacePresentation(
    params: KanbanOSSessionReadWorkspacePresentationParams,
  ): Promise<KanbanOSWorkspacePresentation>;
  createSession(params: KanbanOSSessionCreateParams): Promise<KanbanOSSessionStateSnapshot>;
  resumeSession(params: KanbanOSSessionResumeParams): Promise<KanbanOSSessionStateSnapshot>;
  listSessions(params: KanbanOSSessionListParams): Promise<KanbanOSSessionInfo[]>;
  readSession(params: KanbanOSSessionReadParams): Promise<KanbanOSSessionStateSnapshot>;
  readSessionMessages(params: KanbanOSSessionMessagesParams): Promise<KanbanOSMessageWithParts[]>;
  readSessionEvents(params: KanbanOSSessionEventsParams): Promise<KanbanOSSessionEvent[]>;
  promoteDeferredDraftSession(params: KanbanOSTaskTarget): Promise<void>;
  closeSession(params: KanbanOSTaskTarget): Promise<void>;
  closeDeferredDraftSession(params: KanbanOSTaskTarget): Promise<boolean>;
  setModel(params: KanbanOSSessionSetModelParams): Promise<KanbanOSSessionStateSnapshot>;
  setThoughtLevel(
    params: KanbanOSSessionSetThoughtLevelParams,
  ): Promise<KanbanOSSessionStateSnapshot>;
  setMode(params: KanbanOSSessionSetModeParams): Promise<KanbanOSSessionStateSnapshot>;
  respondProviderRuntimeHeaders(
    params: KanbanOSSessionRespondProviderRuntimeHeadersParams,
  ): Promise<void>;
  // M5 删波次 2：onDynamicSessionEvent（旧 session/subscribe 词表的 renderer 订阅面）
  // 已删除——v4 UI 走 agentService 的 conversation/sessions-index 帧通道，
  // 该方法在 renderer 侧已无任何调用者（grep packages/ui packages/desktop 为零）。
}

export const IKanbanOSSessionService = createServiceDescriptor<IKanbanOSSessionService>(
  ServiceChannels.KanbanOSSession,
);
