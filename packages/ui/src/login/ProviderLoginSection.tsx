import { useCallback, useEffect, useState } from "react";
import type { KanbanOSProviderLoginCatalogProvider } from "@kanbanos/shared";
import { LoaderCircle, TriangleAlertIcon } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { focusOnMount } from "@/login/ProviderCredentialAlert.js";
import { ProviderLoginForm } from "@/login/ProviderLoginForm.js";

export interface ProviderLoginCatalog {
  readonly status: "loading" | "ready" | "error";
  readonly providers: readonly KanbanOSProviderLoginCatalogProvider[];
  readonly reload: () => void;
}

/** 目录来自 provider/loginCatalog；读取失败可重试，不阻塞其他供应商入口。 */
export function useProviderLoginCatalog(): ProviderLoginCatalog {
  const { kanbanosAgentService } = useServices();
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<Omit<ProviderLoginCatalog, "reload">>({
    status: "loading",
    providers: [],
  });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading", providers: [] });
    void kanbanosAgentService
      .getProviderLoginCatalog()
      .then((catalog) => {
        if (!cancelled) setState({ status: "ready", providers: catalog.providers });
      })
      .catch((cause: unknown) => {
        logger.warn("[provider-login] 读取登录供应商目录失败", { error: String(cause) });
        // 根因修复：以前只写日志，登录类供应商静默消失，用户无从得知也无法重试。
        if (!cancelled) setState({ status: "error", providers: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [kanbanosAgentService, attempt]);

  const reload = useCallback(() => setAttempt((value) => value + 1), []);
  return { ...state, reload };
}

export function filterLoginProviders(
  providers: readonly KanbanOSProviderLoginCatalogProvider[],
  normalizedQuery: string,
  locale: string,
): readonly KanbanOSProviderLoginCatalogProvider[] {
  return normalizedQuery === ""
    ? providers
    : providers.filter(
        (entry) =>
          entry.name.toLocaleLowerCase(locale).includes(normalizedQuery) ||
          entry.id.toLowerCase().includes(normalizedQuery),
      );
}

export function ProviderLoginCatalogStatus({ catalog }: { catalog: ProviderLoginCatalog }) {
  const { intl } = useKanbanOSIntl();
  if (catalog.status === "loading") {
    return (
      <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle" role="status">
        <LoaderCircle
          className="size-4 animate-spin motion-reduce:animate-none"
          aria-hidden="true"
        />
        {intl.formatMessage({ id: "login.otherProviders.loading" })}
      </p>
    );
  }
  if (catalog.status !== "error") return null;
  return (
    <div className="flex flex-col gap-2" data-testid="provider-login-catalog-error">
      <Alert variant="destructive" role="alert">
        <TriangleAlertIcon className="size-4" aria-hidden="true" />
        <AlertDescription>
          {intl.formatMessage({ id: "login.providers.loadError" })}
        </AlertDescription>
      </Alert>
      <Button type="button" variant="outline" onClick={catalog.reload}>
        {intl.formatMessage({ id: "login.otherProviders.retry" })}
      </Button>
    </div>
  );
}

export function ProviderLoginButtons({
  providers,
  onSelect,
  focusProviderId,
}: {
  providers: readonly KanbanOSProviderLoginCatalogProvider[];
  onSelect: (providerId: string) => void;
  focusProviderId?: string | null;
}) {
  const { intl } = useKanbanOSIntl();
  return providers.map((entry) => (
    <li key={entry.id}>
      <button
        ref={entry.id === focusProviderId ? focusOnMount : undefined}
        type="button"
        data-testid={`provider-login-item-${entry.id}`}
        disabled={!entry.supported}
        onClick={() => onSelect(entry.id)}
        className="flex min-h-11 w-full min-w-0 items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transition-none"
      >
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-ui-base text-foreground">{entry.name}</span>
          {entry.supported || entry.reason === undefined ? null : (
            <span className="break-words text-ui-xs text-foreground-subtlest">{entry.reason}</span>
          )}
        </span>
        {entry.supported ? null : (
          <span className="shrink-0 text-ui-xs text-foreground-subtlest">
            {intl.formatMessage({ id: "login.providers.unsupported" })}
          </span>
        )}
      </button>
    </li>
  ));
}

export interface ProviderLoginSectionProps {
  /** 已归一化的搜索词（小写、去空白）；空串表示不过滤。 */
  readonly normalizedQuery: string;
  /** 调用方的 locale（用于名称比较）。 */
  readonly locale: string;
  /** 登录完成后的可选回调（设置页可用来刷新视图）。 */
  readonly onComplete?: () => void | Promise<void>;
}

/** 设置页模板选择器的登录类供应商区块：列表 + 选中后的登录表单。 */
export function ProviderLoginSection({
  normalizedQuery,
  locale,
  onComplete,
}: ProviderLoginSectionProps) {
  const { intl } = useKanbanOSIntl();
  const catalog = useProviderLoginCatalog();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [returnedFromId, setReturnedFromId] = useState<string | null>(null);
  const visible = filterLoginProviders(catalog.providers, normalizedQuery, locale);
  const selected = catalog.providers.find((entry) => entry.id === selectedId);

  // 修复根因：标记不清除时，按钮被搜索过滤后重新出现会再次抢走搜索框焦点。
  // ref 在 effect 之前执行，返回时的焦点落点不受影响。
  useEffect(() => {
    if (returnedFromId !== null) setReturnedFromId(null);
  }, [returnedFromId]);

  if (selected !== undefined) {
    return (
      <ProviderLoginForm
        provider={selected}
        onBack={() => {
          setReturnedFromId(selected.id);
          setSelectedId(null);
        }}
        {...(onComplete === undefined ? {} : { onComplete })}
      />
    );
  }
  if (catalog.status !== "ready") return <ProviderLoginCatalogStatus catalog={catalog} />;
  if (visible.length === 0) return null;

  return (
    <div className="flex flex-col gap-1.5" data-testid="provider-login-section">
      <h3 className="text-ui-sm font-medium text-foreground-subtle">
        {intl.formatMessage({ id: "login.providers.title" })}
      </h3>
      <ul className="flex max-h-56 flex-col gap-1.5 overflow-y-auto" role="list">
        <ProviderLoginButtons
          providers={visible}
          onSelect={setSelectedId}
          focusProviderId={returnedFromId}
        />
      </ul>
    </div>
  );
}
