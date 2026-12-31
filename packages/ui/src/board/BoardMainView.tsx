import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { adjacentBoardColumn, type KanbanOSTaskMeta } from "@kanbanos/shared";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { useSharedNow } from "@/hooks/useSharedNow.js";
import {
  buildBoardView,
  taskLastAssistantPreview,
  taskStatusMessageId,
} from "@/board/boardModel.js";
import { buildWorkspaceSessionKey } from "@/lib/remoteWorkspaceHistory.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { getTaskListRowActivity } from "@/v4/taskListRowActivity.js";
import type { BoardColumnId } from "@kanbanos/shared";
import { COLUMN_CONTINUUM_PHASE, COLUMN_LABEL_ID } from "@/board/columnLabels.js";
import { ContinuumPhaseMark } from "@/components/continuum/ContinuumPhaseMark.js";
import { CardSubagents, TaskWindow } from "@/board/TaskWindow.js";
import { linearColumnStateScopeKey } from "@/board/linearColumnStatePreference.js";

/** 陈旧标记随时间推进：一分钟一次足够，卡片本身只在任务变化时重渲染。 */
const NOW_TICK_MS = 60_000;
const NO_TASKS: readonly KanbanOSTaskMeta[] = [];

export interface BoardMainViewProps {
  /** null = 任务尚在加载。 */
  readonly tasks: readonly KanbanOSTaskMeta[] | null;
  readonly activeTaskId?: string | null;
  readonly onOpenTask: (task: KanbanOSTaskMeta) => void;
  /** 把卡片拖到列的移动意图；返回结果提示（成功/非法移动/失败）。缺席时卡片不可拖拽移动。 */
  readonly onMoveTask?: (
    task: KanbanOSTaskMeta,
    column: BoardColumnId,
  ) => Promise<{
    readonly ok: boolean;
    readonly messageId: string;
    readonly cancelled?: boolean;
    readonly partial?: boolean;
  }>;
}

function useNowMs(): number {
  return useSharedNow(NOW_TICK_MS);
}

/**
 * 看板主视图：列由 CLI 的会话状态推导（Failed > Blocked > Running > Done > Backlog），
 * 一张卡片对应一个会话（任务）。点击卡片打开该会话。窄屏下列横向滚动并吸附。
 */
export const BoardMainView = memo(function BoardMainView({
  tasks: loadedTasks,
  activeTaskId,
  onOpenTask,
  onMoveTask,
}: BoardMainViewProps) {
  const tasks = loadedTasks ?? NO_TASKS;
  const { intl, locale } = useKanbanOSIntl();
  const nowMs = useNowMs();
  // 连接事实来自远程 workspace 的 overlay（断连/重连中）：只叠加标记，不改列。
  const connectionOverlays = useRemoteWorkspaceSessionStore(
    (state) => state.connectionOverlayByWorkspaceKey,
  );
  const disconnectedIds = useMemo(
    () =>
      new Set(
        tasks
          .filter((task) => connectionOverlays[buildWorkspaceSessionKey(task)] !== undefined)
          .map((task) => task.taskId),
      ),
    [tasks, connectionOverlays],
  );
  const view = useMemo(
    () => buildBoardView(tasks, nowMs, disconnectedIds),
    [tasks, nowMs, disconnectedIds],
  );
  // 「哪些会话在做这个任务」：forkedFromTaskId 指向本任务的分支会话数。
  // 子代理会话不在任务索引里（辅助会话），由 CardSubagents 单独读取。
  const childCountByParent = useMemo(() => {
    const counts = new Map<string, number>();
    for (const task of tasks) {
      if (task.forkedFromTaskId === undefined) continue;
      counts.set(task.forkedFromTaskId, (counts.get(task.forkedFromTaskId) ?? 0) + 1);
    }
    return counts;
  }, [tasks]);
  // 窄屏（< md）一次只显示一列，由切换器选择；md 以上所有列并排。
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [mobileColumn, setMobileColumn] = useState<BoardColumnId>("running");
  const [dragTaskId, setDragTaskId] = useState<string | null>(null);
  const [dragOverColumn, setDragOverColumn] = useState<BoardColumnId | null>(null);
  const [moveFeedback, setMoveFeedback] = useState<{ ok: boolean; messageId: string } | null>(null);
  // F-3 (review round 2): ok AND partial both landed writes — bump the
  // TaskWindow key so its issue list refetches instead of staying stale.
  // BoardPage forwards partial unchanged (attemptLinearColumnMove), so
  // this is the drag/keyboard path's refresh for partial writes.
  const [issueRefreshTick, setIssueRefreshTick] = useState(0);
  // 同一时刻只允许一个移动请求在途（不限任务）：拖拽/键盘路径绕过
  // LinearMoveControl 的 scope guard，若按任务放行，两个不同任务的移动会
  // 用同一用户 token 并发发出。generation 只让最新一次移动的结算写反馈，
  // 陈旧结算不得清掉/覆盖新移动的反馈。
  const moveInFlightRef = useRef<number | null>(null);
  // F-5: generation whose settle handler has already queued its real
  // feedback (incl. cancelled→null) but whose finally has not freed the
  // slot yet. A second attempt in that window must not overwrite the
  // just-settled message with the phantom inFlight message.
  const moveSettledRef = useRef<number | null>(null);
  // F-4: generation that owns the visible inFlight phantom (if any), so a
  // cancelled settle / old finally never leaves or clears another move's phantom.
  const movePhantomGenerationRef = useRef<number | null>(null);
  const moveGenerationRef = useRef(0);
  // Mounted guard (mirrors LinearMoveControl): a move queued before
  // unmount must not issue its Linear mutation from the finally drain,
  // and a late settle must not update feedback/refresh on the dead
  // instance. Pending moves are dropped on unmount.
  const isMountedRef = useRef(true);
  // F-3: latest onMoveTask/tasks for the finally drain — moveCard below is
  // stable (no onMoveTask dep), so a queued move drained after the prop
  // changed invokes the current callback with the freshest task snapshot
  // (by taskId) instead of the closure captured when the first move began.
  const onMoveTaskRef = useRef(onMoveTask);
  const tasksRef = useRef(tasks);
  // F-8: only bump refresh tick when the moved task is the open one.
  const selectedTaskIdRef = useRef(selectedTaskId);
  // F-8 (review): sync latest refs after commit, not during render — a
  // discarded/concurrent render must not leak its props into the drain.
  useEffect(() => {
    onMoveTaskRef.current = onMoveTask;
    tasksRef.current = tasks;
    selectedTaskIdRef.current = selectedTaskId;
  });
  // Moves for a different task arriving while one is in flight are queued
  // (latest per task) and drained on settle, not dropped.
  const pendingMovesRef = useRef(
    new Map<string, { task: KanbanOSTaskMeta; column: BoardColumnId }>(),
  );
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      pendingMovesRef.current.clear();
    };
  }, []);
  const moveCard = useCallback(
    (task: KanbanOSTaskMeta, column: BoardColumnId, preserveFeedback = false) => {
      if (!isMountedRef.current) return;
      const latestOnMoveTask = onMoveTaskRef.current;
      if (latestOnMoveTask === undefined) return;
      if (moveInFlightRef.current !== null) {
        pendingMovesRef.current.set(task.taskId, { task, column });
        // F-6: do NOT bump the generation — that would make the in-flight
        // move's settle discard its real result (incl. failures/partial)
        // with no feedback. Show inFlight now; the original settle still
        // overwrites it with its real outcome (its finally only clears a
        // still-phantom inFlight message when freeing the slot).
        // F-5: unless that move already settled (its feedback is queued
        // but unpainted and the slot not yet freed) — then preserve it.
        if (moveSettledRef.current !== moveInFlightRef.current) {
          movePhantomGenerationRef.current = moveInFlightRef.current;
          setMoveFeedback({ ok: false, messageId: "board.move.inFlight" });
        }
        return;
      }
      const generation = ++moveGenerationRef.current;
      moveInFlightRef.current = generation;
      moveSettledRef.current = null;
      // F-2: a drained move must not erase the just-settled (esp. failed)
      // feedback of the previous move in the same tick.
      if (!preserveFeedback) setMoveFeedback(null);
      let settledFeedback: { ok: boolean; messageId: string } | null = null;
      // 用 Promise 链包住调用：同步抛错也转成拒绝，不会把任务留在在途集合里。
      void Promise.resolve()
        .then(() => latestOnMoveTask(task, column))
        .then(
          (result) => {
            if (generation !== moveGenerationRef.current || !isMountedRef.current) return;
            // F-5: mark settled before queueing feedback, so a second
            // attempt racing this settle cannot overwrite it (above).
            moveSettledRef.current = generation;
            if (movePhantomGenerationRef.current === generation)
              movePhantomGenerationRef.current = null;
            // cancelled（零写入）静默清反馈；partial（部分写入）必须展示。
            settledFeedback = result.cancelled ? null : result;
            setMoveFeedback(result.cancelled ? null : result);
            if ((result.ok || result.partial) && selectedTaskIdRef.current === task.taskId)
              setIssueRefreshTick((tick) => tick + 1);
          },
          () => {
            if (generation !== moveGenerationRef.current || !isMountedRef.current) return;
            moveSettledRef.current = generation;
            if (movePhantomGenerationRef.current === generation)
              movePhantomGenerationRef.current = null;
            settledFeedback = { ok: false, messageId: "board.move.failed" };
            setMoveFeedback(settledFeedback);
          },
        )
        .finally(() => {
          // Capture BEFORE nulling any ref (and before touching feedback):
          // phase ownership + currency must be read from the pre-finally
          // state, otherwise the phantom check below can never be true.
          const isCurrentGeneration = generation === moveGenerationRef.current;
          const ownsPhantom = movePhantomGenerationRef.current === generation;
          const ownsSlot = moveInFlightRef.current === generation;
          const isSettled = moveSettledRef.current === generation;
          if (ownsSlot) {
            moveInFlightRef.current = null;
            if (moveSettledRef.current === generation) moveSettledRef.current = null;
          }
          if (ownsPhantom) movePhantomGenerationRef.current = null;
          if (!isMountedRef.current) {
            pendingMovesRef.current.clear();
            return;
          }
          // F-1/F-2: only a still-current generation may clear its own
          // phantom. A stale settle (a newer move bumped the generation)
          // must not clear/strand the newer move's feedback; a phantom
          // owned by a newer generation is likewise untouched here.
          if (ownsSlot && isCurrentGeneration && ownsPhantom && !isSettled) {
            setMoveFeedback((prev) => (prev?.messageId === "board.move.inFlight" ? null : prev));
          }
          if (ownsSlot && pendingMovesRef.current.size > 0) {
            const next = pendingMovesRef.current.values().next().value;
            if (next) {
              pendingMovesRef.current.delete(next.task.taskId);
              // F-3: execute the queued column intent with the latest task
              // snapshot for that id (linkedIssues may have changed while
              // queued); this stable moveCard reads the latest onMoveTask.
              const freshTask =
                tasksRef.current.find((candidate) => candidate.taskId === next.task.taskId) ??
                next.task;
              moveCard(freshTask, next.column, settledFeedback !== null);
            }
          }
        });
    },
    [],
  );
  const visibleMobileColumn = view.columns.some((entry) => entry.column === mobileColumn)
    ? mobileColumn
    : (view.columns[0]?.column ?? "running");

  const selectedTask =
    selectedTaskId === null ? undefined : tasks.find((task) => task.taskId === selectedTaskId);

  if (loadedTasks === null) {
    return (
      <p
        role="status"
        className="px-6 py-10 text-center text-sm text-muted-foreground"
        data-testid="board-loading"
      >
        {intl.formatMessage({ id: "board.loading" })}
      </p>
    );
  }

  if (tasks.length === 0) {
    return (
      <p className="px-6 py-10 text-center text-sm text-muted-foreground" data-testid="board-empty">
        {intl.formatMessage({ id: "board.empty" })}
      </p>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="board-main-view">
      {moveFeedback ? (
        <p
          role={moveFeedback.ok ? "status" : "alert"}
          data-testid="board-move-feedback"
          className={`mx-4 mt-3 rounded-md border px-3 py-2 text-xs ${moveFeedback.ok ? "border-border text-muted-foreground" : "border-destructive text-destructive"}`}
        >
          {intl.formatMessage({ id: moveFeedback.messageId })}
        </p>
      ) : null}
      <div
        role="group"
        aria-label={intl.formatMessage({ id: "board.columnSwitcher" })}
        className="flex gap-1 overflow-x-auto px-4 pt-3 md:hidden"
      >
        {view.columns.map(({ column, tasks: columnTasks }) => (
          <button
            key={column}
            type="button"
            aria-pressed={column === visibleMobileColumn}
            onClick={() => setMobileColumn(column)}
            className={`shrink-0 rounded-full px-3 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none ${column === visibleMobileColumn ? "bg-selected text-foreground" : "text-muted-foreground hover:bg-hover"}`}
          >
            {intl.formatMessage({ id: COLUMN_LABEL_ID[column] })} {columnTasks.length}
          </button>
        ))}
      </div>
      {onMoveTask !== undefined ? (
        <p
          className="px-4 pt-2 text-xs text-muted-foreground"
          data-testid="board-keyboard-move-hint"
        >
          {intl.formatMessage({ id: "board.keyboardMove.hint" })}
        </p>
      ) : null}
      <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto p-4 md:p-6">
        {view.columns.map(({ column, tasks: columnTasks }) => {
          const headingId = `board-column-${column}`;
          const columnPhase = COLUMN_CONTINUUM_PHASE[column];
          return (
            <section
              key={column}
              aria-labelledby={headingId}
              data-testid={`board-column-${column}`}
              data-continuum-phase={columnPhase ?? undefined}
              onDragOver={(event) => {
                if (dragTaskId === null || onMoveTask === undefined) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                if (dragOverColumn !== column) setDragOverColumn(column);
              }}
              onDragLeave={() =>
                setDragOverColumn((current) => (current === column ? null : current))
              }
              onDrop={(event) => {
                event.preventDefault();
                const draggedId = event.dataTransfer.getData("text/plain") || dragTaskId;
                setDragTaskId(null);
                setDragOverColumn(null);
                if (draggedId === null || draggedId === "" || onMoveTask === undefined) return;
                const draggedTask = tasks.find((candidate) => candidate.taskId === draggedId);
                if (draggedTask === undefined) return;
                moveCard(draggedTask, column);
              }}
              className={`min-h-0 w-full shrink-0 flex-col rounded-xl border border-border bg-surface md:flex md:w-72 ${dragOverColumn === column ? "ring-2 ring-ring" : ""} ${column === visibleMobileColumn ? "flex" : "hidden"}`}
            >
              <h2
                id={headingId}
                className="flex items-center justify-between px-3 py-2 text-sm font-medium text-foreground"
              >
                <span className="flex items-center gap-2">
                  {columnPhase ? (
                    <ContinuumPhaseMark
                      phase={columnPhase}
                      label={intl.formatMessage({ id: `continuum.phase.${columnPhase}` })}
                    />
                  ) : null}
                  {intl.formatMessage({ id: COLUMN_LABEL_ID[column] })}
                </span>
                <span className="text-xs text-muted-foreground" aria-hidden="true">
                  {columnTasks.length}
                </span>
              </h2>
              <ul className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2">
                {columnTasks.length === 0 ? (
                  <li className="px-2 py-3 text-xs text-muted-foreground">
                    {intl.formatMessage({ id: "board.column.empty" })}
                  </li>
                ) : (
                  columnTasks.map((task) => {
                    const stale = view.staleTaskIds.has(task.taskId);
                    const preview = taskLastAssistantPreview(task);
                    const statusId = taskStatusMessageId(task, column);
                    const plan = getTaskListRowActivity(task)?.planProgress;
                    return (
                      <li
                        key={task.taskId}
                        // 长列的离屏卡片跳过布局与绘制，是看板的渲染虚拟化。
                        className="[contain-intrinsic-size:auto_72px] [content-visibility:auto]"
                      >
                        <button
                          type="button"
                          // 卡片自身可拖拽：从按钮起拖也能触发 DnD（HTML5 拖拽从 draggable 元素开始）。
                          draggable={onMoveTask !== undefined}
                          onDragStart={(event) => {
                            if (onMoveTask === undefined) return;
                            event.dataTransfer.setData("text/plain", task.taskId);
                            event.dataTransfer.effectAllowed = "move";
                            setDragTaskId(task.taskId);
                            setMoveFeedback(null);
                          }}
                          onDragEnd={() => {
                            setDragTaskId(null);
                            setDragOverColumn(null);
                          }}
                          onKeyDown={(event) => {
                            if (onMoveTask === undefined || !event.altKey) return;
                            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                            // 声称了 Alt+←/→ 手势就始终拦下默认动作（浏览器把 Alt+←/→ 当历史前进/后退），
                            // 即使已在端点、没有相邻列。
                            event.preventDefault();
                            if (event.repeat) return;
                            const target = adjacentBoardColumn(
                              view.columns.map((entry) => entry.column),
                              column,
                              event.key === "ArrowRight" ? "next" : "previous",
                            );
                            if (target === undefined) return;
                            moveCard(task, target);
                          }}
                          aria-keyshortcuts={
                            onMoveTask === undefined ? undefined : "Alt+ArrowLeft Alt+ArrowRight"
                          }
                          onClick={() => setSelectedTaskId(task.taskId)}
                          aria-current={task.taskId === activeTaskId ? "true" : undefined}
                          data-testid="board-card"
                          className={`flex w-full flex-col gap-1 rounded-xl border border-card-border p-3 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none ${task.taskId === activeTaskId ? "bg-card-selected" : "bg-card"}`}
                        >
                          <span className="line-clamp-2 text-sm text-foreground">
                            {task.title || intl.formatMessage({ id: "board.card.untitled" })}
                          </span>
                          {statusId ? (
                            <span
                              className="self-start rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground"
                              data-testid="board-card-status"
                            >
                              {intl.formatMessage({ id: statusId })}
                            </span>
                          ) : null}
                          {preview ? (
                            <span
                              className="line-clamp-2 text-xs text-muted-foreground"
                              data-testid="board-card-preview"
                            >
                              {preview}
                            </span>
                          ) : null}
                          {task.target ? (
                            <span
                              className="text-xs text-muted-foreground"
                              data-testid="board-card-goal"
                            >
                              {intl.formatMessage(
                                { id: "board.card.goal" },
                                {
                                  status: intl.formatMessage({
                                    id: `board.goal.status.${task.target.status}`,
                                  }),
                                },
                              )}
                              {task.target.tokenBudget === null
                                ? null
                                : ` · ${task.target.tokensUsed}/${task.target.tokenBudget}`}
                            </span>
                          ) : null}
                          {plan ? (
                            <span
                              className="text-xs text-muted-foreground"
                              data-testid="board-card-plan"
                            >
                              {intl.formatMessage(
                                { id: "board.card.plan" },
                                { done: plan.done, total: plan.total },
                              )}
                            </span>
                          ) : null}
                          {(childCountByParent.get(task.taskId) ?? 0) > 0 ? (
                            <span
                              className="text-xs text-muted-foreground"
                              data-testid="board-card-children"
                            >
                              {intl.formatMessage(
                                { id: "board.card.children" },
                                { count: childCountByParent.get(task.taskId) ?? 0 },
                              )}
                            </span>
                          ) : null}
                          <CardSubagents task={task} />
                          <span className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                            <time dateTime={new Date(task.updatedAt).toISOString()}>
                              {new Date(task.updatedAt).toLocaleString(locale, {
                                month: "short",
                                day: "numeric",
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                            </time>
                            {stale ? (
                              <span className="rounded border border-border px-1.5 py-0.5">
                                {intl.formatMessage({
                                  id: disconnectedIds.has(task.taskId)
                                    ? "board.card.disconnected"
                                    : "board.card.stale",
                                })}
                              </span>
                            ) : null}
                          </span>
                        </button>
                      </li>
                    );
                  })
                )}
              </ul>
            </section>
          );
        })}
      </div>
      {selectedTask ? (
        <TaskWindow
          // 按任务+workspace 定键：切换任务整体重挂载，窗口内派生状态（含列映射覆盖）
          // 不会带着上一任务的值先渲染一帧（F-2）。
          key={`${selectedTask.taskId}\0${linearColumnStateScopeKey(selectedTask.workspacePath, selectedTask.workspaceIdentity)}`}
          issueRefreshTick={issueRefreshTick}
          task={selectedTask}
          column={
            view.columns.find((entry) =>
              entry.tasks.some((candidate) => candidate.taskId === selectedTask.taskId),
            )?.column ?? "unclassified"
          }
          stale={view.staleTaskIds.has(selectedTask.taskId)}
          disconnected={disconnectedIds.has(selectedTask.taskId)}
          childSessions={tasks.filter(
            (candidate) => candidate.forkedFromTaskId === selectedTask.taskId,
          )}
          onClose={() => setSelectedTaskId(null)}
          onOpenSession={(session) => {
            setSelectedTaskId(null);
            onOpenTask(session);
          }}
        />
      ) : null}
    </div>
  );
});
