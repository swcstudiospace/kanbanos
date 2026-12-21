import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import type {
  KanbanOSMuseBridgeFailureReason,
  KanbanOSMuseBridgeStatus,
  KanbanOSTailscaleStatus,
} from "@kanbanos/shared";
import {
  CheckIcon,
  EyeIcon,
  EyeOffIcon,
  LoaderCircle,
  RefreshCw,
  TriangleAlertIcon,
} from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import {
  TID_MUSE_BRIDGE,
  TID_MUSE_BRIDGE_CONNECT,
  TID_MUSE_BRIDGE_DISCONNECT,
  TID_MUSE_BRIDGE_ENDPOINT_INPUT,
  TID_MUSE_BRIDGE_ERROR,
  TID_MUSE_BRIDGE_STATUS,
  TID_MUSE_BRIDGE_TAILSCALE_STATUS,
  TID_MUSE_BRIDGE_TOKEN_INPUT,
  TID_MUSE_BRIDGE_VERIFY,
} from "@kanbanos/shared/test-ids";

export interface MuseAiBridgeSectionProps {
  /** 设置页与首次启动引导共用同一组件；variant 只影响挂载处语义，不改变行为。 */
  readonly variant?: "settings" | "onboarding";
  readonly onComplete?: () => void | Promise<void>;
}

type TailscaleView =
  | { readonly phase: "checking" }
  | {
      readonly phase: "done";
      readonly status: KanbanOSTailscaleStatus;
    };

type FailureCode = KanbanOSMuseBridgeFailureReason | "empty_token" | "unknown";

function tailscaleMessageId(status: KanbanOSTailscaleStatus | "checking"): string {
  if (status === "checking") return "museBridge.tailscale.checking";
  switch (status.status) {
    case "connected":
      return "museBridge.tailscale.connected";
    case "peer_offline":
      return "museBridge.tailscale.peer_offline";
    case "peer_not_found":
      return "museBridge.tailscale.peer_not_found";
    case "starting":
      return "museBridge.tailscale.starting";
    case "not_authorized":
      return "museBridge.tailscale.not_authorized";
    case "tailnet_down":
      return "museBridge.tailscale.tailnet_down";
    case "not_installed":
      return "museBridge.tailscale.not_installed";
    case "daemon_down":
      return "museBridge.tailscale.daemon_down";
    case "unsupported":
      return "museBridge.tailscale.unsupported";
    case "error":
      return "museBridge.tailscale.error";
    default:
      return "museBridge.tailscale.error";
  }
}

function failureMessageId(failure: FailureCode): string {
  switch (failure) {
    case "empty_token":
      return "museBridge.error.emptyToken";
    case "token_rejected":
      return "museBridge.error.token_rejected";
    case "unreachable":
      return "museBridge.error.unreachable";
    case "timeout":
      return "museBridge.error.timeout";
    case "not_configured":
      return "museBridge.error.not_configured";
    case "not_connected":
      return "museBridge.error.not_connected";
    case "invalid_endpoint":
      return "museBridge.error.invalid_endpoint";
    case "unexpected_response":
      return "museBridge.error.unexpected_response";
    default:
      return "museBridge.error.unknown";
  }
}

function formatVerifiedAt(verifiedAt: string | undefined, locale: string): string | undefined {
  if (verifiedAt === undefined) return undefined;
  const date = new Date(verifiedAt);
  if (Number.isNaN(date.getTime())) return undefined;
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
      date,
    );
  } catch {
    return date.toISOString();
  }
}

/** 探测 Tailscale 状态；旧宿主未实现时按 unsupported 处理，探测失败时记录警告并返回 error 状态。 */
async function loadTailscaleStatus(platform: {
  getTailscaleStatus?: () => Promise<KanbanOSTailscaleStatus>;
}): Promise<KanbanOSTailscaleStatus> {
  try {
    return await (platform.getTailscaleStatus?.() ??
      Promise.resolve({ status: "unsupported" as const }));
  } catch (error) {
    logger.warn("[muse-bridge] Tailscale 状态探测失败", { error: String(error) });
    return { status: "error", detail: "probe failed" };
  }
}

/**
 * Muse AI 桥接连接区（规格：specs/muse-bridge.md）。
 * 接受 Muse AI 提供的不透明桥接 token，展示例如实的 Tailscale 状态，通过 CLI 协议做主动校验，
 * 显示与 KanbanOS 的连接状态并支持断开。token 永不出现在日志、错误文本或结果里。
 */
export function MuseAiBridgeSection({
  variant = "settings",
  onComplete,
}: MuseAiBridgeSectionProps) {
  const { intl, locale } = useKanbanOSIntl();
  const platform = usePlatform();
  const { kanbanosAgentService } = useServices();
  const headingId = useId();
  const [tailscale, setTailscale] = useState<TailscaleView>({ phase: "checking" });
  const [bridge, setBridge] = useState<KanbanOSMuseBridgeStatus | null>(null);
  const [token, setToken] = useState("");
  const [endpointInput, setEndpointInput] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [busy, setBusy] = useState<"connect" | "verify" | "disconnect" | null>(null);
  const [failure, setFailure] = useState<FailureCode | null>(null);

  const refreshTailscale = useCallback(async () => {
    setTailscale({ phase: "checking" });
    const status = await loadTailscaleStatus(platform);
    setTailscale({ phase: "done", status });
  }, [platform]);

  const refreshBridge = useCallback(async () => {
    try {
      setBridge(await kanbanosAgentService.getMuseBridgeStatus());
    } catch (error) {
      logger.warn("[muse-bridge] 读取桥接连接状态失败", { error: String(error) });
      setFailure("unknown");
    }
  }, [kanbanosAgentService]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const status = await loadTailscaleStatus(platform);
      if (!cancelled) setTailscale({ phase: "done", status });
    })();
    void (async () => {
      try {
        const status = await kanbanosAgentService.getMuseBridgeStatus();
        if (!cancelled) setBridge(status);
      } catch (error) {
        logger.warn("[muse-bridge] 读取桥接连接状态失败", { error: String(error) });
        if (!cancelled) setFailure("unknown");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [kanbanosAgentService, platform]);

  const handleConnect = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const trimmedToken = token.trim();
      if (trimmedToken.length === 0) {
        setFailure("empty_token");
        return;
      }
      setBusy("connect");
      setFailure(null);
      try {
        const endpoint = endpointInput.trim();
        const result = await kanbanosAgentService.connectMuseBridge({
          token: trimmedToken,
          ...(endpoint.length > 0 ? { endpoint } : {}),
        });
        if (result.ok) {
          setBridge(result.status);
          setToken("");
          setEndpointInput("");
          await onComplete?.();
          void refreshTailscale();
        } else {
          setFailure(result.reason);
        }
      } catch (error) {
        logger.warn("[muse-bridge] 连接失败", { error: String(error) });
        setFailure("unknown");
      } finally {
        setBusy(null);
      }
    },
    [endpointInput, kanbanosAgentService, onComplete, refreshTailscale, token],
  );

  const handleVerify = useCallback(async () => {
    setBusy("verify");
    setFailure(null);
    try {
      const result = await kanbanosAgentService.verifyMuseBridge();
      if (result.ok) {
        setBridge(result.status);
      } else {
        setFailure(result.reason);
      }
    } catch (error) {
      logger.warn("[muse-bridge] 校验失败", { error: String(error) });
      setFailure("unknown");
    } finally {
      setBusy(null);
      void refreshBridge();
    }
  }, [kanbanosAgentService, refreshBridge]);

  const handleDisconnect = useCallback(async () => {
    setBusy("disconnect");
    setFailure(null);
    try {
      setBridge(await kanbanosAgentService.disconnectMuseBridge());
      setToken("");
      setEndpointInput("");
      await onComplete?.();
    } catch (error) {
      logger.warn("[muse-bridge] 断开连接失败", { error: String(error) });
      setFailure("unknown");
    } finally {
      setBusy(null);
    }
  }, [kanbanosAgentService, onComplete]);

  const tailscaleStatus = tailscale.phase === "checking" ? "checking" : tailscale.status;
  const tailscaleText = intl.formatMessage(
    { id: tailscaleMessageId(tailscaleStatus) },
    tailscaleStatus !== "checking" && "peer" in tailscaleStatus
      ? { peer: tailscaleStatus.peer }
      : undefined,
  );
  const tailscaleOk = tailscaleStatus !== "checking" && tailscaleStatus.status === "connected";
  const connected = bridge?.connected === true;
  const verifiedAt = formatVerifiedAt(bridge?.verifiedAt, locale);
  const endpointPlaceholder =
    bridge?.endpoint ??
    intl.formatMessage({
      id: "museBridge.endpointPlaceholder",
    });

  return (
    <section
      data-testid={TID_MUSE_BRIDGE}
      data-variant={variant}
      aria-labelledby={headingId}
      className="flex flex-col gap-4 rounded-xl border border-border bg-surface p-4"
    >
      <header className="flex flex-col gap-1">
        <h2 id={headingId} className="text-ui-lg font-medium text-foreground">
          {intl.formatMessage({ id: "museBridge.title" })}
        </h2>
        <p className="text-pretty text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "museBridge.description" })}
        </p>
      </header>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2">
        <div
          role="status"
          aria-live="polite"
          data-testid={TID_MUSE_BRIDGE_TAILSCALE_STATUS}
          className="flex min-w-0 items-center gap-2 text-ui-sm text-foreground"
        >
          {tailscale.phase === "checking" ? (
            <LoaderCircle className="size-4 shrink-0 animate-spin" aria-hidden="true" />
          ) : tailscaleOk ? (
            <CheckIcon className="size-4 shrink-0" aria-hidden="true" />
          ) : (
            <TriangleAlertIcon className="size-4 shrink-0" aria-hidden="true" />
          )}
          <span className="min-w-0 text-pretty">{tailscaleText}</span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void refreshTailscale()}
          disabled={tailscale.phase === "checking" || busy !== null}
          aria-label={intl.formatMessage({ id: "museBridge.tailscale.recheck" })}
        >
          {tailscale.phase === "checking" ? (
            <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <RefreshCw className="size-3.5" aria-hidden="true" />
          )}
          {intl.formatMessage({ id: "museBridge.tailscale.recheck" })}
        </Button>
      </div>

      <p
        role="status"
        aria-live="polite"
        data-testid={TID_MUSE_BRIDGE_STATUS}
        className="flex flex-wrap items-center gap-2 text-ui-base text-foreground"
      >
        {connected ? (
          <CheckIcon
            key={connected ? "connected" : "disconnected"}
            className="size-4 shrink-0 animate-in zoom-in-75 motion-reduce:animate-none"
            aria-hidden="true"
          />
        ) : (
          <TriangleAlertIcon
            key={connected ? "connected" : "disconnected"}
            className="size-4 shrink-0 animate-in zoom-in-75 motion-reduce:animate-none"
            aria-hidden="true"
          />
        )}
        <span>
          {intl.formatMessage({
            id: connected ? "museBridge.status.connected" : "museBridge.status.disconnected",
          })}
        </span>
        {connected && verifiedAt !== undefined ? (
          <span className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "museBridge.status.verifiedAt" }, { time: verifiedAt })}
          </span>
        ) : null}
      </p>

      {failure !== null ? (
        <Alert
          variant="destructive"
          role="alert"
          data-testid={TID_MUSE_BRIDGE_ERROR}
          className="animate-in fade-in-0 duration-150 motion-reduce:animate-none"
        >
          <TriangleAlertIcon className="size-4" aria-hidden="true" />
          <AlertDescription>
            {intl.formatMessage({ id: failureMessageId(failure) })}
          </AlertDescription>
        </Alert>
      ) : null}

      <form className="flex flex-col gap-3" onSubmit={(event) => void handleConnect(event)}>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${headingId}-token`} className="text-ui-sm font-medium text-foreground">
            {intl.formatMessage({ id: "museBridge.tokenLabel" })}
          </label>
          <div className="flex items-center gap-2">
            <Input
              id={`${headingId}-token`}
              type={showToken ? "text" : "password"}
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder={intl.formatMessage({ id: "museBridge.tokenPlaceholder" })}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              data-testid={TID_MUSE_BRIDGE_TOKEN_INPUT}
            />
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              onClick={() => setShowToken((value) => !value)}
              aria-label={intl.formatMessage({
                id: showToken ? "museBridge.tokenHide" : "museBridge.tokenShow",
              })}
              aria-pressed={showToken}
            >
              {showToken ? (
                <EyeOffIcon className="size-3.5" aria-hidden="true" />
              ) : (
                <EyeIcon className="size-3.5" aria-hidden="true" />
              )}
            </Button>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <label
            htmlFor={`${headingId}-endpoint`}
            className="text-ui-sm font-medium text-foreground"
          >
            {intl.formatMessage({ id: "museBridge.endpointLabel" })}
          </label>
          <Input
            id={`${headingId}-endpoint`}
            type="url"
            value={endpointInput}
            onChange={(event) => setEndpointInput(event.target.value)}
            placeholder={endpointPlaceholder}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            data-testid={TID_MUSE_BRIDGE_ENDPOINT_INPUT}
          />
          <p className="text-pretty text-ui-sm text-foreground-subtle">
            {bridge?.endpoint !== undefined
              ? intl.formatMessage(
                  { id: "museBridge.endpointConfigured" },
                  { endpoint: bridge.endpoint },
                )
              : intl.formatMessage({ id: "museBridge.endpointHint" })}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="submit"
            data-testid={TID_MUSE_BRIDGE_CONNECT}
            disabled={busy !== null || token.trim().length === 0}
            aria-busy={busy === "connect"}
          >
            {busy === "connect" ? (
              <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            ) : null}
            {intl.formatMessage({
              id: busy === "connect" ? "museBridge.verifying" : "museBridge.connect",
            })}
          </Button>
          {connected ? (
            <>
              <Button
                type="button"
                variant="outline"
                data-testid={TID_MUSE_BRIDGE_VERIFY}
                onClick={() => void handleVerify()}
                disabled={busy !== null}
                aria-busy={busy === "verify"}
              >
                {busy === "verify" ? (
                  <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                ) : null}
                {intl.formatMessage({
                  id: busy === "verify" ? "museBridge.verifying" : "museBridge.verify",
                })}
              </Button>
              <Button
                type="button"
                variant="outline"
                data-testid={TID_MUSE_BRIDGE_DISCONNECT}
                onClick={() => void handleDisconnect()}
                disabled={busy !== null}
                aria-busy={busy === "disconnect"}
              >
                {busy === "disconnect" ? (
                  <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                ) : null}
                {intl.formatMessage({ id: "museBridge.disconnect" })}
              </Button>
            </>
          ) : null}
        </div>
      </form>
    </section>
  );
}
