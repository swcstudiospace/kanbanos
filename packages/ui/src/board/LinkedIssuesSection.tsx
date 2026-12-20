import { useState } from "react";
import {
  parseLinkedIssueInput,
  type KanbanOSTaskLinkedIssue,
  type KanbanOSTaskMeta,
} from "@kanbanos/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useServices } from "@/hooks/useServices.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

/**
 * 任务窗口里的 Issue 关联：关联存在 task 上（owner 裁定），由 kickoff 或这里手动写入。
 * 只保存链接本身（source/id/identifier/url），不请求跟踪器、不写跟踪器。
 */
export function LinkedIssuesSection({ task }: { task: KanbanOSTaskMeta }) {
  const { intl } = useKanbanOSIntl();
  const { kanbanosTaskService } = useServices();
  const [linearInput, setLinearInput] = useState("");
  const [notionInput, setNotionInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorId, setErrorId] = useState<string | null>(null);
  const linked = task.linkedIssues ?? [];

  const save = async (next: readonly KanbanOSTaskLinkedIssue[]): Promise<boolean> => {
    setBusy(true);
    setErrorId(null);
    try {
      await kanbanosTaskService.setTaskLinkedIssues({
        taskId: task.taskId,
        workspacePath: task.workspacePath,
        ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
        linkedIssues: [...next],
      });
      return true;
    } catch (cause) {
      logger.warn("[task-window] 保存关联 Issue 失败", { error: String(cause) });
      setErrorId("board.links.saveFailed");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async (
    source: KanbanOSTaskLinkedIssue["source"],
    input: string,
    clear: () => void,
  ) => {
    const parsed = parseLinkedIssueInput(source, input);
    if (!parsed) {
      setErrorId("board.links.invalid");
      return;
    }
    if (linked.some((issue) => issue.source === parsed.source && issue.id === parsed.id)) {
      clear();
      return;
    }
    if (await save([...linked, parsed])) clear();
  };

  const remove = async (target: KanbanOSTaskLinkedIssue) => {
    await save(
      linked.filter((issue) => !(issue.source === target.source && issue.id === target.id)),
    );
  };

  return (
    <div className="mt-1 flex flex-col gap-2" data-testid="board-linked-issues">
      {linked.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {linked.map((issue) => {
            const label = issue.identifier ?? issue.id;
            return (
              <li
                key={`${issue.source}:${issue.id}`}
                className="flex items-center justify-between gap-2 text-sm"
              >
                <span className="min-w-0 truncate">
                  <span className="text-muted-foreground">
                    {intl.formatMessage({ id: `board.links.source.${issue.source}` })}
                  </span>{" "}
                  {issue.url ? (
                    <a
                      href={issue.url}
                      target="_blank"
                      rel="noreferrer"
                      className="text-foreground underline-offset-2 hover:underline"
                    >
                      {label}
                    </a>
                  ) : (
                    <span className="text-foreground">{label}</span>
                  )}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => void remove(issue)}
                  aria-label={intl.formatMessage({ id: "board.links.remove" })}
                >
                  {intl.formatMessage({ id: "board.links.remove" })}
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
      <form
        className="flex flex-col gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          void add("linear", linearInput, () => setLinearInput(""));
        }}
      >
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {intl.formatMessage({ id: "board.links.linear" })}
          <Input
            value={linearInput}
            disabled={busy}
            onChange={(event) => setLinearInput(event.target.value)}
            placeholder={intl.formatMessage({ id: "board.links.linearPlaceholder" })}
            data-testid="board-link-linear-input"
          />
        </label>
        <Button
          type="submit"
          variant="outline"
          size="sm"
          disabled={busy || linearInput.trim() === ""}
        >
          {intl.formatMessage({ id: "board.links.add" })}
        </Button>
      </form>
      <form
        className="flex flex-col gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          void add("notion", notionInput, () => setNotionInput(""));
        }}
      >
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {intl.formatMessage({ id: "board.links.notion" })}
          <Input
            value={notionInput}
            disabled={busy}
            onChange={(event) => setNotionInput(event.target.value)}
            placeholder={intl.formatMessage({ id: "board.links.notionPlaceholder" })}
            data-testid="board-link-notion-input"
          />
        </label>
        <Button
          type="submit"
          variant="outline"
          size="sm"
          disabled={busy || notionInput.trim() === ""}
        >
          {intl.formatMessage({ id: "board.links.add" })}
        </Button>
      </form>
      {errorId ? (
        <p role="alert" className="text-xs text-destructive">
          {intl.formatMessage({ id: errorId })}
        </p>
      ) : null}
    </div>
  );
}
