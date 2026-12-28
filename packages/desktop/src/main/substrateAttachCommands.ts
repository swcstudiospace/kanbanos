import { SubstrateUnknownSessionError, type SubstrateSupervision } from "@kanbanos/connectors";
import { HostMessageTypes, type HostSubstrateAttachCommand } from "@kanbanos/shared";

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
      void supervision.supported().then((supported) =>
        post({
          type: HostMessageTypes.SubstrateAttachReply,
          requestId: command.requestId,
          sessions: [],
          supported,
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
      try {
        post({
          type: HostMessageTypes.SubstrateAttachReply,
          requestId: command.requestId,
          sessions: [supervision.setSteeringPaused(command.sessionId, command.paused)],
        });
      } catch (error) {
        if (!(error instanceof SubstrateUnknownSessionError)) throw error;
        post({
          type: HostMessageTypes.SubstrateAttachReply,
          requestId: command.requestId,
          sessions: [],
          error: "unknown-session",
        });
      }
      return;
  }
}
