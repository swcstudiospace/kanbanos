import {
  IKanbanOSAgentService,
  type IBotsService,
  type ServiceCollection,
} from "@kanbanos/services";
import { createTopicResourceRelayChannel } from "@kanbanos/services/node";
import type {
  WindowHostAttachmentScope,
  KanbanOSTopicResourceRelayRequest,
} from "@kanbanos/shared";

/** 反向请求必须属于发起它的物理连接，并仍绑定当前 logical session，不能只比较文件路径。 */
export function createWindowTopicResourceRelay(deps: {
  getPeerAgentService(): IKanbanOSAgentService | undefined;
  resolveServices(scope: WindowHostAttachmentScope): ServiceCollection;
  getBots(): IBotsService | undefined;
}) {
  const resolve = (
    request: Pick<
      KanbanOSTopicResourceRelayRequest,
      "remoteSessionId" | "workspaceIdentity" | "workspacePath"
    >,
  ) => {
    const peer = deps.getPeerAgentService();
    if (
      !peer ||
      deps
        .resolveServices({
          kind: "remote",
          remoteSessionId: request.remoteSessionId,
          workspaceIdentity: request.workspaceIdentity,
          workspacePath: request.workspacePath,
        })
        .get(IKanbanOSAgentService) !== peer
    )
      throw new Error("Topic resource source connection mismatch");
    const bots = deps.getBots();
    if (!bots?.readTopicResource || !bots.validateTopicResource)
      throw new Error("Desktop topic resource service unavailable");
    return bots;
  };
  return createTopicResourceRelayChannel({
    // 渠道工具等待插件入口接入，仅停用默认发送接线，保留完整实现。
    // reply: (request) => {
    //   if (!request.remoteSessionId || !request.workspaceIdentity)
    //     throw new Error("Remote channel reply scope missing");
    //   const bots = resolve({
    //     ...request,
    //     remoteSessionId: request.remoteSessionId,
    //     workspaceIdentity: request.workspaceIdentity,
    //   });
    //   if (!bots.replyToChannel) throw new Error("Bot channel reply unavailable");
    //   return bots.replyToChannel(request);
    // },
    validate: (request, signal) => resolve(request).validateTopicResource!({ ...request, signal }),
    read: (request, signal) => resolve(request).readTopicResource!({ ...request, signal }),
  });
}
