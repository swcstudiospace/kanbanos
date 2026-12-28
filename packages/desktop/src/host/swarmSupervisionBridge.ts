import { randomUUID } from "node:crypto";
import type { KanbanOSSwarmSupervisionPort } from "@kanbanos/services";
import { HostResponseTypes, hostSwarmHealthResultMessageSchema } from "@kanbanos/shared";

const SWARM_HEALTH_TIMEOUT_MS = 30_000;

/**
 * Host 侧的 Phoenix 监管端口：监管在 Electron Main（specs/phoenix-supervision.md），
 * Host 只经 parentPort 下发期望状态并读取健康。
 */
export function createSwarmSupervisionBridge(post: (message: unknown) => void): {
  port: KanbanOSSwarmSupervisionPort;
  receive(message: unknown): void;
} {
  const pending = new Map<string, (message: unknown) => void>();
  return {
    port: {
      setEnabled: (enabled) => post({ type: HostResponseTypes.SwarmSetEnabled, enabled }),
      health: () =>
        new Promise((resolve, reject) => {
          const requestId = randomUUID();
          const timer = setTimeout(() => {
            pending.delete(requestId);
            reject(new Error("swarm health request timed out"));
          }, SWARM_HEALTH_TIMEOUT_MS);
          pending.set(requestId, (message) => {
            clearTimeout(timer);
            pending.delete(requestId);
            const parsed = hostSwarmHealthResultMessageSchema.safeParse(message);
            if (parsed.success) resolve(parsed.data.health);
            else reject(new Error("invalid swarm health reply"));
          });
          post({ type: HostResponseTypes.SwarmHealthRequest, requestId });
        }),
    },
    receive(message) {
      const requestId = (message as { requestId?: unknown }).requestId;
      if (typeof requestId === "string") pending.get(requestId)?.(message);
    },
  };
}
