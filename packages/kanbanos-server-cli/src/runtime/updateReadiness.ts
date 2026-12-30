import type { LifecycleState } from "../contracts.js";

/**
 * 候选 Core 崩溃时 apply-update 返回的原文。旧 Supervisor 的 control 错误不带区分码，
 * 执行 update 的 CLI 只能按这一句识别崩溃路径，因此不能改动文案。
 */
export const UPDATE_CORE_CRASHED_MESSAGE = "Server Core failed while applying update";

export async function waitForUpdateReady(
  readState: () => LifecycleState,
  timeoutMs: number,
  onStateChange?: (listener: () => void) => () => void,
): Promise<void> {
  const check = (): "ready" | "crashed" | undefined => {
    const state = readState();
    if (state === "ready") return "ready";
    if (state === "crashed" || state === "crash-loop-stopped") return "crashed";
    return undefined;
  };
  const immediate = check();
  if (immediate === "ready") return;
  if (immediate === "crashed") throw new Error(UPDATE_CORE_CRASHED_MESSAGE);
  if (!onStateChange) {
    // 没有状态变化通知面时保留原 50ms 轮询（测试替身等最小实现）。
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      const verdict = check();
      if (verdict === "ready") return;
      if (verdict === "crashed") throw new Error(UPDATE_CORE_CRASHED_MESSAGE);
    }
    throw new Error("Timed out waiting for Server Core ready");
  }
  // W3: 事件等待——状态变化时重查，deadline 定时器只负责超时裁决。
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const settle = (verdict: "ready" | "crashed"): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      unsubscribe();
      if (verdict === "ready") resolve();
      else reject(new Error(UPDATE_CORE_CRASHED_MESSAGE));
    };
    const deadlineTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      unsubscribe();
      reject(new Error("Timed out waiting for Server Core ready"));
    }, timeoutMs);
    const unsubscribe = onStateChange(() => {
      const verdict = check();
      if (verdict !== undefined) settle(verdict);
    });
    const verdict = check();
    if (verdict !== undefined) settle(verdict);
  });
}
