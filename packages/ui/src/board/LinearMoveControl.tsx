import { useEffect, useRef, useState } from "react";
import {
  LINEAR_COLUMN_STATE,
  normalizeLinearColumnStateOverrides,
  planLinearColumnMove,
  type BoardColumnId,
  type KanbanOSTaskMeta,
  type LinearColumnStateOverrides,
} from "@kanbanos/shared";
import { Button } from "@/components/ui/button.js";
import { useCredentials } from "@/hooks/useCredentials.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { COLUMN_LABEL_ID } from "@/board/columnLabels.js";
import { attemptLinearColumnMove } from "@/board/linearIssueMove.js";
import {
  editedColumnsAfterExternalChange,
  initialTrustedOverrides,
  persistedOverridesAfterSave,
  serializeLinearColumnStateOverrides,
  shouldSaveMappingOnKey,
  trustedOverridesAfterExternalChange,
} from "@/board/linearMoveTrust.js";
import { linearColumnStateScopeKey } from "@/board/linearColumnStatePreference.js";
import { TRACKER_CREDENTIALS } from "@/board/trackers.js";

const MOVABLE_COLUMNS: readonly Exclude<BoardColumnId, "unclassified">[] = [
  "backlog",
  "running",
  "blocked",
  "done",
  "failed",
];

/**
 * 看板列移动意图：把任务关联的 Linear Issue 移到目标列对应的 workflow 状态。
 * 非法移动（无 Linear 关联、列无映射、团队没有对应状态）不写任何东西并显示原因。
 */
export function LinearMoveControl({
  task,
  onMoved,
  columnStateOverrides,
  onSaveColumnStateOverrides,
}: {
  task: KanbanOSTaskMeta;
  onMoved: () => void;
  columnStateOverrides?: LinearColumnStateOverrides;
  onSaveColumnStateOverrides?: (overrides: LinearColumnStateOverrides) => boolean;
}) {
  const { intl } = useKanbanOSIntl();
  const { load } = useCredentials();
  const [column, setColumn] = useState<BoardColumnId>("done");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; messageId: string } | null>(null);
  const [mappingDraft, setMappingDraft] = useState<Readonly<Record<string, string>>>(() => ({
    ...normalizeLinearColumnStateOverrides(columnStateOverrides ?? {}),
  }));
  const [mappingSaved, setMappingSaved] = useState(false);
  const [mappingSaveFailed, setMappingSaveFailed] = useState(false);
  // 草稿按任务+workspace 定键；serialized 比较避免父组件换新对象引用就冲掉未保存输入。
  const scopeKey = `${task.taskId}\0${linearColumnStateScopeKey(task.workspacePath, task.workspaceIdentity)}`;
  const serializedProp = serializeLinearColumnStateOverrides(columnStateOverrides);
  const scopeRef = useRef(scopeKey);
  const serializedRef = useRef(serializedProp);
  const dirtyRef = useRef(false);
  // 移动只用「本窗口内逐列编辑并成功保存」过的映射：prop 源自 localStorage（TaskWindow 读取），
  // 可被共享画像/扩展等污染（如 done='Duplicate' 这类非默认状态名，plan 的跨列名
  // fail-safe 拦不住），故 prop 只进草稿供查看、绝不直接信任为移动依据——与 BoardPage
  // 对静默拖放 withholding 覆盖同理。用户在窗口内编辑某列并点「保存映射」成功后，
  // 仅该列的规范化覆盖成为可信来源（同时更新 ref 供 move() 与 state 供渲染展示目标状态）。
  const savedOverridesRef = useRef<LinearColumnStateOverrides>(
    initialTrustedOverrides(columnStateOverrides),
  );
  const editedColumnsRef = useRef<Set<string>>(new Set());
  const [trustedOverrides, setTrustedOverrides] = useState<LinearColumnStateOverrides>(() =>
    initialTrustedOverrides(columnStateOverrides),
  );
  // scope 变化在渲染期重置（React adjustment 模式，重置在 commit 前完成）：
  // 不靠 key 也无 stale frame，旧任务的草稿/可信映射不会被新任务的一帧沿用（F-1）。
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    const nextTrusted = initialTrustedOverrides(columnStateOverrides);
    setTrustedOverrides(nextTrusted);
    savedOverridesRef.current = nextTrusted;
    editedColumnsRef.current = new Set();
    dirtyRef.current = false;
    setMappingDraft({ ...normalizeLinearColumnStateOverrides(columnStateOverrides ?? {}) });
    setMappingSaved(false);
    setMappingSaveFailed(false);
    setFeedback(null);
  } else {
    // 展示（trustedOverrides state）与执行（move 读 ref）同源于每次渲染的同一快照（F-7）。
    savedOverridesRef.current = trustedOverrides;
  }
  const applyTrustedOverrides = (next: LinearColumnStateOverrides) => {
    savedOverridesRef.current = next;
    setTrustedOverrides(next);
  };

  useEffect(() => {
    const scopeChanged = scopeRef.current !== scopeKey;
    const externalChanged = serializedRef.current !== serializedProp;
    if (!scopeChanged && !externalChanged) return;
    scopeRef.current = scopeKey;
    serializedRef.current = serializedProp;
    // 外部 prop 变化不采纳为可信依据（同 scope 保留当前可信值，换 scope 重置为空）。
    applyTrustedOverrides(
      trustedOverridesAfterExternalChange({
        scopeChanged,
        dirty: dirtyRef.current,
        persisted: columnStateOverrides,
        currentTrusted: savedOverridesRef.current,
      }),
    );
    editedColumnsRef.current = editedColumnsAfterExternalChange({
      scopeChanged,
      dirty: dirtyRef.current,
      editedColumns: editedColumnsRef.current,
    });
    if (scopeChanged || !dirtyRef.current) {
      dirtyRef.current = false;
      setMappingDraft({ ...normalizeLinearColumnStateOverrides(columnStateOverrides ?? {}) });
      setMappingSaved(false);
      setMappingSaveFailed(false);
    } else {
      setMappingSaved(false);
    }
  }, [scopeKey, serializedProp, columnStateOverrides]);

  const saveMapping = () => {
    if (!onSaveColumnStateOverrides) return;
    // 落盘只写「编辑列合并先前可信基底」：未编辑的种子条目（可能被污染）随本次
    // 保存一并从 localStorage 丢弃，不得把整个草稿写回重新确认（F-7）。
    const next = persistedOverridesAfterSave(
      mappingDraft,
      editedColumnsRef.current,
      savedOverridesRef.current,
    );
    if (!onSaveColumnStateOverrides(next)) {
      setMappingSaved(false);
      setMappingSaveFailed(true);
      return;
    }
    dirtyRef.current = false;
    serializedRef.current = serializeLinearColumnStateOverrides(next);
    editedColumnsRef.current = new Set();
    // 落盘值即本次保存后唯一可信值；草稿同步收敛到它，未编辑种子条目不再残留。
    applyTrustedOverrides(next);
    setMappingDraft({ ...next });
    setMappingSaveFailed(false);
    setMappingSaved(true);
  };

  const move = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      // 移动只用已保存的映射：未保存的草稿必须先按 Enter 或点「保存映射」确认，
      // 避免半截输入或误触 Enter 就带着未确认的本地覆盖发出真实移动。
      // 用最近一次成功保存的规范化覆盖（savedOverridesRef），不用可能还没回流的 prop，
      // 这样「刚点保存就移动」也会应用刚存下的映射（F-1）。
      const result = await attemptLinearColumnMove({
        task,
        column,
        columnStateOverrides: savedOverridesRef.current,
        getToken: () => load(TRACKER_CREDENTIALS.linear),
      });
      setFeedback(result);
      if (result.ok) onMoved();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="flex flex-wrap items-end gap-2"
      data-testid="board-linear-move"
      onSubmit={(event) => {
        event.preventDefault();
        void move();
      }}
    >
      <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted-foreground">
        {intl.formatMessage({ id: "board.move.label" })}
        <select
          value={column}
          disabled={busy}
          onChange={(event) => setColumn(event.target.value as BoardColumnId)}
          className="h-8 rounded-md border border-border bg-surface px-2 text-sm text-foreground"
          data-testid="board-linear-move-column"
        >
          {MOVABLE_COLUMNS.map((option) => (
            <option key={option} value={option}>
              {intl.formatMessage({ id: COLUMN_LABEL_ID[option] })}
            </option>
          ))}
        </select>
      </label>
      <Button type="submit" variant="outline" size="sm" disabled={busy}>
        {intl.formatMessage({ id: "board.move.button" })}
      </Button>
      {(() => {
        const plan = planLinearColumnMove(column, task.linkedIssues ?? [], trustedOverrides);
        return plan.ok ? (
          <span className="text-xs text-muted-foreground" data-testid="board-linear-move-target">
            {intl.formatMessage({ id: "board.move.targetState" }, { state: plan.targetState })}
          </span>
        ) : null;
      })()}
      {feedback ? (
        <p
          role={feedback.ok ? "status" : "alert"}
          className={`w-full text-xs ${feedback.ok ? "text-muted-foreground" : "text-destructive"}`}
        >
          {intl.formatMessage({ id: feedback.messageId })}
        </p>
      ) : null}
      {onSaveColumnStateOverrides ? (
        <div className="flex w-full flex-col gap-1.5" data-testid="board-linear-mapping">
          <span className="text-xs font-medium text-foreground">
            {intl.formatMessage({ id: "board.mapping.title" })}
          </span>
          <span className="text-xs text-muted-foreground">
            {intl.formatMessage({ id: "board.mapping.hint" })}
          </span>
          <div className="flex flex-wrap gap-2">
            {MOVABLE_COLUMNS.map((option) => (
              <label
                key={option}
                className="flex min-w-28 flex-1 flex-col gap-1 text-xs text-muted-foreground"
              >
                {intl.formatMessage({ id: COLUMN_LABEL_ID[option] })}
                <input
                  type="text"
                  value={mappingDraft[option] ?? ""}
                  placeholder={LINEAR_COLUMN_STATE[option]}
                  onKeyDown={(event) => {
                    // 输入框内按 Enter 只确认/保存映射，绝不冒泡成表单提交触发移动。
                    if (!shouldSaveMappingOnKey(event.key)) return;
                    event.preventDefault();
                    saveMapping();
                  }}
                  onChange={(event) => {
                    dirtyRef.current = true;
                    editedColumnsRef.current.add(option);
                    setMappingSaved(false);
                    setMappingSaveFailed(false);
                    setMappingDraft((current) => ({
                      ...current,
                      [option]: event.target.value,
                    }));
                  }}
                  className="h-8 rounded-md border border-border bg-surface px-2 text-sm text-foreground"
                  data-testid={`board-linear-mapping-${option}`}
                />
              </label>
            ))}
          </div>
          <span className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={saveMapping}
              data-testid="board-linear-mapping-save"
            >
              {intl.formatMessage({ id: "board.mapping.save" })}
            </Button>
            {mappingSaved ? (
              <span role="status" className="text-xs text-muted-foreground">
                {intl.formatMessage({ id: "board.mapping.saved" })}
              </span>
            ) : null}
            {mappingSaveFailed ? (
              <span role="alert" className="text-xs text-destructive">
                {intl.formatMessage({ id: "board.mapping.saveFailed" })}
              </span>
            ) : null}
          </span>
        </div>
      ) : null}
    </form>
  );
}
