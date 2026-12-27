import { useCallback, useEffect, useRef, useState } from "react";
import { TrackerNotConfiguredError, type TrackerKind } from "@/board/trackers.js";
import {
  useTaskIssueSource,
  type TaskIssue,
  type TaskIssueQuery,
} from "@/board/taskIssueSource.js";

export type TaskIssuesState =
  | { readonly status: "not-connected" }
  | { readonly status: "not-configured"; readonly tracker: TrackerKind }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly issues: readonly TaskIssue[] }
  | { readonly status: "error" };

/**
 * 读取任务的 Issues。任务、关联或来源变化时取消上一次请求；没有接入来源时不发请求。
 * `not-configured` 表示来源已接入但缺少凭据（界面提供填写入口）。
 */
export function useTaskIssues(
  task: TaskIssueQuery,
  refreshTick = 0,
): {
  readonly state: TaskIssuesState;
  readonly retry: () => void;
} {
  const source = useTaskIssueSource();
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{
    readonly key: string;
    readonly state: TaskIssuesState;
  } | null>(null);
  const linksKey = (task.linkedIssues ?? [])
    .map((issue) => `${issue.source}:${issue.id}`)
    .join(",");
  const key = `${source.kind}:${task.taskId}:${linksKey}:${attempt}:${refreshTick}`;
  // task 对象会随 workspace 状态更新换身份；依赖只认 key（taskId + 关联列表 + 重试），
  // 避免每次 store 更新都重新请求跟踪器，同时始终用最新一版 task 发起查询。
  const queryRef = useRef(task);
  queryRef.current = task;

  useEffect(() => {
    if (source.kind === "none") return;
    const controller = new AbortController();
    source
      .listIssues(queryRef.current, controller.signal)
      .then((issues) => {
        if (!controller.signal.aborted) setLoaded({ key, state: { status: "ready", issues } });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setLoaded({
          key,
          state:
            error instanceof TrackerNotConfiguredError
              ? { status: "not-configured", tracker: error.tracker }
              : { status: "error" },
        });
      });
    return () => controller.abort();
  }, [source, key]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  if (source.kind === "none") return { state: { status: "not-connected" }, retry };
  // 只采信与当前 key 对应的结果；key 变化后到新结果落地前显示 loading，避免串任务。
  return { state: loaded?.key === key ? loaded.state : { status: "loading" }, retry };
}
