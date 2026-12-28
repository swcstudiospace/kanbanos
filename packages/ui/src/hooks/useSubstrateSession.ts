import { useCallback, useEffect, useRef, useState } from "react";
import type { KanbanOSSubstrateAttachStatus } from "@kanbanos/shared";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";

/** 协议没有接入状态通知（只能查询），按此间隔重读。 */
const SUBSTRATE_POLL_MS = 5000;

export interface SubstrateSessionView {
  /** `null`：注册表里没有该会话。 */
  status: KanbanOSSubstrateAttachStatus | null;
}

/**
 * 当前会话的 Substrate 接入状态与 steering 暂停开关。`view` 为 `undefined` 表示没有会话、
 * 尚未读到或读取失败（例如工作区 runtime 未运行），此时不展示任何状态。
 */
export function useSubstrateSession(params: {
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
}) {
  const { sessionId, workspacePath, workspaceIdentity } = params;
  const { kanbanosAgentService } = useServices();
  const [result, setResult] = useState<{ sessionId: string; view: SubstrateSessionView }>();
  const [pending, setPending] = useState(false);
  // 切会话或写入暂停状态后，丢弃之前发出的读取结果。
  const versionRef = useRef(0);

  useEffect(() => {
    versionRef.current += 1;
    if (!sessionId) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const poll = async () => {
      if (!document.hidden) {
        const version = versionRef.current;
        try {
          const { sessions } = await kanbanosAgentService.getSubstrateAttachStatus({
            sessionId,
            workspacePath,
            workspaceIdentity,
          });
          if (!stopped && version === versionRef.current) {
            setResult({ sessionId, view: { status: sessions[0] ?? null } });
          }
        } catch (error) {
          logger.debug("[substrate] 读取会话接入状态失败", { error: String(error) });
          if (!stopped && version === versionRef.current) setResult(undefined);
        }
      }
      if (!stopped) timer = setTimeout(() => void poll(), SUBSTRATE_POLL_MS);
    };
    void poll();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [kanbanosAgentService, sessionId, workspacePath, workspaceIdentity]);

  const setSteeringPaused = useCallback(
    async (paused: boolean) => {
      if (!sessionId) return;
      setPending(true);
      try {
        const status = await kanbanosAgentService.pauseSubstrateSteering({
          sessionId,
          workspacePath,
          workspaceIdentity,
          paused,
        });
        versionRef.current += 1;
        setResult({ sessionId, view: { status } });
      } finally {
        setPending(false);
      }
    },
    [kanbanosAgentService, sessionId, workspacePath, workspaceIdentity],
  );

  return {
    view: result && result.sessionId === sessionId ? result.view : undefined,
    pending,
    setSteeringPaused,
  };
}
