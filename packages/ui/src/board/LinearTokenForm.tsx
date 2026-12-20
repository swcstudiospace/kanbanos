import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useCredentials } from "@/hooks/useCredentials.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { LINEAR_API_KEY_CREDENTIAL } from "@/board/linearIssueSource.js";

/** 在任务窗口里填写 Linear API Key；只写入 credentialService（不进设置文件、不进日志）。 */
export function LinearTokenForm({ onSaved }: { onSaved: () => void }) {
  const { intl } = useKanbanOSIntl();
  const { save } = useCredentials();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const submit = async () => {
    const value = token.trim();
    if (value === "") return;
    setBusy(true);
    setFailed(false);
    try {
      await save(LINEAR_API_KEY_CREDENTIAL, value);
      setToken("");
      onSaved();
    } catch (cause) {
      // 只记录错误，不记录 token。
      logger.warn("[task-window] 保存 Linear API Key 失败", { error: String(cause) });
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-1.5"
      data-testid="board-linear-token-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        {intl.formatMessage({ id: "board.issues.linearTokenLabel" })}
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={token}
          disabled={busy}
          onChange={(event) => setToken(event.target.value)}
          data-testid="board-linear-token-input"
        />
      </label>
      <Button type="submit" variant="outline" size="sm" disabled={busy || token.trim() === ""}>
        {intl.formatMessage({ id: "board.issues.linearTokenSave" })}
      </Button>
      {failed ? (
        <p role="alert" className="text-xs text-destructive">
          {intl.formatMessage({ id: "board.issues.linearTokenSaveFailed" })}
        </p>
      ) : null}
    </form>
  );
}
