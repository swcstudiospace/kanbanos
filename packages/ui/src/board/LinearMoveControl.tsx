import { useState } from "react";
import type { BoardColumnId, KanbanOSTaskMeta } from "@kanbanos/shared";
import { Button } from "@/components/ui/button.js";
import { useCredentials } from "@/hooks/useCredentials.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { COLUMN_LABEL_ID } from "@/board/columnLabels.js";
import { moveLinkedLinearIssues } from "@/board/linearIssueMove.js";
import { TRACKER_CREDENTIALS, TrackerNotConfiguredError } from "@/board/trackers.js";

const MOVABLE_COLUMNS: readonly BoardColumnId[] = [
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
}: {
  task: KanbanOSTaskMeta;
  onMoved: () => void;
}) {
  const { intl } = useKanbanOSIntl();
  const { load } = useCredentials();
  const [column, setColumn] = useState<BoardColumnId>("done");
  const [busy, setBusy] = useState(false);
  const [messageId, setMessageId] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const move = async () => {
    setBusy(true);
    setMessageId(null);
    setFailed(false);
    try {
      const result = await moveLinkedLinearIssues({
        column,
        linkedIssues: task.linkedIssues,
        getToken: () => load(TRACKER_CREDENTIALS.linear),
      });
      if (result.status === "moved") {
        setMessageId("board.move.moved");
        onMoved();
      } else {
        setMessageId(`board.move.illegal.${result.reason}`);
        setFailed(true);
      }
    } catch (error) {
      logger.warn("[task-window] 移动关联 Linear Issue 失败", { error: String(error) });
      setMessageId(
        error instanceof TrackerNotConfiguredError
          ? "board.move.notConfigured"
          : "board.move.failed",
      );
      setFailed(true);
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
      {messageId ? (
        <p
          role={failed ? "alert" : "status"}
          className={`w-full text-xs ${failed ? "text-destructive" : "text-muted-foreground"}`}
        >
          {intl.formatMessage({ id: messageId })}
        </p>
      ) : null}
    </form>
  );
}
