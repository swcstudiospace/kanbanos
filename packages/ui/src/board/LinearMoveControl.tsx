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
  // 可信映射与编辑追踪一律用 state：渲染期（adjustment）只调用 setState，
  // 绝不在渲染中写 ref；move() 直接读 trustedOverrides state，与渲染展示同源（F-8）。
  // 落盘映射经 normalize 后在挂载时即可信依据（跨列冲突由 plan 拒绝），
  // 未保存草稿只进 mappingDraft、不进 trustedOverrides（F-6）。
  const [dirty, setDirty] = useState(false);
  const [editedColumns, setEditedColumns] = useState<ReadonlySet<string>>(new Set());
  const [trustedOverrides, setTrustedOverrides] = useState<LinearColumnStateOverrides>(() =>
    initialTrustedOverrides(columnStateOverrides),
  );
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    setTrustedOverrides(initialTrustedOverrides(columnStateOverrides));
    setEditedColumns(new Set());
    setDirty(false);
    setMappingDraft({ ...normalizeLinearColumnStateOverrides(columnStateOverrides ?? {}) });
    setMappingSaved(false);
    setMappingSaveFailed(false);
    setFeedback(null);
  }
  const applyTrustedOverrides = (next: LinearColumnStateOverrides) => {
    setTrustedOverrides(next);
  };

  useEffect(() => {
    const scopeChanged = scopeRef.current !== scopeKey;
    const externalChanged = serializedRef.current !== serializedProp;
    if (!scopeChanged && !externalChanged) return;
    scopeRef.current = scopeKey;
    serializedRef.current = serializedProp;
    // 外部 prop 变化后采纳其规范化落盘值为可信值；脏草稿保留、不进 trusted（F-6）。
    applyTrustedOverrides(
      trustedOverridesAfterExternalChange({
        scopeChanged,
        dirty,
        persisted: columnStateOverrides,
        currentTrusted: trustedOverrides,
      }),
    );
    const nextEdited = editedColumnsAfterExternalChange({
      scopeChanged,
      dirty,
      editedColumns,
    });
    if (scopeChanged || !dirty) {
      setEditedColumns(nextEdited);
      setDirty(false);
      setMappingDraft({ ...normalizeLinearColumnStateOverrides(columnStateOverrides ?? {}) });
      setMappingSaved(false);
      setMappingSaveFailed(false);
    } else {
      setMappingSaved(false);
    }
    // dirty/trustedOverrides/editedColumns are read via closure above: they
    // must be deps (F-4) so an external change coinciding with an edit never
    // acts on a stale snapshot. The scopeRef/serializedRef guard makes the
    // extra runs no-ops once refs are synced.
  }, [scopeKey, serializedProp, columnStateOverrides, dirty, trustedOverrides, editedColumns]);

  const saveMapping = () => {
    if (!onSaveColumnStateOverrides) return;
    // 落盘写「编辑列合并先前可信基底」：先前可信基底即已持久化映射，故无编辑
    // 保存只会原样保留它，不再误删 workspace 键（F-6）。
    const next = persistedOverridesAfterSave(mappingDraft, editedColumns, trustedOverrides);
    if (!onSaveColumnStateOverrides(next)) {
      setMappingSaved(false);
      setMappingSaveFailed(true);
      return;
    }
    setDirty(false);
    // F-5: base ref/trust/draft on the normalized persisted value (the same
    // normalization the parent applies), not the pre-normalization `next`,
    // so a parent-normalized prop cannot later differ and discard this trust.
    const persisted = normalizeLinearColumnStateOverrides(next);
    serializedRef.current = serializeLinearColumnStateOverrides(persisted);
    setEditedColumns(new Set());
    // 落盘值即本次保存后唯一可信值；草稿同步收敛到它，未编辑种子条目不再残留。
    applyTrustedOverrides(persisted);
    setMappingDraft({ ...persisted });
    setMappingSaveFailed(false);
    setMappingSaved(true);
  };

  const move = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      // 移动只用已保存的映射：未保存的草稿必须先按 Enter 或点「保存映射」确认，
      // 避免半截输入或误触 Enter 就带着未确认的本地覆盖发出真实移动。
      // 用 trustedOverrides state（挂载即含已持久化映射、保存后即新落盘值），
      // 不用可能还没回流的 prop，这样「刚点保存就移动」也会应用刚存下的映射（F-6/F-8）。
      const result = await attemptLinearColumnMove({
        task,
        column,
        columnStateOverrides: trustedOverrides,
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
                    // 输入框内按 Enter 只确认/保存映射，绝不冒泡成表单提交触发移动；
                    // IME 组词中的 Enter 只确认候选，不保存（F-7）。组词 Enter 同样
                    // 必须 preventDefault，否则浏览器会把这次 Enter 变成表单提交、
                    // 直接触发真实移动（F-1）。
                    // 仅真正的 Enter（包括 IME 组词中的 Enter）才拦截；keyCode 229
                    // 也出现在组词期的其他按键上，拦截它会阻断组词输入（F-8）。
                    const isEnterLike = event.key === "Enter";
                    if (
                      !isEnterLike ||
                      !shouldSaveMappingOnKey(event.key, {
                        isComposing: event.nativeEvent.isComposing,
                        keyCode: event.nativeEvent.keyCode,
                      })
                    ) {
                      if (isEnterLike) event.preventDefault();
                      return;
                    }
                    event.preventDefault();
                    saveMapping();
                  }}
                  onChange={(event) => {
                    setDirty(true);
                    setEditedColumns((prev) => new Set(prev).add(option));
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
