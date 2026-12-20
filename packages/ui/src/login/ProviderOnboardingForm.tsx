import { useEffect, useMemo, useState } from "react";
import { isApiKeyAccess, resolveProviderTemplateName } from "@kanbanos/provider";
import { toZhOrEnLocale, type KanbanOSProviderLoginCatalogProvider } from "@kanbanos/shared";
import { ArrowLeftIcon, LoaderCircle, SearchIcon, TriangleAlertIcon } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useOnboardingRecordService } from "@/hooks/useOnboardingRecordService.js";
import { useProviderSettingsView } from "@/hooks/useProviderSettingsView.js";
import { useServices } from "@/hooks/useServices.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { buildLoginApiKeyDefaultModelPreferenceFromSelection } from "@/login/LoginApiKeyForm.helpers.js";
import { ProviderLoginForm } from "@/login/ProviderLoginForm.js";
import { ProviderLogo } from "@/settings/model-provider-section/ProviderLogo.js";
import { useKanbanOSStore } from "@/store/StoreProvider.js";

interface ProviderOnboardingFormProps {
  onCancel: () => void;
  onSaved: () => void | Promise<void>;
}

/**
 * 首次启动的“更多供应商”步骤：Built-in 目录里所有 API Key 供应商，可搜索。
 * 保存路径与 LoginApiKeyForm 相同（createPersonalProvider + markApiKeyLoginSuccess），
 * 只是供应商不再限于 zai/bigmodel；凭据只经由 provider settings service 落盘，不进日志。
 * 规格：specs/provider-onboarding.md。
 */
export function ProviderOnboardingForm({ onCancel, onSaved }: ProviderOnboardingFormProps) {
  const { intl, locale } = useKanbanOSIntl();
  const platform = usePlatform();
  const { kanbanosAgentService, modelSelectionService, providerSettingsService } = useServices();
  const onboardingRecord = useOnboardingRecordService();
  const markApiKeyLoginSuccess = useKanbanOSStore((state) => state.markApiKeyLoginSuccess);
  const providerSettingsRead = useProviderSettingsView();
  const [query, setQuery] = useState("");
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [apiKeyValue, setApiKeyValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loginProviders, setLoginProviders] = useState<
    readonly KanbanOSProviderLoginCatalogProvider[]
  >([]);
  const [selectedLoginId, setSelectedLoginId] = useState<string | null>(null);

  // 登录类供应商目录（provider/loginCatalog）；读取失败只记录告警，不阻塞 API Key 列表。
  useEffect(() => {
    let cancelled = false;
    void kanbanosAgentService
      .getProviderLoginCatalog()
      .then((catalog) => {
        if (!cancelled) setLoginProviders(catalog.providers);
      })
      .catch((cause: unknown) => {
        logger.warn("[provider-onboarding] 读取登录供应商目录失败", { error: String(cause) });
      });
    return () => {
      cancelled = true;
    };
  }, [kanbanosAgentService]);

  const providerSettingsState = providerSettingsRead.state;
  const templates = useMemo(() => {
    if (providerSettingsState.status !== "ready") return [];
    const zhOrEn = toZhOrEnLocale(locale);
    return providerSettingsState.view.providerTemplates
      .filter((template) => isApiKeyAccess(template.config.access))
      .map((template) => ({
        template,
        label: resolveProviderTemplateName(template.templateId, template, zhOrEn),
      }))
      .toSorted((left, right) => left.label.localeCompare(right.label, locale));
  }, [providerSettingsState, locale]);

  const normalizedQuery = query.trim().toLocaleLowerCase(locale);
  const visible = normalizedQuery
    ? templates.filter(
        ({ template, label }) =>
          label.toLocaleLowerCase(locale).includes(normalizedQuery) ||
          template.templateId.toLowerCase().includes(normalizedQuery),
      )
    : templates;
  const selectedLoginProvider =
    selectedLoginId === null
      ? undefined
      : loginProviders.find((entry) => entry.id === selectedLoginId);
  const visibleLoginProviders = normalizedQuery
    ? loginProviders.filter(
        (entry) =>
          entry.name.toLocaleLowerCase(locale).includes(normalizedQuery) ||
          entry.id.toLowerCase().includes(normalizedQuery),
      )
    : loginProviders;
  const selected = templates.find(({ template }) => template.templateId === selectedTemplateId);
  const selectedAccess = selected?.template.config.access;
  const apiKeyUrl = isApiKeyAccess(selectedAccess) ? selectedAccess.apiKeyManagementUrl : undefined;

  const connect = async () => {
    if (!selected) return;
    const apiKey = apiKeyValue.trim();
    if (!apiKey) {
      setError(intl.formatMessage({ id: "login.apiKey.emptyError" }));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const view = await providerSettingsService.getView();
      const template = view.providerTemplates.find(
        (item) => item.templateId === selected.template.templateId,
      );
      if (!template || !isApiKeyAccess(template.config.access)) {
        setError(
          intl.formatMessage(
            { id: "login.apiKey.providerMissingError" },
            { provider: selected.label },
          ),
        );
        return;
      }
      const created = await providerSettingsService.createPersonalProvider({
        templateId: template.templateId,
        initialConfig: { access: { type: template.config.access.type, apiKey } },
      });
      markApiKeyLoginSuccess(
        buildLoginApiKeyDefaultModelPreferenceFromSelection(
          await modelSelectionService.getView(),
          created.providerId,
        ),
      );
      // 记录只保存步骤状态，不含供应商 id 与凭据；写失败不影响已保存的供应商。
      if (onboardingRecord) {
        void onboardingRecord
          .setProvidersStatus(platform.getDeviceId(), "completed")
          .catch((cause: unknown) => {
            logger.warn("[provider-onboarding] 写入 provider 步骤状态失败", {
              error: String(cause),
            });
          });
      }
      await onSaved();
    } catch (saveError) {
      // 只记录模板 id 与错误，API Key 不进入日志。
      logger.error("[provider-onboarding] 保存 API Key provider 失败", {
        templateId: selected.template.templateId,
        error: saveError,
      });
      setError(
        intl.formatMessage(
          { id: "login.apiKey.saveError" },
          { error: saveError instanceof Error ? saveError.message : String(saveError) },
        ),
      );
    } finally {
      setSaving(false);
    }
  };

  if (providerSettingsState.status === "loading") {
    return (
      <div
        className="flex h-11 items-center justify-center gap-2 text-ui-base text-foreground-subtle"
        data-testid="provider-onboarding-loading"
      >
        <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
        {intl.formatMessage({ id: "login.otherProviders.loading" })}
      </div>
    );
  }

  if (providerSettingsState.status !== "ready") {
    return (
      <div className="flex flex-col gap-3" data-testid="provider-onboarding-error">
        <Alert variant="destructive" className="flex items-center justify-center gap-2">
          <TriangleAlertIcon className="size-4" aria-hidden="true" />
          <AlertDescription>
            {intl.formatMessage({ id: "login.otherProviders.loadError" })}
          </AlertDescription>
        </Alert>
        <div className="flex gap-2">
          <Button variant="outline" className="h-10 flex-1" onClick={onCancel}>
            {intl.formatMessage({ id: "login.otherProviders.back" })}
          </Button>
          <Button variant="default" className="h-10 flex-1" onClick={providerSettingsRead.reload}>
            {intl.formatMessage({ id: "login.otherProviders.retry" })}
          </Button>
        </div>
      </div>
    );
  }

  if (selectedLoginProvider) {
    return (
      <ProviderLoginForm provider={selectedLoginProvider} onBack={() => setSelectedLoginId(null)} />
    );
  }

  if (selected) {
    return (
      <form
        className="flex flex-col gap-3"
        data-testid="provider-onboarding-key-form"
        onSubmit={(event) => {
          event.preventDefault();
          void connect();
        }}
      >
        <div className="flex items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center">
            <ProviderLogo logo={selected.template.config.logo} className="size-8" />
          </span>
          <span className="min-w-0 flex-1 truncate text-ui-base font-medium text-foreground">
            {selected.label}
          </span>
        </div>
        <label className="flex flex-col gap-1.5 text-ui-sm text-foreground-subtle">
          {intl.formatMessage(
            { id: "login.otherProviders.apiKeyLabel" },
            { provider: selected.label },
          )}
          <Input
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={apiKeyValue}
            disabled={saving}
            onChange={(event) => setApiKeyValue(event.target.value)}
            data-testid="provider-onboarding-api-key"
          />
        </label>
        {apiKeyUrl ? (
          <button
            type="button"
            className="self-start text-ui-sm text-brand underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => platform.openExternal(apiKeyUrl)}
          >
            {intl.formatMessage({ id: "login.otherProviders.getKey" })}
          </button>
        ) : null}
        {error ? (
          <Alert variant="destructive" role="alert" data-testid="provider-onboarding-save-error">
            <TriangleAlertIcon className="size-4" aria-hidden="true" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            className="h-10 flex-1"
            disabled={saving}
            onClick={() => {
              setSelectedTemplateId(null);
              setApiKeyValue("");
              setError(null);
            }}
          >
            {intl.formatMessage({ id: "login.otherProviders.back" })}
          </Button>
          <Button type="submit" variant="default" className="h-10 flex-1" disabled={saving}>
            {saving ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : null}
            {intl.formatMessage({ id: "login.otherProviders.connect" })}
          </Button>
        </div>
      </form>
    );
  }

  return (
    <div className="flex min-h-0 flex-col gap-3" data-testid="provider-onboarding-list">
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={onCancel}
          aria-label={intl.formatMessage({ id: "login.otherProviders.back" })}
        >
          <ArrowLeftIcon className="size-4" aria-hidden="true" />
        </Button>
        <h2 className="text-ui-base font-medium text-foreground">
          {intl.formatMessage({ id: "login.otherProviders.title" })}
        </h2>
      </div>
      <div className="relative">
        <SearchIcon
          className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-foreground-subtlest"
          aria-hidden="true"
        />
        <Input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={intl.formatMessage({ id: "login.otherProviders.search" })}
          aria-label={intl.formatMessage({ id: "login.otherProviders.search" })}
          className="pl-9"
          data-testid="provider-onboarding-search"
        />
      </div>
      {visible.length === 0 ? (
        <p className="py-4 text-center text-ui-sm text-foreground-subtle" role="status">
          {intl.formatMessage({ id: "login.otherProviders.noResults" })}
        </p>
      ) : (
        <ul className="flex max-h-72 flex-col gap-1.5 overflow-y-auto" role="list">
          {visible.map(({ template, label }) => (
            <li
              key={template.templateId}
              className="[contain-intrinsic-size:auto_52px] [content-visibility:auto]"
            >
              <button
                type="button"
                data-testid={`provider-onboarding-item-${template.templateId}`}
                onClick={() => setSelectedTemplateId(template.templateId)}
                className="flex min-h-12 w-full min-w-0 items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
              >
                <span className="flex size-8 shrink-0 items-center justify-center">
                  <ProviderLogo logo={template.config.logo} className="size-7" />
                </span>
                <span className="min-w-0 flex-1 truncate text-ui-base text-foreground">
                  {label}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {visibleLoginProviders.length > 0 ? (
        <div className="flex flex-col gap-1.5" data-testid="provider-onboarding-login-section">
          <h3 className="text-ui-sm font-medium text-foreground-subtle">
            {intl.formatMessage({ id: "login.providers.title" })}
          </h3>
          <ul className="flex max-h-56 flex-col gap-1.5 overflow-y-auto" role="list">
            {visibleLoginProviders.map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  data-testid={`provider-onboarding-login-${entry.id}`}
                  disabled={!entry.supported}
                  title={entry.supported ? undefined : entry.reason}
                  onClick={() => setSelectedLoginId(entry.id)}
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
      ) : null}
    </div>
  );
}
