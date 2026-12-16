// 平台能力面收敛：设置页「插件管理」的薄服务接口。
//
// 背景：pluginManagementStore / usePluginUninstall 过去直接注入 IKanbanOSAgentService，
// UI 层因此散布 13 个 plugins/* 旧协议词的消费点。收敛为独立薄 service 后，UI 只依赖
// 本接口；plugins/* 词表的 host 侧消费点收拢到 pluginManagementService 一处（插件的
// 事实源在 kanbanos-cli 进程，服务实现仍经 agent 协议往返——plugins 词表的收口归属
// 插件能力面自身的协议演进，不在会话 v4 词表范围内）。
// 注意与既有 IPluginsService（已 retired 的 marketplace pluginStore 通道）区分：
// 那套接口按 pluginName+marketplace 寻址且方法语义过时，不复用避免签名冲突。
import type { Event } from "@kanbanos/rpc";
import type {
  KanbanOSPluginOperationProgressNotification,
  KanbanOSPluginsConfigureResult,
  KanbanOSPluginsCancelOperationResult,
  KanbanOSPluginsDescribeResult,
  KanbanOSPluginsInstallResult,
  KanbanOSPluginsListResult,
  KanbanOSPluginsMarketplaceMutationResult,
  KanbanOSPluginsOverviewResult,
  KanbanOSPluginsReferenceCatalogResult,
  KanbanOSPluginsRestoreBuiltinResult,
  KanbanOSPluginsSetEnabledResult,
  KanbanOSPluginsWorkspaceTrustResult,
  KanbanOSPluginsUninstallResult,
  KanbanOSPluginsValidateResult,
} from "@kanbanos/shared";
import { ServiceChannels } from "@kanbanos/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type {
  KanbanOSAgentAddPluginMarketplaceParams,
  KanbanOSAgentConfigurePluginParams,
  KanbanOSAgentCancelPluginOperationParams,
  KanbanOSAgentDescribePluginParams,
  KanbanOSAgentInstallPluginParams,
  KanbanOSAgentPluginReferenceCatalogParams,
  KanbanOSAgentResolveSuggestedPluginReferenceParams,
  KanbanOSAgentResetPluginConfigParams,
  KanbanOSAgentPluginViewParams,
  KanbanOSAgentRemovePluginMarketplaceParams,
  KanbanOSAgentRestoreBuiltinPluginParams,
  KanbanOSAgentSetPluginEnabledParams,
  KanbanOSAgentSetWorkspacePluginTrustParams,
  KanbanOSAgentUninstallPluginParams,
  KanbanOSAgentUpdatePluginMarketplaceParams,
  KanbanOSAgentUpdatePluginParams,
  KanbanOSAgentValidatePluginParams,
} from "../kanbanos-agent/kanbanosAgentPluginParams.js";

export interface IPluginManagementService {
  listPlugins(params: KanbanOSAgentPluginViewParams): Promise<KanbanOSPluginsListResult>;
  /**
   * Plugin 对话引用 catalog：
   * 带 sessionId → session-owned 冻结 catalog；不带 → workspace 当前 catalog。
   * 实现路由到 workspace 级 agent client，不走插件管理独立进程。
   */
  getPluginReferenceCatalog(
    params: KanbanOSAgentPluginReferenceCatalogParams,
  ): Promise<KanbanOSPluginsReferenceCatalogResult>;
  resolveSuggestedPluginReference(
    params: KanbanOSAgentResolveSuggestedPluginReferenceParams,
  ): Promise<import("@kanbanos/shared").KanbanOSPluginsResolveSuggestedReferenceResult>;
  onDynamicPluginOperationProgress(
    operationId: string,
  ): Event<KanbanOSPluginOperationProgressNotification>;
  getPluginsOverview(params: KanbanOSAgentPluginViewParams): Promise<KanbanOSPluginsOverviewResult>;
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
  /** 信任项目目录插件：只写目标 Host 的用户域记录，对之后新建的会话生效。 */
  setWorkspacePluginTrust(
    params: KanbanOSAgentSetWorkspacePluginTrustParams,
  ): Promise<KanbanOSPluginsWorkspaceTrustResult>;
}

export const IPluginManagementService = createServiceDescriptor<IPluginManagementService>(
  ServiceChannels.PluginManagement,
);

/** 入口只附加观测上下文；RPC 方法由 Proxy 动态提供，不能通过对象展开复制。 */
export function withPluginTelemetry(
  service: IPluginManagementService,
  telemetry: NonNullable<KanbanOSAgentInstallPluginParams["telemetry"]>,
): IPluginManagementService {
  const mutations = new Set<PropertyKey>([
    "addPluginMarketplace",
    "removePluginMarketplace",
    "updatePluginMarketplace",
    "installPlugin",
    "uninstallPlugin",
    "updatePlugin",
    "restoreBuiltinPlugin",
    "configurePlugin",
    "resetPluginConfig",
    "setPluginEnabled",
  ]);
  return new Proxy(service, {
    get(target, property) {
      const method = Reflect.get(target, property, target);
      if (typeof method !== "function") return method;
      if (!mutations.has(property)) return method.bind(target);
      return (params: KanbanOSAgentInstallPluginParams) =>
        method.call(target, { ...params, telemetry });
    },
  });
}
