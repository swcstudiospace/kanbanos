import {
  SubstrateSteeringError,
  SubstrateUnknownSessionError,
  type SubstrateCredentialStore,
  type SubstrateSupervision,
} from "@kanbanos/connectors";
import {
  HostMessageTypes,
  kanbanosSubstrateCredentialFieldSchema,
  PlatformChannels,
  type HostSubstrateAttachCommand,
  type HostSubstrateAttachReply,
  type KanbanOSSubstrateCredentialUpdate,
} from "@kanbanos/shared";
import { ipcMain } from "electron";

/** 桌面 Settings 的凭据读写口；直连 Main，远端与手机没有这条路径。入参由凭据库校验，日志不记录值。 */
export function registerSubstrateCredentialIpc(store: SubstrateCredentialStore): void {
  ipcMain.handle(PlatformChannels.GetSubstrateCredentialStatus, () => store.status());
  ipcMain.handle(PlatformChannels.SaveSubstrateCredential, (_event, value: unknown) =>
    store.save(value as KanbanOSSubstrateCredentialUpdate),
  );
  ipcMain.handle(PlatformChannels.ClearSubstrateCredential, (_event, value: unknown) =>
    store.clear(kanbanosSubstrateCredentialFieldSchema.parse(value)),
  );
}

/** 把一个 Window Host 的 Substrate 指令交给 Main 注册表；`host` 同时是会话归属标识。 */
export function handleSubstrateAttachCommand(
  supervision: SubstrateSupervision,
  host: object,
  command: HostSubstrateAttachCommand,
  post: (message: unknown) => void,
): void {
  switch (command.kind) {
    case "set-enabled":
      supervision.setEnabled(command.enabled);
      return;
    case "session-start": {
      const { sessionId, clientPid } = command;
      supervision.sessionStart(sessionId, {
        owner: host,
        pid: clientPid,
        deliver: (proxy) =>
          post({
            type: HostMessageTypes.SubstrateSessionBinding,
            sessionId,
            clientPid,
            ...(proxy ? { proxy } : {}),
          }),
      });
      return;
    }
    case "session-end":
      supervision.sessionEnd(command.sessionId, host);
      return;
    case "client-exit":
      supervision.releaseClients(host, command.clientPid);
      return;
    case "supported":
      void Promise.all([supervision.supported(), supervision.hasCredential()]).then(
        ([supported, hasCredential]) =>
          post({
            type: HostMessageTypes.SubstrateAttachReply,
            requestId: command.requestId,
            sessions: [],
            supported,
            hasCredential,
          }),
      );
      return;
    case "status":
      post({
        type: HostMessageTypes.SubstrateAttachReply,
        requestId: command.requestId,
        sessions: supervision.status(command.sessionId),
      });
      return;
    case "steering-pause":
      answer(command.requestId, async () => ({
        sessions: [supervision.setSteeringPaused(command.sessionId, command.paused)],
      }));
      return;
    case "steering-receive":
      answer(command.requestId, async () => ({
        steeringResult: await supervision.receiveSteering(command.request),
      }));
      return;
    case "steering-drain":
      answer(command.requestId, async () => ({
        applications: await supervision.drainSteering(
          command.sessionId,
          { owner: host, pid: command.clientPid },
          command.visible,
          command.deadlineMs,
        ),
      }));
      return;
    case "steering-release":
      // 释放失败只意味着该 id 保持已应用，不会重复注入。
      void supervision
        .releaseSteering(
          command.sessionId,
          { owner: host, pid: command.clientPid },
          command.requestIds,
        )
        .catch(() => {});
      return;
    case "steering-senders":
      answer(command.requestId, async () => ({
        senders: await supervision.steeringSenders(command.sessionId),
      }));
      return;
    case "steering-trust": {
      const { sessionId, agentId, trusted } = command;
      answer(command.requestId, async () => {
        await supervision.setTrustedSteeringSender({ sessionId, agentId, trusted });
        return {};
      });
      return;
    }
  }

  /** 类型化错误回给 Host；其余失败不回包，由 Host 侧超时收敛。 */
  function answer(requestId: string, run: () => Promise<Partial<HostSubstrateAttachReply>>): void {
    const reply = (body: Partial<HostSubstrateAttachReply>) =>
      post({ type: HostMessageTypes.SubstrateAttachReply, sessions: [], ...body, requestId });
    void run().then(reply, (error: unknown) => {
      if (error instanceof SubstrateUnknownSessionError) reply({ error: "unknown-session" });
      else if (error instanceof SubstrateSteeringError) reply({ error: error.code });
      else throw error;
    });
  }
}
