import { memo } from "react";
import { PauseIcon, RadioIcon } from "lucide-react";
import type { KanbanOSSubstrateAttachState, KanbanOSSubstrateAttachStatus } from "@kanbanos/shared";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useSubstrateSession } from "@/hooks/useSubstrateSession.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

const STATE_MESSAGE_IDS: Record<KanbanOSSubstrateAttachState, string> = {
  attaching: "chat.substrate.state.attaching",
  attached: "chat.substrate.state.attached",
  "needs-credentials": "chat.substrate.state.needsCredentials",
  offline: "chat.substrate.state.offline",
  detached: "chat.substrate.state.detached",
};

/** `needs-credentials` 的下一步按 subreason 区分（specs/phoenix-supervision.md §5）。 */
const SUBREASON_MESSAGE_IDS: Record<
  NonNullable<KanbanOSSubstrateAttachStatus["subreason"]>,
  string
> = {
  missing: "chat.substrate.state.needsCredentials",
  "credentials-rejected": "chat.substrate.state.credentialsRejected",
  "server-unverified": "chat.substrate.state.serverUnverified",
};

/** 当前会话的 Substrate 接入状态；点击暂停/恢复 Live Session Steering 的自动应用。 */
function V4ComposerSubstrateControlImpl(props: {
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
}) {
  const { intl } = useKanbanOSIntl();
  const { view, pending, setSteeringPaused } = useSubstrateSession(props);
  if (!view) return null;

  const state = view.status?.state ?? "detached";
  const paused = view.status?.steeringPaused ?? false;
  const subreason = view.status?.subreason;
  const stateLabel = intl.formatMessage({
    id: subreason ? SUBREASON_MESSAGE_IDS[subreason] : STATE_MESSAGE_IDS[state],
  });
  const text = paused
    ? intl.formatMessage({ id: "chat.substrate.paused" }, { state: stateLabel })
    : stateLabel;
  // aria-pressed 表达开关状态，因此动作名保持不变；接入状态一并读出。
  const label = intl.formatMessage({ id: "chat.substrate.pauseLabel" }, { state: stateLabel });
  const Icon = paused ? PauseIcon : RadioIcon;

  const toggle = async () => {
    try {
      await setSteeringPaused(!paused);
    } catch (error) {
      logger.warn("[substrate] 切换 steering 暂停失败", { error: String(error) });
      toast(intl.formatMessage({ id: "chat.substrate.pauseError" }));
    }
  };

  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      data-testid="composer-substrate-control"
      data-state={state}
      aria-label={label}
      aria-pressed={paused}
      title={label}
      // 注册表没有该会话时无法写入暂停状态。
      disabled={!view.status || pending}
      onClick={() => void toggle()}
      className="h-7 max-w-40 gap-1 px-1.5 text-ui-sm text-foreground-subtle @max-xl/composer:w-7 @max-xl/composer:px-0"
    >
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="truncate @max-xl/composer:hidden">{text}</span>
    </Button>
  );
}

export const V4ComposerSubstrateControl = memo(V4ComposerSubstrateControlImpl);
