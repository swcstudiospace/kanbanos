import { useId, useMemo, useState } from "react";
import { isApiKeyAccess, resolveProviderTemplateName } from "@kanbanos/provider";
import { toZhOrEnLocale } from "@kanbanos/shared";
import { ArrowLeftIcon, LoaderCircle, SearchIcon, TriangleAlertIcon } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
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
import { ProviderLoginSection } from "@/login/ProviderLoginSection.js";
import { validateProviderApiKey } from "@/login/providerCredentialValidation.js";
import { MuseAiBridgeSection } from "@/settings/MuseAiBridgeSection.js";
import { ProviderLogo } from "@/settings/model-provider-section/ProviderLogo.js";
import { useKanbanOSStore } from "@/store/StoreProvider.js";

interface ProviderOnboardingFormProps {
  onCancel: () => void;
  onSaved: () => void | Promise<void>;
}

/** 本地（keyless）供应商模板 id；其端点没有远端 Key，保存时只要求填写 baseUrl。 */
const LOCAL_PROVIDER_TEMPLATE_ID = "local";
const LOCAL_DEFAULT_BASE_URL = "http://localhost:11434/v1";
const LOCAL_FORM_ENTER_DURATION_SECONDS = 0.18;
const LOCAL_FORM_ENTER_EASING = [0.23, 1, 0.32, 1] as const;

function normalizeHostname(hostnameRaw: string): string {
  const hostname = hostnameRaw.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const mappedDotted = hostname.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (mappedDotted) return mappedDotted.slice(1).join(".");
  const mappedHex = hostname.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return hostname;
}

function isLoopbackOrPrivateHost(hostnameRaw: string): boolean {
  const hostname = normalizeHostname(hostnameRaw);
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    return true;
  }
  if (hostname === "::1") return true;
  const ipv4 = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const first = Number(ipv4[1]);
    const second = Number(ipv4[2]);
    return (
      first === 127 ||
      first === 10 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168)
    );
  }
  return /^f[cd][0-9a-f]{2}:/i.test(hostname);
}

function isBlockedHost(hostnameRaw: string): boolean {
  const hostname = normalizeHostname(hostnameRaw);
  if (
    hostname === "metadata.google.internal" ||
    hostname === "100.100.100.200" ||
    hostname === "0.0.0.0" ||
    hostname === "::" ||
    hostname === "fd00:ec2::254" ||
    /^fd00:0?ec2:(?:0:){5}254$/.test(hostname)
  ) {
    return true;
  }
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  return /^fe[89ab][0-9a-f]:/i.test(hostname);
}

/**
 * 本地端点只允许 loopback/私有网段走 http；公网主机必须 https；
 * link-local/云元数据地址（如 169.254.169.254）始终拒绝，URL 内嵌凭据也拒绝。
 */
function isValidLocalBaseUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (!parsed.hostname || parsed.username || parsed.password) return false;
  if (isBlockedHost(parsed.hostname)) return false;
  return isLoopbackOrPrivateHost(parsed.hostname) || parsed.protocol === "https:";
}

/** 选中供应商表单的进入动效：淡入 + 小幅上滑；减少动态偏好时不播放位移（initial: false）。 */
function resolveLocalFormMotion(prefersReducedMotion: boolean) {
  if (prefersReducedMotion) {
    return {
      initial: false as const,
      animate: { opacity: 1, y: 0, transition: { duration: 0 } },
    };
  }
  return {
    initial: { opacity: 0, y: 8 },
    animate: {
      opacity: 1,
      y: 0,
      transition: {
        duration: LOCAL_FORM_ENTER_DURATION_SECONDS,
        ease: LOCAL_FORM_ENTER_EASING,
      },
    },
  };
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
  const [baseUrlValue, setBaseUrlValue] = useState("");
  const localHintId = useId();
  const localFormMotion = resolveLocalFormMotion(useReducedMotion() === true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const providerSettingsState = providerSettingsRead.state;
  const templates = useMemo(() => {
    if (providerSettingsState.status !== "ready") return [];
    const zhOrEn = toZhOrEnLocale(locale);
    return (
      providerSettingsState.view.providerTemplates
        // 需要登录（loginKind）的供应商走 ProviderLoginSection，不在 API Key 列表里出现；
        // 本地供应商是 keyless 的（无远端 Key），单独放行，选中后走端点子表单而非必填 Key。
        .filter(
          (template) =>
            template.templateId === LOCAL_PROVIDER_TEMPLATE_ID ||
            (isApiKeyAccess(template.config.access) && template.config.loginKind == null),
        )
        .map((template) => ({
          template,
          label: resolveProviderTemplateName(template.templateId, template, zhOrEn),
        }))
        .toSorted((left, right) => left.label.localeCompare(right.label, locale))
    );
  }, [providerSettingsState, locale]);

  const normalizedQuery = query.trim().toLocaleLowerCase(locale);
  const visible = normalizedQuery
    ? templates.filter(
        ({ template, label }) =>
          label.toLocaleLowerCase(locale).includes(normalizedQuery) ||
          template.templateId.toLowerCase().includes(normalizedQuery),
      )
    : templates;
  const selected = templates.find(({ template }) => template.templateId === selectedTemplateId);
  const selectedAccess = selected?.template.config.access;
  const apiKeyUrl = isApiKeyAccess(selectedAccess) ? selectedAccess.apiKeyManagementUrl : undefined;
  const isLocalSelected = selected?.template.templateId === LOCAL_PROVIDER_TEMPLATE_ID;

  const connect = async () => {
    if (!selected) return;
    const isLocal = selected.template.templateId === LOCAL_PROVIDER_TEMPLATE_ID;
    const apiKey = apiKeyValue.trim();
    const baseUrl = baseUrlValue.trim();
    if (!isLocal && !apiKey) {
      setError(intl.formatMessage({ id: "login.apiKey.emptyError" }));
      return;
    }
    if (isLocal) {
      if (!baseUrl) {
        setError(intl.formatMessage({ id: "login.local.emptyBaseUrlError" }));
        return;
      }
      if (!isValidLocalBaseUrl(baseUrl)) {
        setError(intl.formatMessage({ id: "login.local.invalidBaseUrlError" }));
        return;
      }
    }
    setSaving(true);
    setError(null);
    try {
      const view = await providerSettingsService.getView();
      const template = view.providerTemplates.find(
        (item) => item.templateId === selected.template.templateId,
      );
      if (!template || (!isLocal && !isApiKeyAccess(template.config.access))) {
        setError(
          intl.formatMessage(
            { id: "login.apiKey.providerMissingError" },
            { provider: selected.label },
          ),
        );
        return;
      }
      const templateAccess = template.config.access;
      // 本地 keyless：填了 Key 时按 api-key 访问保存（模板非 api-key 型时改用 api-key 型）；
      // 未填则省略 access，不造无 Key 的 api-key 访问。
      const access = apiKey
        ? {
            type: isApiKeyAccess(templateAccess) ? templateAccess.type : ("api-key" as const),
            apiKey,
          }
        : undefined;
      // 本地端点跳过 Key 校验（keyless 语义）：校验走模板默认端点、与用户填的 baseUrl 无关，
      // 把 Key 发去默认端点反而会绕过/误拒，故本地不走 validateProviderApiKey。
      if (apiKey && !isLocal) {
        const validation = await validateProviderApiKey(kanbanosAgentService, {
          providerId: template.templateId,
          apiKey,
        });
        if (!validation.ok) {
          setError(
            intl.formatMessage(
              { id: validation.messageId ?? "login.apiKey.saveError" },
              validation.values ?? {},
            ),
          );
          return;
        }
      }

      const created = await providerSettingsService.createPersonalProvider({
        templateId: template.templateId,
        initialConfig: {
          ...(access ? { access } : {}),
          ...(isLocal ? { api: { ...(template.config.api ?? {}), baseUrl } } : {}),
        },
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

  if (selected) {
    return (
      <motion.form
        noValidate
        initial={localFormMotion.initial}
        animate={localFormMotion.animate}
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
        {isLocalSelected ? (
          <>
            <label className="flex flex-col gap-1.5 text-ui-sm text-foreground-subtle">
              {intl.formatMessage(
                { id: "login.local.baseUrlLabel" },
                { provider: selected.label },
              )}
              <Input
                type="text"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                value={baseUrlValue}
                disabled={saving}
                onChange={(event) => setBaseUrlValue(event.target.value)}
                placeholder={intl.formatMessage({ id: "login.local.baseUrlPlaceholder" })}
                aria-describedby={localHintId}
                data-testid="provider-onboarding-local-base-url"
              />
            </label>
            <p
              id={localHintId}
              role="status"
              aria-live="polite"
              className="text-ui-sm text-foreground-subtle"
            >
              {intl.formatMessage({ id: "login.local.hint" })}
            </p>
          </>
        ) : null}
        <label className="flex flex-col gap-1.5 text-ui-sm text-foreground-subtle">
          {intl.formatMessage(
            { id: isLocalSelected ? "login.local.apiKeyLabel" : "login.otherProviders.apiKeyLabel" },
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
              setBaseUrlValue("");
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
      </motion.form>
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
                onClick={() => {
                  setSelectedTemplateId(template.templateId);
                  // 本地模板不预填模板端点：模板值可能被改成远端/内网地址，始终用本地默认。
                  setBaseUrlValue(
                    template.templateId === LOCAL_PROVIDER_TEMPLATE_ID
                      ? LOCAL_DEFAULT_BASE_URL
                      : (template.config.api?.baseUrl ?? LOCAL_DEFAULT_BASE_URL),
                  );
                }}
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
      <ProviderLoginSection normalizedQuery={normalizedQuery} locale={locale} />
      <MuseAiBridgeSection variant="onboarding" />
    </div>
  );
}
