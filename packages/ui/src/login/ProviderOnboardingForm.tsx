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

function stripHostDecorations(hostnameRaw: string): string {
  return hostnameRaw.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function parseIpv4(hostname: string): readonly number[] | null {
  const parts = hostname.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  return octets.every((octet) => octet >= 0 && octet <= 255) ? octets : null;
}

/** Expand every IPv6 spelling (compressed, expanded, mapped/compatible dotted tail) to 8 groups. */
function parseIpv6Groups(hostnameRaw: string): readonly number[] | null {
  let hostname = hostnameRaw;
  const dottedTail = hostname.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dottedTail) {
    const octets = parseIpv4(dottedTail[1]);
    if (!octets || dottedTail.index === 0 || hostname[dottedTail.index - 1] !== ":") return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    hostname = `${hostname.slice(0, dottedTail.index)}${hi}:${lo}`;
  }
  const halves = hostname.split("::");
  if (halves.length > 2) return null;
  const parseHalf = (half: string): number[] | null => {
    if (half === "") return [];
    const groups = half.split(":").map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : Number.NaN));
    return groups.every((group) => !Number.isNaN(group)) ? groups : null;
  };
  const left = parseHalf(halves[0] ?? "");
  const right = halves.length === 2 ? parseHalf(halves[1] ?? "") : null;
  if (!left || (halves.length === 2 && !right)) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - (right?.length ?? 0);
  return missing >= 1 ? [...left, ...Array<number>(missing).fill(0), ...(right ?? [])] : null;
}

type IpClass = "blocked" | "local" | "other";

function classifyIpv4(octets: readonly number[]): IpClass {
  const [a, b, c] = octets as [number, number, number, number];
  if (
    a === 0 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19))
  ) {
    return "blocked";
  }
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    ? "local"
    : "other";
}

function classifyIpv6(groups: readonly number[]): IpClass {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
  const embedded = [g6 >> 8, g6 & 255, g7 >> 8, g7 & 255];
  if (groups.every((group) => group === 0)) return "blocked";
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
    return "local";
  }
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d classify by the embedded IPv4.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
    return classifyIpv4(embedded);
  }
  if ((g0 & 0xffc0) === 0xfe80) return "blocked";
  // Multicast ff00::/8 and discard-only 0100::/8 are prefix ranges, not single groups.
  if ((g0 & 0xff00) === 0xff00 || (g0 & 0xff00) === 0x0100) return "blocked";
  if (g0 === 0xfd00 && g1 === 0x0ec2 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0x254) {
    return "blocked";
  }
  return (g0 & 0xfe00) === 0xfc00 ? "local" : "other";
}

function classifyHost(hostnameRaw: string): IpClass | "name" {
  const hostname = stripHostDecorations(hostnameRaw);
  const ipv4 = parseIpv4(hostname);
  if (ipv4) return classifyIpv4(ipv4);
  if (hostname.includes(":")) {
    const groups = parseIpv6Groups(hostname);
    return groups ? classifyIpv6(groups) : "blocked";
  }
  return "name";
}

function isBlockedHost(hostnameRaw: string): boolean {
  const hostname = stripHostDecorations(hostnameRaw);
  if (
    hostname === "metadata.google.internal" ||
    hostname === "metadata" ||
    hostname === "instance-data"
  ) {
    return true;
  }
  const classification = classifyHost(hostnameRaw);
  return classification === "blocked";
}

function isLocalHost(hostnameRaw: string): boolean {
  const hostname = stripHostDecorations(hostnameRaw);
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname === "home.arpa" ||
    hostname.endsWith(".home.arpa")
  ) {
    return true;
  }
  return classifyHost(hostnameRaw) === "local";
}

/**
 * 本地端点只允许字面 loopback/私有 IP 或 localhost/.local/.home.arpa 名称（http/https 均可）；
 * 公网 DNS 名（含 https）不放行，避免其解析/重定向到内网或元数据地址；link-local/云元数据、
 * CGNAT、组播等始终拒绝，URL 内嵌凭据与 query/fragment 也拒绝。只返回校验后的规范 URL。
 */
function normalizeLocalBaseUrl(value: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  if (isBlockedHost(parsed.hostname) || !isLocalHost(parsed.hostname)) return null;
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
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
    let normalizedBaseUrl = baseUrl;
    if (isLocal) {
      if (!baseUrl) {
        setError(intl.formatMessage({ id: "login.local.emptyBaseUrlError" }));
        return;
      }
      const normalized = normalizeLocalBaseUrl(baseUrl);
      if (!normalized) {
        setError(intl.formatMessage({ id: "login.local.invalidBaseUrlError" }));
        return;
      }
      normalizedBaseUrl = normalized;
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
      // 保存可选 Key：模板为 api-key 型时沿用其 type；本地 keyless 模板则合成 api-key
      // access 而非丢弃用户填写的 Key。非本地模板的 api-key 形状已由上面的守卫保证。
      const access =
        apiKey && isApiKeyAccess(templateAccess)
          ? { type: templateAccess.type, apiKey }
          : apiKey && isLocal
            ? { type: "api-key" as const, apiKey }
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
          ...(isLocal ? { api: { ...(template.config.api ?? {}), baseUrl: normalizedBaseUrl } } : {}),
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
