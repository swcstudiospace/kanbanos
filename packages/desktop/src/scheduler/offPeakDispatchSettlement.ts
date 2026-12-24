import type { OffPeakTaskRepo } from "@kanbanos/services/node";
import type { MainToSchedulerMessage } from "./schedulerProtocol.js";

type OffPeakDispatchResult = Extract<MainToSchedulerMessage, { type: "offpeak-dispatch-result" }>;

type OffPeakDispatchSettlementRepo = Pick<
  OffPeakTaskRepo,
  | "markRunning"
  | "markTerminal"
  | "releaseClaim"
  | "recordDispatchFailure"
  | "resetDispatchRetryState"
>;

export interface OffPeakDispatchSettlementDeps {
  repo: OffPeakDispatchSettlementRepo;
  now: () => number;
  log: (level: "info" | "warn" | "error", message: string) => void;
}

/**
 * 闲时任务派发结果结算。
 *
 * 不能忽略 failureKind：缺模型/凭证等确定性配置错误若也无限退避，
 * 导致任务永久显示等待算力并反复消耗服务端 ticket。只有 transient 才允许回 queued，
 * 退避状态与次数落库（重启不丢），连续失败达上限后挂起为 paused。
 */
export async function settleOffPeakDispatchResult(
  deps: OffPeakDispatchSettlementDeps,
  msg: OffPeakDispatchResult,
): Promise<void> {
  const now = deps.now();
  if (msg.ok) {
    // Host 在放行 CLI 生命周期通知前已落 running；迟到 ACK 不得覆写新票等待或接管状态。
    // 但 host 的 markRunning 只迁移 queued→running 且返回值被忽略，任务已在 running 时
    // 陈旧重试列不会被清——这里只对仍在 running 的行兜底清零，不动状态/认领/票据。
    if (msg.lifecycleManaged) {
      await deps.repo.resetDispatchRetryState(msg.offPeakTaskId, { now });
      return;
    }
    const updated = await deps.repo.markRunning(msg.offPeakTaskId, {
      startedAt: now,
      ...(msg.conversationId ? { conversationId: msg.conversationId } : {}),
      ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
    });
    if (!updated) {
      await deps.repo.releaseClaim(msg.offPeakTaskId, { now });
      deps.log(
        "warn",
        `off-peak dispatch result dropped (task no longer queued) task=${msg.offPeakTaskId}`,
      );
    }
    return;
  }

  const error = msg.error ?? "dispatch failed";
  if (msg.failureKind === "permanent") {
    const failed = await deps.repo.markTerminal(msg.offPeakTaskId, {
      status: "failed",
      endedAt: now,
      failureReason: error,
      dispatchError: error,
    });
    if (!failed) {
      await deps.repo.releaseClaim(msg.offPeakTaskId, { now });
      deps.log(
        "warn",
        `off-peak permanent dispatch result dropped (task already changed) task=${msg.offPeakTaskId}`,
      );
      return;
    }
    deps.log("warn", `off-peak dispatch permanently failed task=${msg.offPeakTaskId}: ${error}`);
    return;
  }

  const failure = await deps.repo.recordDispatchFailure(msg.offPeakTaskId, { error, now });
  if (!failure) {
    deps.log(
      "warn",
      `off-peak transient dispatch result dropped (task already changed) task=${msg.offPeakTaskId}`,
    );
    return;
  }
  const next = failure.retryAt === null ? "held as paused" : `retryIn=${failure.retryAt - now}ms`;
  deps.log(
    "warn",
    `off-peak dispatch failed task=${msg.offPeakTaskId} attempts=${failure.attempts} ${next}: ${error}`,
  );
}
