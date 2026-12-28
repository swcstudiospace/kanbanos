import { randomUUID } from "node:crypto";
import type { KanbanOSSubstrateAttachPort } from "@kanbanos/services";
import {
  HostMessageTypes,
  HostResponseTypes,
  hostSubstrateAttachReplyMessageSchema,
  hostSubstrateSessionBindingMessageSchema,
  type HostSubstrateAttachCommand,
  type HostSubstrateAttachReply,
} from "@kanbanos/shared";

const SUBSTRATE_REPLY_TIMEOUT_MS = 30_000;

/**
 * Host 侧的 Substrate 接入端口：接入注册表与 MCP 代理在 Electron Main
 * （specs/phoenix-supervision.md §U3b/§7），Host 只经 parentPort 转发。
 */
export function createSubstrateAttachBridge(post: (message: unknown) => void): {
  port: KanbanOSSubstrateAttachPort;
  receive(message: unknown): void;
} {
  const pending = new Map<string, (message: unknown) => void>();
  const bindingListeners = new Set<Parameters<KanbanOSSubstrateAttachPort["onBinding"]>[0]>();
  const send = (command: HostSubstrateAttachCommand) =>
    post({ type: HostResponseTypes.SubstrateAttachCommand, command });
  const query = (
    command: (requestId: string) => HostSubstrateAttachCommand,
  ): Promise<HostSubstrateAttachReply> =>
    new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error("substrate attach request timed out"));
      }, SUBSTRATE_REPLY_TIMEOUT_MS);
      pending.set(requestId, (message) => {
        clearTimeout(timer);
        pending.delete(requestId);
        const parsed = hostSubstrateAttachReplyMessageSchema.safeParse(message);
        if (!parsed.success) reject(new Error("invalid substrate attach reply"));
        else if (parsed.data.error) reject(new Error(parsed.data.error));
        else resolve(parsed.data);
      });
      send(command(requestId));
    });

  return {
    port: {
      setEnabled: (enabled) => send({ kind: "set-enabled", enabled }),
      sessionStart: (sessionId, clientPid) => send({ kind: "session-start", sessionId, clientPid }),
      sessionEnd: (sessionId) => send({ kind: "session-end", sessionId }),
      clientExit: (clientPid) => send({ kind: "client-exit", clientPid }),
      status: async (sessionId) =>
        (await query((requestId) => ({ kind: "status", requestId, sessionId }))).sessions,
      async availability() {
        const reply = await query((requestId) => ({ kind: "supported", requestId }));
        return {
          supported: reply.supported === true,
          hasCredential: reply.hasCredential === true,
        };
      },
      async setSteeringPaused(sessionId, paused) {
        const {
          sessions: [status],
        } = await query((requestId) => ({
          kind: "steering-pause",
          requestId,
          sessionId,
          paused,
        }));
        if (!status) throw new Error("invalid substrate attach reply");
        return status;
      },
      async receiveSteering(request) {
        const { steeringResult } = await query((requestId) => ({
          kind: "steering-receive",
          requestId,
          request,
        }));
        if (!steeringResult) throw new Error("invalid substrate attach reply");
        return steeringResult;
      },
      drainSteering: async (sessionId, clientPid, visible, deadlineMs) =>
        (
          await query((requestId) => ({
            kind: "steering-drain",
            requestId,
            sessionId,
            clientPid,
            visible,
            deadlineMs,
          }))
        ).applications ?? [],
      releaseSteering: (sessionId, clientPid, requestIds) =>
        send({ kind: "steering-release", sessionId, clientPid, requestIds }),
      async steeringSenders(sessionId) {
        const { senders } = await query((requestId) => ({
          kind: "steering-senders",
          requestId,
          sessionId,
        }));
        if (!senders) throw new Error("invalid substrate attach reply");
        return senders;
      },
      async setTrustedSteeringSender(params) {
        await query((requestId) => ({ kind: "steering-trust", requestId, ...params }));
      },
      onBinding(listener) {
        bindingListeners.add(listener);
        return { dispose: () => void bindingListeners.delete(listener) };
      },
    },
    receive(message) {
      if ((message as { type?: unknown }).type === HostMessageTypes.SubstrateSessionBinding) {
        const parsed = hostSubstrateSessionBindingMessageSchema.safeParse(message);
        if (!parsed.success) return;
        const { type: _type, ...binding } = parsed.data;
        for (const listener of bindingListeners) listener(binding);
        return;
      }
      const requestId = (message as { requestId?: unknown }).requestId;
      if (typeof requestId === "string") pending.get(requestId)?.(message);
    },
  };
}
