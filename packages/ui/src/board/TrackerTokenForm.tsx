import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useCredentials } from "@/hooks/useCredentials.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { TRACKER_CREDENTIALS, type TrackerKind } from "@/board/trackers.js";

/**
 * 在任务窗口里填写跟踪器凭据（Linear API Key / Notion integration token）。
 * 只写入 credentialService（不进设置文件、不进日志）。
 */
export function TrackerTokenForm({
  tracker,
  onSaved,
}: {
  tracker: TrackerKind;
  onSaved: () => void;
}) {
  const { intl } = useKanbanOSIntl();
  const { save } = useCredentials();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const label = intl.formatMessage({ id: `board.issues.source.${tracker}` });

  const submit = async () => {
    const value = token.trim();
    if (value === "") return;
    setBusy(true);
    setFailed(false);
    try {
      await save(TRACKER_CREDENTIALS[tracker], value);
      setToken("");
      onSaved();
    } catch (cause) {
      // 只记录错误，不记录 token。
      logger.warn("[task-window] 保存跟踪器凭据失败", { tracker, error: String(cause) });
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-1.5"
      data-testid="board-tracker-token-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        {intl.formatMessage({ id: "board.issues.tokenLabel" }, { tracker: label })}
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={token}
          disabled={busy}
          onChange={(event) => setToken(event.target.value)}
          data-testid="board-tracker-token-input"
        />
      </label>
      <Button type="submit" variant="outline" size="sm" disabled={busy || token.trim() === ""}>
        {intl.formatMessage({ id: "board.issues.tokenSave" })}
      </Button>
      {failed ? (
        <p role="alert" className="text-xs text-destructive">
          {intl.formatMessage({ id: "board.issues.tokenSaveFailed" })}
        </p>
      ) : null}
    </form>
  );
}
