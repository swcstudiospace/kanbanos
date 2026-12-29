import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  groupTaskIssuesByState,
  type BoardColumnId,
  type KanbanOSTaskMeta,
} from "@kanbanos/shared";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.js";
import type { LinearColumnStateOverrides } from "@kanbanos/shared";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { buildTaskIssueTree, type TaskIssueNode } from "@/board/taskIssueSource.js";
import { useTaskIssues } from "@/board/useTaskIssues.js";
import { COLUMN_LABEL_ID } from "@/board/columnLabels.js";
import { LinkedIssuesSection } from "@/board/LinkedIssuesSection.js";
import { TrackerTokenForm } from "@/board/TrackerTokenForm.js";
import { LinearMoveControl } from "@/board/LinearMoveControl.js";
import {
  linearColumnStateScopeKey,
  useInvalidLinearColumnStateOverrides,
  useLinearColumnStateOverrides,
  writeLinearColumnStateOverrides,
} from "@/board/linearColumnStatePreference.js";
import {
  derivePlanProgress,
  deriveSessionTimeline,
  type SessionTimelineEntry,
} from "@/board/sessionTimelineModel.js";
import { useServices } from "@/hooks/useServices.js";
import { useSessionSubagents } from "@/hooks/useSessionSubagents.js";
import { getTaskListRowActivity, isTaskListRowRunning } from "@/v4/taskListRowActivity.js";

export interface TaskWindowProps {
  readonly task: KanbanOSTaskMeta;
  readonly column: BoardColumnId;
  readonly stale: boolean;
  /** stale 来自连接层断连时为 true，仅影响标签文案。 */
  readonly disconnected?: boolean;
  /** 同一任务派生出的子会话（forkedFromTaskId 指向本任务）。 */
  readonly childSessions: readonly KanbanOSTaskMeta[];
  readonly onClose: () => void;
  readonly onOpenSession: (task: KanbanOSTaskMeta) => void;
  /** F-6: refetch issues without remounting (preserves in-session trust). */
  readonly issueRefreshTick?: number;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <dt className="shrink-0 text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-sm text-foreground">{children}</dd>
    </div>
  );
}

const CARD_LIMIT = 3;
/** 运行中任务的活动时间推进很频繁，节流读取子代理目录。 */
const REFRESH_INTERVAL_MS = 10_000;

/**
 * 节流但不丢最后一次变化。根因：按时间桶取值时，同一桶内最后一次变化（如刚派生的子代理
 * 等待授权）不会再触发读取，卡片一直缺它。
 */
function useTrailingThrottle(value: string, intervalMs: number): string {
  const [throttled, setThrottled] = useState(value);
  const lastRef = useRef(0);
  useEffect(() => {
    const wait = Math.max(0, lastRef.current + intervalMs - Date.now());
    const timer = setTimeout(() => {
      lastRef.current = Date.now();
      setThrottled(value);
    }, wait);
    return () => clearTimeout(timer);
  }, [value, intervalMs]);
  return throttled;
}

/** 任务会话的子代理子会话（session/subagents）：运行中的在前，随后是已结束的。 */
function useTaskSubagents(task: KanbanOSTaskMeta, enabled: boolean, endedLimit?: number) {
  const activity = getTaskListRowActivity(task);
  const activityKey = useTrailingThrottle(String(task.updatedAt), REFRESH_INTERVAL_MS);
  const directory = useSessionSubagents({
    // 草稿会话还没有跑过任何轮次，不可能有子代理。
    enabled: enabled && activity?.phase !== "draft",
    workspacePath: task.workspacePath,
    workspaceIdentity: task.workspaceIdentity,
    sessionId: task.taskId,
    endedLimit,
    refreshKey: `${activity?.phase}|${activity?.hasBackgroundWork}|${activityKey}`,
  });
  return {
    ...directory,
    items: [...directory.running, ...directory.ended.items],
    total: directory.running.length + directory.ended.total,
  };
}

type SubagentItem = ReturnType<typeof useTaskSubagents>["items"][number];

function SubagentLine({ item }: { item: SubagentItem }) {
  const { intl } = useKanbanOSIntl();
  return (
    <span className="flex min-w-0 items-baseline justify-between gap-2">
      <span className="min-w-0 truncate">{item.title}</span>
      <span className="shrink-0 text-muted-foreground">
        {intl.formatMessage({ id: `subagentDirectory.status.${item.status}` })}
      </span>
    </span>
  );
}

/** 卡片进入视口附近后才查询，避免大看板一次性读取每个会话的子代理目录。 */
export function CardSubagents({ task }: { task: KanbanOSTaskMeta }) {
  const { intl } = useKanbanOSIntl();
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    // 锚点本身没有盒子（display: contents），观察所在的卡片行。
    const row = anchorRef.current?.closest("li");
    if (seen || !row) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
      },
      { rootMargin: "200px" },
    );
    observer.observe(row);
    return () => observer.disconnect();
  }, [seen]);
  const { items, total } = useTaskSubagents(task, seen, CARD_LIMIT);
  const shown = items.slice(0, CARD_LIMIT);
  return (
    <span ref={anchorRef} className="contents">
      {total > 0 ? (
        <span
          className="flex flex-col gap-0.5 text-xs text-muted-foreground"
          data-testid="board-card-subagents"
        >
          <span>{intl.formatMessage({ id: "board.card.subagents" })}</span>
          {shown.map((item) => (
            <SubagentLine key={item.childSessionId} item={item} />
          ))}
          {total > shown.length ? (
            <span>
              {intl.formatMessage(
                { id: "board.card.moreSubagents" },
                { count: total - shown.length },
              )}
            </span>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}

function WindowSubagents({ task }: { task: KanbanOSTaskMeta }) {
  const { intl } = useKanbanOSIntl();
  const { items, total, ended, loading, loadMore, error } = useTaskSubagents(task, true);
  if (total === 0 && !error) return null;
  return (
    <div className="mt-2 text-sm text-foreground" data-testid="board-task-subagents">
      <h4 className="text-xs font-medium text-muted-foreground">
        {intl.formatMessage({ id: "board.card.subagents" })}
      </h4>
      <ul className="mt-1 flex flex-col gap-1">
        {items.map((item) => (
          <li key={item.childSessionId}>
            <SubagentLine item={item} />
          </li>
        ))}
      </ul>
      {ended.nextCursor ? (
        <Button variant="ghost" size="sm" disabled={loading} onClick={() => void loadMore()}>
          {intl.formatMessage({ id: "subagentDirectory.showMore" })}
        </Button>
      ) : null}
      {error ? (
        <p className="mt-1 text-xs text-destructive" role="alert">
          {intl.formatMessage({ id: "subagentDirectory.loadFailed" })}
        </p>
      ) : null}
    </div>
  );
}

function IssueTree({ nodes }: { nodes: readonly TaskIssueNode[] }) {
  return (
    <ul className="flex flex-col gap-1">
      {nodes.map(({ issue, children }) => (
        <li key={issue.id}>
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span className="min-w-0 truncate">
              <span className="text-muted-foreground">{issue.identifier}</span>{" "}
              {issue.url ? (
                <a
                  href={issue.url}
                  target="_blank"
                  rel="noreferrer"
                  className="text-foreground underline-offset-2 hover:underline"
                >
                  {issue.title}
                </a>
              ) : (
                <span className="text-foreground">{issue.title}</span>
              )}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground">{issue.state}</span>
          </div>
          {children.length > 0 ? (
            <div className="ml-4 mt-1 border-l border-border pl-3">
              <IssueTree nodes={children} />
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/**
 * 展开的任务窗口：由任务元数据推导的回顾（不调用模型）、参与的会话、Issues / Sub-Issues。
 * 一个任务就是一个会话（taskId == sessionId）；分支会话来自 forkedFromTaskId，
 * 子代理会话来自 session/subagents（它们不进任务索引）。
 */
export function TaskWindow({
  task,
  column,
  stale,
  disconnected,
  childSessions,
  onClose,
  onOpenSession,
  issueRefreshTick,
}: TaskWindowProps) {
  const { intl, locale } = useKanbanOSIntl();
  const { state: issues, retry } = useTaskIssues(task, issueRefreshTick ?? 0);
  const { kanbanosTaskService } = useServices();
  // 按 workspace 同步派生覆盖：调用方按 task+workspace 给 TaskWindow key（切换
  // 即重挂载），但 keying 不是正确性前提——workspace scope 变化时在渲染期重置
  // （React 推荐的 render-adjustment 模式），复用同一实例也不会先渲染上一
  // workspace 的覆盖、再用它发移动（F-2/F-3）。readSafeLocalStorage 在 SSR
  // 返回 {}，故渲染期读一次（仅 scope 变化时）无 SSR/tear 风险。
  // Overrides are derived synchronously from the current task/scope via
  // useMemo (F-15): a scope change recomputes in the same render, so a
  // reused instance (no key) never renders the previous workspace's map
  // nor can execute a move with it. Call sites also key TaskWindow by
  // task+scope (BoardMainView), so remount is the common path.
  // overridesVersion bumps after a save so the memo re-reads storage.
  // F-21: external store via useSyncExternalStore — other-tab/writer
  // changes notify subscribers; scope changes resnapshot synchronously.
  const columnOverrides = useLinearColumnStateOverrides(task.workspacePath, task.workspaceIdentity);
  const invalidColumnOverrides = useInvalidLinearColumnStateOverrides(
    task.workspacePath,
    task.workspaceIdentity,
  );
  const saveColumnOverrides = (overrides: LinearColumnStateOverrides): boolean =>
    writeLinearColumnStateOverrides(task.workspacePath, task.workspaceIdentity, overrides);
  const [timelineState, setTimelineState] = useState<
    | { readonly status: "loading" }
    | { readonly status: "error" }
    | {
        readonly status: "ready";
        readonly entries: readonly SessionTimelineEntry[];
        readonly plan?: ReturnType<typeof derivePlanProgress>;
      }
  >({ status: "loading" });
  const [timelineRetryTick, setTimelineRetryTick] = useState(0);

  // 会话时间线：读任务快照（desktop-continuous）取持久化消息派生条目；任务切换即作废在途请求。
  useEffect(() => {
    let cancelled = false;
    setTimelineState({ status: "loading" });
    void (async () => {
      try {
        const snapshot = await kanbanosTaskService.getTaskSnapshot({
          taskId: task.taskId,
          workspacePath: task.workspacePath,
          ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
          messageLimit: 200,
          clientMode: "desktop-continuous",
        });
        if (cancelled) return;
        // 快照缺席（任务刚建/尚无持久化）是空时间线，不是加载失败。
        setTimelineState({
          status: "ready",
          entries: snapshot ? deriveSessionTimeline(snapshot.messages) : [],
          plan: derivePlanProgress(snapshot?.runtime?.plan),
        });
      } catch {
        if (!cancelled) setTimelineState({ status: "error" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    kanbanosTaskService,
    task.taskId,
    task.workspacePath,
    task.workspaceIdentity,
    timelineRetryTick,
  ]);
  const [interruptingTaskIds, setInterruptingTaskIds] = useState<ReadonlySet<string>>(new Set());
  const [interruptedTaskIds, setInterruptedTaskIds] = useState<ReadonlySet<string>>(new Set());
  const [interruptErrorTaskId, setInterruptErrorTaskId] = useState<string | undefined>(undefined);

  // 已中断标记只在该会话仍处于同一运行段时保留；相位离开运行态即清除，新一轮可再次中断。
  const runningKey = [task, ...childSessions]
    .filter((session) => isTaskListRowRunning(session))
    .map((session) => session.taskId)
    .join(",");
  useEffect(() => {
    const running = new Set(runningKey === "" ? [] : runningKey.split(","));
    setInterruptedTaskIds((current) => {
      const next = new Set([...current].filter((id) => running.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [runningKey]);

  // 中断当前轮生成：带前台执行身份守卫停（同会话页 stop 路径），
  // 迟到的点击不会误杀已换轮的新一轮；无前台执行时按错误呈现（本轮已自行结束）。
  const handleInterrupt = async (session: KanbanOSTaskMeta) => {
    setInterruptingTaskIds((current) => new Set(current).add(session.taskId));
    setInterruptErrorTaskId(undefined);
    try {
      // 守卫身份来自 sessions-index 实时活动（与会话页 activeWorks 同源投影）；
      // 缺席表示本轮已结束或投影未到，不发无守卫停止。
      const foregroundExecutionId = getTaskListRowActivity(session)?.foregroundExecutionId;
      if (!foregroundExecutionId) {
        setInterruptErrorTaskId(session.taskId);
        return;
      }
      await kanbanosTaskService.stopGeneration({
        taskId: session.taskId,
        workspacePath: session.workspacePath,
        ...(session.workspaceIdentity ? { workspaceIdentity: session.workspaceIdentity } : {}),
        expectedForegroundExecutionId: foregroundExecutionId,
      });
      setInterruptedTaskIds((current) => new Set(current).add(session.taskId));
    } catch {
      setInterruptErrorTaskId(session.taskId);
    } finally {
      setInterruptingTaskIds((current) => {
        const next = new Set(current);
        next.delete(session.taskId);
        return next;
      });
    }
  };
  const formatTime = (ms: number) =>
    new Date(ms).toLocaleString(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  const title = task.title || intl.formatMessage({ id: "board.card.untitled" });
  // 实时进度优先；冷会话的 sessions-index 不带 plan，回落到快照。
  const planProgress =
    getTaskListRowActivity(task)?.planProgress ??
    (timelineState.status === "ready" ? timelineState.plan : undefined);

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent
        // data-open:animate-in 的选择器优先级更高，减弱动效需要 ! 覆盖。
        className="max-h-[calc(100vh-6rem)] max-w-xl overflow-y-auto motion-reduce:animate-none!"
        overlayClassName="motion-reduce:animate-none!"
        data-testid="board-task-window"
      >
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>
          {intl.formatMessage({ id: COLUMN_LABEL_ID[column] })}
          {stale
            ? ` · ${intl.formatMessage({ id: disconnected ? "board.card.disconnected" : "board.card.stale" })}`
            : ""}
        </DialogDescription>

        <section aria-labelledby="board-task-recap">
          <h3 id="board-task-recap" className="text-sm font-medium text-foreground">
            {intl.formatMessage({ id: "board.window.recap" })}
          </h3>
          <dl className="mt-1 divide-y divide-border">
            <Field label={intl.formatMessage({ id: "board.window.lastActivity" })}>
              {formatTime(task.updatedAt)}
            </Field>
            <Field label={intl.formatMessage({ id: "board.window.started" })}>
              {formatTime(task.createdAt)}
            </Field>
            {task.pendingInteraction ? (
              <Field label={intl.formatMessage({ id: "board.window.waitingOn" })}>
                {task.pendingInteraction.toolName
                  ? `${task.pendingInteraction.kind} · ${task.pendingInteraction.toolName}`
                  : task.pendingInteraction.kind}
              </Field>
            ) : null}
            {task.model ? (
              <Field label={intl.formatMessage({ id: "board.window.model" })}>{task.model}</Field>
            ) : null}
            {planProgress ? (
              <Field label={intl.formatMessage({ id: "board.window.plan" })}>
                {`${planProgress.done} / ${planProgress.total}`}
              </Field>
            ) : null}
            {task.target ? (
              <>
                <Field label={intl.formatMessage({ id: "board.window.goal" })}>
                  {task.target.objective}
                </Field>
                <Field label={intl.formatMessage({ id: "board.window.goalStatus" })}>
                  {intl.formatMessage({ id: `board.goal.status.${task.target.status}` })}
                </Field>
                <Field label={intl.formatMessage({ id: "board.window.goalTokens" })}>
                  {task.target.tokenBudget === null
                    ? String(task.target.tokensUsed)
                    : `${task.target.tokensUsed} / ${task.target.tokenBudget}`}
                </Field>
              </>
            ) : null}
          </dl>
        </section>

        <section aria-labelledby="board-task-sessions">
          <h3 id="board-task-sessions" className="text-sm font-medium text-foreground">
            {intl.formatMessage({ id: "board.window.sessions" })}
          </h3>
          <ul className="mt-1 flex flex-col gap-1">
            {[task, ...childSessions].map((session) => (
              <li key={session.taskId} className="flex flex-col gap-1">
                <span className="flex items-center justify-between gap-3">
                  <span className="min-w-0 truncate text-sm text-foreground">
                    {session.taskId === task.taskId
                      ? intl.formatMessage({ id: "board.window.thisSession" })
                      : session.title || intl.formatMessage({ id: "board.card.untitled" })}
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    {isTaskListRowRunning(session) ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={
                          interruptingTaskIds.has(session.taskId) ||
                          interruptedTaskIds.has(session.taskId)
                        }
                        onClick={() => void handleInterrupt(session)}
                        data-testid={`board-task-interrupt-${session.taskId}`}
                      >
                        {interruptedTaskIds.has(session.taskId)
                          ? intl.formatMessage({ id: "board.window.interrupted" })
                          : interruptingTaskIds.has(session.taskId)
                            ? intl.formatMessage({ id: "board.window.interrupting" })
                            : intl.formatMessage({ id: "board.window.interrupt" })}
                      </Button>
                    ) : null}
                    <Button variant="ghost" size="sm" onClick={() => onOpenSession(session)}>
                      {intl.formatMessage({ id: "board.window.openSession" })}
                    </Button>
                  </span>
                </span>
                {interruptErrorTaskId === session.taskId ? (
                  <span className="text-xs text-destructive" role="alert">
                    {intl.formatMessage({ id: "board.window.interruptFailed" })}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
          <WindowSubagents task={task} />
        </section>

        <section aria-labelledby="board-task-timeline" data-testid="board-task-timeline">
          <h3 id="board-task-timeline" className="text-sm font-medium text-foreground">
            {intl.formatMessage({ id: "board.window.timeline" })}
          </h3>
          {timelineState.status === "loading" ? (
            <p className="mt-1 text-sm text-muted-foreground" aria-live="polite">
              {intl.formatMessage({ id: "board.timeline.loading" })}
            </p>
          ) : timelineState.status === "error" ? (
            <div className="mt-1 flex items-center justify-between gap-3" role="alert">
              <p className="text-sm text-muted-foreground">
                {intl.formatMessage({ id: "board.timeline.error" })}
              </p>
              <Button variant="ghost" size="sm" onClick={() => setTimelineRetryTick((n) => n + 1)}>
                {intl.formatMessage({ id: "board.issues.retry" })}
              </Button>
            </div>
          ) : timelineState.entries.length === 0 ? (
            <p className="mt-1 text-sm text-muted-foreground">
              {intl.formatMessage({ id: "board.timeline.empty" })}
            </p>
          ) : (
            <ol className="mt-1 flex max-h-64 flex-col gap-1.5 overflow-y-auto">
              {timelineState.entries.map((entry) => (
                <li key={entry.id} className="flex flex-col gap-0.5 text-sm">
                  <span className="flex items-baseline gap-2 text-xs text-muted-foreground">
                    <time dateTime={new Date(entry.at).toISOString()}>{formatTime(entry.at)}</time>
                    <span>{intl.formatMessage({ id: `board.timeline.${entry.role}` })}</span>
                    {entry.toolCount > 0 ? (
                      <span>
                        {intl.formatMessage(
                          { id: "board.timeline.tools" },
                          { count: entry.toolCount },
                        )}
                      </span>
                    ) : null}
                    {entry.interrupted ? (
                      <span>{intl.formatMessage({ id: "board.window.interrupted" })}</span>
                    ) : null}
                  </span>
                  {entry.text ? (
                    <span className="line-clamp-2 whitespace-pre-wrap text-foreground">
                      {entry.text}
                    </span>
                  ) : null}
                </li>
              ))}
            </ol>
          )}
        </section>

        <section aria-labelledby="board-task-issues" data-testid="board-task-issues">
          <h3 id="board-task-issues" className="text-sm font-medium text-foreground">
            {intl.formatMessage({ id: "board.window.issues" })}
          </h3>
          <LinkedIssuesSection task={task} />
          <div className="mt-2 text-sm text-muted-foreground" aria-live="polite">
            {issues.status === "not-connected" ? (
              <p>{intl.formatMessage({ id: "board.issues.notConnected" })}</p>
            ) : issues.status === "not-configured" ? (
              <div className="flex flex-col gap-2">
                <p>
                  {intl.formatMessage(
                    { id: "board.issues.notConfigured" },
                    {
                      tracker: intl.formatMessage({ id: `board.issues.source.${issues.tracker}` }),
                    },
                  )}
                </p>
                <TrackerTokenForm tracker={issues.tracker} onSaved={retry} />
              </div>
            ) : issues.status === "loading" ? (
              <p>{intl.formatMessage({ id: "board.issues.loading" })}</p>
            ) : issues.status === "error" ? (
              <div className="flex items-center justify-between gap-3">
                <p>{intl.formatMessage({ id: "board.issues.error" })}</p>
                <Button variant="ghost" size="sm" onClick={retry}>
                  {intl.formatMessage({ id: "board.issues.retry" })}
                </Button>
              </div>
            ) : issues.issues.length === 0 ? (
              <p>{intl.formatMessage({ id: "board.issues.empty" })}</p>
            ) : (
              <div className="flex flex-col gap-2">
                <div data-testid="board-issue-phases">
                  <h4 className="text-xs font-medium text-muted-foreground">
                    {intl.formatMessage({ id: "board.issues.groupedTitle" })}
                  </h4>
                  <ul className="flex flex-col gap-0.5">
                    {groupTaskIssuesByState(issues.issues).map((group) => (
                      <li key={group.state} className="text-xs text-muted-foreground">
                        <span className="text-foreground">
                          {group.state === ""
                            ? intl.formatMessage({ id: "board.issues.state.none" })
                            : group.state}
                        </span>
                        {": "}
                        {group.issues.map((issue) => issue.identifier).join(", ")}
                      </li>
                    ))}
                  </ul>
                </div>
                <IssueTree nodes={buildTaskIssueTree(issues.issues)} />
              </div>
            )}
          </div>
          {task.linkedIssues?.length ? (
            <div className="mt-2">
              <LinearMoveControl
                // 按任务+workspace 定键：切换任务时草稿在挂载时即按新任务同步初始化，
                // 不出现「新任务的窗口渲染着旧任务草稿」的中间帧（F-2）。
                key={`${task.taskId}\0${linearColumnStateScopeKey(task.workspacePath, task.workspaceIdentity)}`}
                task={task}
                onMoved={retry}
                columnStateOverrides={columnOverrides}
                invalidColumnStateOverrides={invalidColumnOverrides}
                onSaveColumnStateOverrides={saveColumnOverrides}
              />
            </div>
          ) : null}
        </section>
      </DialogContent>
    </Dialog>
  );
}
