// 任务窗口跟踪器来源的共享契约：凭据键与「已接入但缺少凭据」错误。
import type { TaskIssueQuery, TaskIssueSource } from "@/board/taskIssueSource.js";

export type TrackerKind = "linear" | "notion";

/** 跟踪器凭据在 credentialService 里的键；只存于凭据服务，不进设置文件或日志。 */
export const TRACKER_CREDENTIALS: Readonly<Record<TrackerKind, string>> = {
  linear: "integration:linear:apiKey",
  notion: "integration:notion:token",
};

/** 跟踪器已接入但还没有凭据：界面显示未配置并提供填写入口，而不是当作错误或空列表。 */
export class TrackerNotConfiguredError extends Error {
  readonly tracker: TrackerKind;
  constructor(tracker: TrackerKind) {
    super(`${tracker} is not configured`);
    this.name = "TrackerNotConfiguredError";
    this.tracker = tracker;
  }
}

/** 各跟踪器的只读来源构造参数。 */
export interface TrackerSourceDeps {
  readonly getToken: () => Promise<string | null>;
  readonly fetchImpl?: typeof fetch;
}

export type { TaskIssueQuery, TaskIssueSource };
