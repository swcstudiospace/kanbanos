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
  const scopeKey = `${task.taskId}\0${task.workspacePath}\0${task.workspaceIdentity ?? ""}`;
  const serializedProp = JSON.stringify(
    normalizeLinearColumnStateOverrides(columnStateOverrides ?? {}),
  );
  const scopeRef = useRef(scopeKey);
  const serializedRef = useRef(serializedProp);
  const dirtyRef = useRef(false);
  // 移动只用「本窗口内成功保存」过的映射：prop 源自 localStorage（TaskWindow 读取），
  // 可被共享画像/扩展等污染（如 done='Duplicate' 这类非默认状态名，plan 的跨列名
  // fail-safe 拦不住），故 prop 只进草稿供查看、绝不直接信任为移动依据——与 BoardPage
  // 对静默拖放 withholding 覆盖同理。用户在窗口内显式点「保存映射」成功后，其规范化
  // 覆盖才成为可信来源（同时更新 ref 供 move() 与 state 供渲染展示目标状态，F-1）。
  const savedOverridesRef = useRef<LinearColumnStateOverrides>({});
  // 本窗口内真正被改过的列才可在保存时成为可信覆盖：草稿预填的 localStorage 值
  // 未经手绝不因一次无关字段的保存而被信任（F-3）。
  const editedColumnsRef = useRef<Set<string>>(new Set());
  const [trustedOverrides, setTrustedOverrides] = useState<LinearColumnStateOverrides>({});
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
    // 外部/新任务带来的 prop 只是待查看草稿，不是可信移动依据：清空可信覆盖回默认（F-1）。
    applyTrustedOverrides({});
    editedColumnsRef.current = new Set();
    if (scopeChanged || !dirtyRef.current) {
      dirtyRef.current = false;
      setMappingDraft({ ...normalizeLinearColumnStateOverrides(columnStateOverrides ?? {}) });
      setMappingSaved(false);
      setMappingSaveFailed(false);
    } else {
      setMappingSaved(false);
    }
  }, [scopeKey, serializedProp, columnStateOverrides]);

  const overridesFromDraft = (
    draft: Readonly<Record<string, string>>,
  ): LinearColumnStateOverrides => {
    const next: Record<string, string> = {};
    for (const column of MOVABLE_COLUMNS) {
      const value = (draft[column] ?? "").trim();
      // 与默认名仅大小写不同（如 'done' vs 'Done'）也视为未改：留空的语义就是用默认，
      // 不把大小写变体当作冗余覆盖落盘（F-5，比较与 plan 的大小写不敏感口径一致）。
      if (
        value !== "" &&
        value.toLocaleLowerCase() !== LINEAR_COLUMN_STATE[column].toLocaleLowerCase()
      )
        next[column] = value;
    }
    return normalizeLinearColumnStateOverrides(next);
  };

  const saveMapping = () => {
    if (!onSaveColumnStateOverrides) return;
    const next = overridesFromDraft(mappingDraft);
    if (!onSaveColumnStateOverrides(next)) {
      setMappingSaved(false);
      setMappingSaveFailed(true);
      return;
    }
    dirtyRef.current = false;
    serializedRef.current = JSON.stringify(next);
    // 持久化仍存整份草稿，但可信覆盖只收本窗口改过的列（并入此前已确认的）：
    // 未经手改动的预填值绝不因这次保存被信任去驱动真实移动（F-3）。
    const trustedNext: LinearColumnStateOverrides = { ...savedOverridesRef.current };
    for (const edited of editedColumnsRef.current) {
      const editedColumn = edited as Exclude<BoardColumnId, "unclassified">;
      if (next[editedColumn] !== undefined) trustedNext[editedColumn] = next[editedColumn];
      else delete trustedNext[editedColumn];
    }
    editedColumnsRef.current = new Set();
    applyTrustedOverrides(normalizeLinearColumnStateOverrides(trustedNext));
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
                    if (event.key !== "Enter") return;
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
