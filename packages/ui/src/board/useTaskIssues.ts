import { useCallback, useEffect, useState } from "react";
import { useTaskIssueSource, type TaskIssue } from "@/board/taskIssueSource.js";

export type TaskIssuesState =
  | { readonly status: "not-connected" }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly issues: readonly TaskIssue[] }
  | { readonly status: "error" };

/** 读取任务的 Issues。任务或来源变化时取消上一次请求，未接入跟踪器时不发请求。 */
export function useTaskIssues(taskId: string): {
  readonly state: TaskIssuesState;
  readonly retry: () => void;
} {
  const source = useTaskIssueSource();
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{
    readonly key: string;
    readonly state: TaskIssuesState;
  } | null>(null);
  const key = `${source.kind}:${taskId}:${attempt}`;

  useEffect(() => {
    if (source.kind === "none") return;
    const controller = new AbortController();
    source
      .listIssues(taskId, controller.signal)
      .then((issues) => {
        if (!controller.signal.aborted) setLoaded({ key, state: { status: "ready", issues } });
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoaded({ key, state: { status: "error" } });
      });
    return () => controller.abort();
  }, [source, taskId, key]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  if (source.kind === "none") return { state: { status: "not-connected" }, retry };
  // 只采信与当前 key 对应的结果；key 变化后到新结果落地前显示 loading，避免串任务。
  return { state: loaded?.key === key ? loaded.state : { status: "loading" }, retry };
}
