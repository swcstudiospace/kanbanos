import { TriangleAlertIcon } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { Button } from "@/components/ui/button.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";

/**
 * 供应商步骤切换后的焦点落点。模块级常量引用稳定，只在元素挂载时聚焦一次，
 * 不会在重渲染时抢走用户焦点。
 */
export const focusOnMount = (element: HTMLElement | null): void => {
  element?.focus();
};

/** 错误提示；传入重试回调时表示“没能校验”，给出重试 / 仍然保存与离线提示。 */
export function ProviderCredentialAlert({
  message,
  unverified,
  testId,
}: {
  message: string;
  unverified?: { readonly onRetry: () => void; readonly onSaveAnyway: () => void };
  testId: string;
}) {
  const { intl } = useKanbanOSIntl();
  return (
    <div
      ref={focusOnMount}
      tabIndex={-1}
      className="flex flex-col gap-2 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Alert variant="destructive" role="alert" data-testid={testId}>
        <TriangleAlertIcon className="size-4" aria-hidden="true" />
        <AlertDescription>
          {message}
          {unverified && !navigator.onLine ? (
            <span className="block">{intl.formatMessage({ id: "login.apiKey.offlineHint" })}</span>
          ) : null}
        </AlertDescription>
      </Alert>
      {unverified ? (
        <div className="flex gap-2">
          <Button type="button" variant="outline" className="flex-1" onClick={unverified.onRetry}>
            {intl.formatMessage({ id: "login.otherProviders.retry" })}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="flex-1"
            onClick={unverified.onSaveAnyway}
          >
            {intl.formatMessage({ id: "login.apiKey.saveAnyway" })}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
