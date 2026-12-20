import { useEffect, useMemo, useState } from "react";
import type { KanbanOSProviderLoginCatalogProvider } from "@kanbanos/shared";
import { useServices } from "@/hooks/useServices.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { ProviderLoginForm } from "@/login/ProviderLoginForm.js";

export interface ProviderLoginSectionProps {
  /** 已归一化的搜索词（小写、去空白）；空串表示不过滤。 */
  readonly normalizedQuery: string;
  /** 调用方的 locale（用于名称比较）。 */
  readonly locale: string;
  /** 登录完成后的可选回调（设置页可用来刷新视图）。 */
  readonly onComplete?: () => void | Promise<void>;
}

/**
 * 登录类供应商列表 + 选中后的登录表单。首次启动引导与设置页的模板选择器共用。
 * 目录来自 provider/loginCatalog；读取失败只写告警日志，不阻塞其他供应商入口。
 */
export function ProviderLoginSection({
  normalizedQuery,
  locale,
  onComplete,
}: ProviderLoginSectionProps) {
  const { intl } = useKanbanOSIntl();
  const { kanbanosAgentService } = useServices();
  const [providers, setProviders] = useState<readonly KanbanOSProviderLoginCatalogProvider[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void kanbanosAgentService
      .getProviderLoginCatalog()
      .then((catalog) => {
        if (!cancelled) setProviders(catalog.providers);
      })
      .catch((cause: unknown) => {
        logger.warn("[provider-login] 读取登录供应商目录失败", { error: String(cause) });
      });
    return () => {
      cancelled = true;
    };
  }, [kanbanosAgentService]);

  const visible = useMemo(
    () =>
      normalizedQuery === ""
        ? providers
        : providers.filter(
            (entry) =>
              entry.name.toLocaleLowerCase(locale).includes(normalizedQuery) ||
              entry.id.toLowerCase().includes(normalizedQuery),
          ),
    [locale, normalizedQuery, providers],
  );
  const selected =
    selectedId === null ? undefined : providers.find((entry) => entry.id === selectedId);

  if (selected !== undefined) {
    return (
      <ProviderLoginForm
        provider={selected}
        onBack={() => setSelectedId(null)}
        {...(onComplete === undefined ? {} : { onComplete })}
      />
    );
  }
  if (visible.length === 0) return null;

  return (
    <div className="flex flex-col gap-1.5" data-testid="provider-login-section">
      <h3 className="text-ui-sm font-medium text-foreground-subtle">
        {intl.formatMessage({ id: "login.providers.title" })}
      </h3>
      <ul className="flex max-h-56 flex-col gap-1.5 overflow-y-auto" role="list">
        {visible.map((entry) => (
          <li key={entry.id}>
            <button
              type="button"
              data-testid={`provider-login-item-${entry.id}`}
              disabled={!entry.supported}
              title={entry.supported ? undefined : entry.reason}
              onClick={() => setSelectedId(entry.id)}
              className="flex min-h-11 w-full min-w-0 items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transition-none"
            >
              <span className="min-w-0 flex-1 truncate text-ui-base text-foreground">
                {entry.name}
              </span>
              {entry.supported ? null : (
                <span className="shrink-0 text-ui-xs text-foreground-subtlest">
                  {intl.formatMessage({ id: "login.providers.unsupported" })}
                </span>
              )}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
