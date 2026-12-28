import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  isApiKeyAccess,
  isLoopbackLocalBaseUrl,
  normalizeLocalBaseUrl as normalizeSharedLocalBaseUrl,
  resolveProviderTemplateName,
} from "@kanbanos/provider";
import {
  type KanbanOSProviderLoginCatalogProvider,
  OFFICIAL_PROVIDER_TEMPLATE_IDS,
  toZhOrEnLocale,
} from "@kanbanos/shared";
import { ArrowLeftIcon, LoaderCircle, PlusIcon, SearchIcon, TriangleAlertIcon } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useProviderSettingsView } from "@/hooks/useProviderSettingsView.js";
import { useServices } from "@/hooks/useServices.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { resolveProviderAvailabilityState } from "@/lib/modelProviderAvailability.js";
import { logger } from "@/logger.js";
import { buildLoginApiKeyDefaultModelPreferenceFromSelection } from "@/login/LoginApiKeyForm.helpers.js";
import {
  CustomProviderFields,
  EMPTY_CUSTOM_PROVIDER,
  findCustomProviderError,
} from "@/login/CustomProviderFields.js";
import { focusOnMount, ProviderCredentialAlert } from "@/login/ProviderCredentialAlert.js";
import { ProviderLoginForm } from "@/login/ProviderLoginForm.js";
import { ProviderEnvPinNotice } from "@/login/ProviderEnvPinNotice.js";
import { providerEnvPins } from "@/login/providerEnvPins.js";
import {
  filterLoginProviders,
  ProviderLoginButtons,
  ProviderLoginCatalogStatus,
  useProviderLoginCatalog,
} from "@/login/ProviderLoginSection.js";
import {
  type ProviderCredentialCheck,
  validateProviderCredential,
} from "@/login/providerCredentialValidation.js";
import { MuseAiBridgeSection } from "@/settings/MuseAiBridgeSection.js";
import { useRecordProviderSetupStatus } from "@/settings/ProviderResume.js";
import { ProviderLogo } from "@/settings/model-provider-section/ProviderLogo.js";
import { useKanbanOSStore } from "@/store/StoreProvider.js";

interface ProviderOnboardingFormProps {
  onCancel: () => void;
  onSaved: () => void | Promise<void>;
  /** 提供时列表页显示“跳过”；记录 skipped 由调用方负责。 */
  onSkipped?: () => void | Promise<void>;
}

/** 本地（keyless）供应商模板 id；其端点没有远端 Key，保存时只要求填写 baseUrl。 */
const LOCAL_PROVIDER_TEMPLATE_ID = "local";
/** 自定义 OpenAI 兼容端点的步骤 id（不是模板 id）。 */
const CUSTOM_STEP_ID = "custom-openai-compatible";
/**
 * 推荐组里的主要登录供应商（仅展示目录中受支持者）。
 * 修复根因：github-copilot 没有 Built-in 模板，登录后不会创建任何供应商，补上模板前不进推荐组。
 */
const MAIN_LOGIN_PROVIDER_IDS: readonly string[] = ["openai-codex", "xai-oauth", "kimi-code"];
const LOCAL_FORM_ENTER_DURATION_SECONDS = 0.18;
const LOCAL_FORM_ENTER_EASING = [0.23, 1, 0.32, 1] as const;

/**
 * 本地端点只允许字面 loopback/私有 IP 或 localhost/*.localhost（http/https 均可；
 * *.localhost 仅可作 keyless 本地端点，API Key 仍只允许裸 localhost/字面 loopback），
 * 与服务端共用同一份校验（normalizeSharedLocalBaseUrl）；URL 内嵌凭据与
 * query/fragment 也拒绝。只返回校验后的规范 URL。
 */
function normalizeLocalBaseUrl(value: string): string | null {
  return normalizeSharedLocalBaseUrl(value);
}

const ITEM_CLASS_NAME =
  "flex min-h-12 w-full min-w-0 items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none";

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
 * 首次启动的“更多供应商”步骤：推荐组在前，其后是全部 API Key / 自定义 / 登录供应商，可搜索。
 * 保存路径与 LoginApiKeyForm 相同（createPersonalProvider + markApiKeyLoginSuccess），
 * 只是供应商不再限于 zai/bigmodel；凭据只经由 provider settings service 落盘，不进日志。
 * 规格：specs/provider-onboarding.md。
 */
export function ProviderOnboardingForm({
  onCancel,
  onSaved,
  onSkipped,
}: ProviderOnboardingFormProps) {
  const { intl, locale } = useKanbanOSIntl();
  const platform = usePlatform();
  const { kanbanosAgentService, modelSelectionService, providerSettingsService } = useServices();
  const recordProviderSetupStatus = useRecordProviderSetupStatus();
  const markApiKeyLoginSuccess = useKanbanOSStore((state) => state.markApiKeyLoginSuccess);
  const providerSettingsRead = useProviderSettingsView();
  const [query, setQuery] = useState("");
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [apiKeyValue, setApiKeyValue] = useState("");
  const [baseUrlValue, setBaseUrlValue] = useState("");
  const [localModelId, setLocalModelId] = useState("");
  const localHintId = useId();
  const localFormMotion = resolveLocalFormMotion(useReducedMotion() === true);
  const [custom, setCustom] = useState(EMPTY_CUSTOM_PROVIDER);
  const [selectedLoginId, setSelectedLoginId] = useState<string | null>(null);
  /** 最近一次登录成功却没有得到可用供应商时的供应商名称；用于在列表里说明原因。 */
  const [unusableLoginName, setUnusableLoginName] = useState<string | null>(null);
  const loginCatalog = useProviderLoginCatalog();
  /** 已保存但需要环境变量 pin 的供应商：停在提示页，点“完成”后才结束本步。 */
  const [savedPinned, setSavedPinned] = useState<{
    readonly providerId: string;
    readonly templateId: string;
  } | null>(null);
  const [progress, setProgress] = useState<"idle" | "validating" | "saving">("idle");
  const busy = progress !== "idle";
  const [skipping, setSkipping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState<Exclude<ProviderCredentialCheck, { status: "ok" }> | null>(
    null,
  );
  const clearFeedback = () => {
    setError(null);
    setCheck(null);
  };
  // F-12: a click selection sets baseUrlValue itself (prefill/empty);
  // any other selectedTemplateId change (keyboard/programmatic) must
  // clear a stale baseUrlValue instead of silently reusing it.
  // F-11: key the guard by selection id, not a consumed-once boolean, so a
  // StrictMode double-effect second run still skips clearing the prefill.
  const clickHandledSelectionRef = useRef<string | null | undefined>(undefined);
  const previousSelectionRef = useRef<string | null>(null);
  useEffect(() => {
    // F-12: consume the click-handled marker once and reset it; track the
    // previous selection so a StrictMode double-effect rerun (prev ===
    // current) cannot clear the click prefill, while a later
    // keyboard/programmatic (re)selection of the same id does clear.
    if (previousSelectionRef.current === selectedTemplateId) return;
    previousSelectionRef.current = selectedTemplateId;
    // F-12: any deselection clears a leaked click marker.
    if (selectedTemplateId === null) clickHandledSelectionRef.current = undefined;
    if (clickHandledSelectionRef.current === selectedTemplateId) {
      clickHandledSelectionRef.current = undefined;
      return;
    }
    setBaseUrlValue("");
    // F-9: a key typed for provider A must never be sent with provider B.
    setApiKeyValue("");
    setLocalModelId("");
  }, [selectedTemplateId]);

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

  /** API Key 保存与登录完成共用；登录协议不回报供应商 id，此时 providerId 为 null。 */
  const finishSave = async (providerId: string | null) => {
    markApiKeyLoginSuccess(
      providerId === null
        ? null
        : buildLoginApiKeyDefaultModelPreferenceFromSelection(
            await modelSelectionService.getView(),
            providerId,
          ),
    );
    // 有可用供应商才记 completed，否则记 partial；写失败不影响已保存的供应商。
    await recordProviderSetupStatus();
    await onSaved();
  };

  // 根因修复：登录表单以前没接完成回调，首启登录成功后既不记录步骤状态也不离开本步。
  const finishLogin = async (login: KanbanOSProviderLoginCatalogProvider) => {
    let addedNoProvider = false;
    // 根因：刷新与读视图曾共用一个 try，读视图失败被记成“刷新失败”。两者任一失败都无法断定
    // “没有新增供应商”（刷新失败时视图仍是旧值），按原流程结束本步。
    let refreshed = false;
    try {
      // 登录由 CLI 落盘，先刷新本进程的供应商视图，否则可用性仍是旧值。
      await providerSettingsService.refresh("provider-login");
      refreshed = true;
    } catch (cause) {
      logger.warn("[provider-onboarding] 登录后刷新供应商失败", { error: String(cause) });
    }
    if (refreshed) {
      try {
        addedNoProvider = !resolveProviderAvailabilityState({
          modelSelectionView: await modelSelectionService.getView(),
        }).hasUsableProvider;
      } catch (cause) {
        logger.warn("[provider-onboarding] 登录后读取模型选择视图失败", { error: String(cause) });
      }
    }
    // 修复根因：没有模板的登录不会创建供应商，以前仍关闭本步，用户进入应用后没有可用模型也没有说明。
    if (addedNoProvider) {
      await recordProviderSetupStatus();
      setUnusableLoginName(login.name);
      setSelectedLoginId((current) => (current === login.id ? null : current));
      return;
    }
    await finishSave(null);
  };

  // 跳过按钮在调用方完成前禁用，避免连点重复记录与重复结束登录入口。
  const skip = async () => {
    setSkipping(true);
    try {
      await onSkipped?.();
    } catch (cause) {
      logger.error("[provider-onboarding] 跳过供应商步骤失败", { error: String(cause) });
    } finally {
      setSkipping(false);
    }
  };

  /** 返回 true 表示可以继续保存；否则提示已写入 check。 */
  const passesValidation = async (providerId: string, fields: Record<string, string>) => {
    setProgress("validating");
    const result = await validateProviderCredential(kanbanosAgentService, { providerId, fields });
    if (result.status !== "ok") {
      setCheck(result);
      return false;
    }
    setProgress("saving");
    return true;
  };

  const failSave = (templateId: string, saveError: unknown) => {
    // 只记录模板 id 与错误，API Key 不进入日志。
    logger.error("[provider-onboarding] 保存 API Key provider 失败", {
      templateId,
      error: saveError,
    });
    setError(
      intl.formatMessage(
        { id: "login.apiKey.saveError" },
        { error: saveError instanceof Error ? saveError.message : String(saveError) },
      ),
    );
  };

  /** 给刚创建的供应商添加首个模型；失败时回滚供应商。 */
  const addFirstModel = async (providerId: string, modelId: string) => {
    try {
      // 没有模型的供应商不算可用，首启门槛会重新拦住用户。
      await providerSettingsService.addPersonalModel(providerId, modelId, {}, true);
    } catch (modelError) {
      // 不留下半成品供应商，用户修正后重新提交即可。
      await providerSettingsService.deletePersonalProvider(providerId);
      throw modelError;
    }
  };

  const connectCustom = async (skipValidation: boolean) => {
    clearFeedback();
    const invalidId = findCustomProviderError(custom);
    if (invalidId) {
      setError(intl.formatMessage({ id: invalidId }));
      return;
    }
    const apiKey = custom.apiKey.trim();
    const baseUrl = custom.baseUrl.trim();
    const { apiFormat } = custom;
    setProgress("saving");
    try {
      if (!skipValidation && !(await passesValidation("custom", { apiKey, baseUrl, apiFormat }))) {
        return;
      }
      const created = await providerSettingsService.createPersonalProvider({
        providerName: custom.name.trim(),
        initialConfig: {
          access: { type: "api-key", apiKey },
          api: { type: apiFormat, baseUrl },
        },
      });
      await addFirstModel(created.providerId, custom.modelId.trim());
      await finishSave(created.providerId);
    } catch (saveError) {
      failSave("custom", saveError);
    } finally {
      setProgress("idle");
    }
  };

  const connect = async (skipValidation = false) => {
    if (selectedTemplateId === CUSTOM_STEP_ID) {
      await connectCustom(skipValidation);
      return;
    }
    if (!selected) return;
    const isLocal = selected.template.templateId === LOCAL_PROVIDER_TEMPLATE_ID;
    const apiKey = apiKeyValue.trim();
    const baseUrl = baseUrlValue.trim();
    const modelId = localModelId.trim();
    clearFeedback();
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
      // Optional local API key is only sent to loopback endpoints (server
      // re-checks); refuse private-LAN endpoints here so a hostile local
      // service cannot harvest a reused key.
      if (apiKey && !isLoopbackLocalBaseUrl(normalizedBaseUrl)) {
        setError(intl.formatMessage({ id: "login.local.apiKeyLoopbackError" }));
        return;
      }
      if (!modelId) {
        setError(intl.formatMessage({ id: "login.custom.emptyModelError" }));
        return;
      }
    }
    setProgress("saving");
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
      // F-77/F-20: the loopback-only key guard above already ran on this
      // same immutable normalizedBaseUrl before setProgress; every
      // return in this try is covered by the finally that resets progress.
      const access =
        apiKey && isApiKeyAccess(templateAccess)
          ? { type: templateAccess.type, apiKey }
          : apiKey && isLocal
            ? { type: "api-key" as const, apiKey }
            : undefined;
      // 本地端点跳过 Key 校验（keyless 语义）：校验走模板默认端点、与用户填的 baseUrl 无关，
      // 把 Key 发去默认端点反而会绕过/误拒，故本地不走 validateProviderCredential。
      if (
        apiKey &&
        !isLocal &&
        !skipValidation &&
        !(await passesValidation(template.templateId, { apiKey }))
      ) {
        return;
      }

      const created = await providerSettingsService.createPersonalProvider({
        templateId: template.templateId,
        initialConfig: {
          ...(access ? { access } : {}),
          ...(isLocal
            ? { api: { ...(template.config.api ?? {}), baseUrl: normalizedBaseUrl } }
            : {}),
        },
      });
      // 修复根因：本地模板没有内置模型，以前建出的供应商被解析器丢弃，登录入口随即无说明地重新打开。
      if (isLocal) await addFirstModel(created.providerId, modelId);
      if (providerEnvPins(template.templateId) !== undefined) {
        setSavedPinned({ providerId: created.providerId, templateId: template.templateId });
        return;
      }
      await finishSave(created.providerId);
    } catch (saveError) {
      failSave(selected.template.templateId, saveError);
    } finally {
      setProgress("idle");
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

  if (savedPinned) {
    const done = async () => {
      setProgress("saving");
      try {
        await finishSave(savedPinned.providerId);
      } catch (saveError) {
        failSave(savedPinned.templateId, saveError);
      } finally {
        setProgress("idle");
      }
    };
    return (
      <div className="flex flex-col gap-3" data-testid="provider-onboarding-env-pins">
        <p className="text-ui-base text-foreground" role="status">
          {intl.formatMessage({ id: "login.providers.completeTitle" })}
        </p>
        <ProviderEnvPinNotice providerId={savedPinned.templateId} />
        {error ? (
          <ProviderCredentialAlert testId="provider-onboarding-save-error" message={error} />
        ) : null}
        <Button
          ref={focusOnMount}
          type="button"
          variant="default"
          className="h-10"
          disabled={busy}
          onClick={() => void done()}
        >
          {intl.formatMessage({ id: "login.providers.done" })}
        </Button>
      </div>
    );
  }

  const selectedLogin = loginCatalog.providers.find((entry) => entry.id === selectedLoginId);
  if (selectedLogin) {
    return (
      <ProviderLoginForm
        provider={selectedLogin}
        onBack={() => setSelectedLoginId(null)}
        onComplete={() => finishLogin(selectedLogin)}
        holdForEnvPins
      />
    );
  }

  const isCustomSelected = selectedTemplateId === CUSTOM_STEP_ID;
  if (selected || isCustomSelected) {
    return (
      <motion.form
        initial={isLocalSelected ? localFormMotion.initial : false}
        animate={isLocalSelected ? localFormMotion.animate : { opacity: 1, y: 0 }}
        className="flex flex-col gap-3"
        data-testid="provider-onboarding-key-form"
        aria-busy={busy}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void connect();
        }}
      >
        <div className="flex items-center gap-3">
          {selected ? (
            <span className="flex size-9 shrink-0 items-center justify-center">
              <ProviderLogo logo={selected.template.config.logo} className="size-8" />
            </span>
          ) : null}
          <h2 className="min-w-0 flex-1 truncate text-ui-base font-medium text-foreground">
            {selected?.label ?? intl.formatMessage({ id: "login.otherProviders.custom" })}
          </h2>
        </div>
        <ProviderEnvPinNotice providerId={selected?.template.templateId} />
        {isCustomSelected ? (
          <CustomProviderFields
            values={custom}
            readOnly={busy}
            onChange={(values) => {
              clearFeedback();
              setCustom(values);
            }}
          />
        ) : null}
        {selected && isLocalSelected ? (
          <>
            <label className="flex flex-col gap-1.5 text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "login.local.baseUrlLabel" }, { provider: selected.label })}
              <Input
                ref={focusOnMount}
                type="text"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                required
                value={baseUrlValue}
                readOnly={busy}
                onChange={(event) => {
                  clearFeedback();
                  setBaseUrlValue(event.target.value);
                }}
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
            <label className="flex flex-col gap-1.5 text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "login.local.modelIdLabel" }, { provider: selected.label })}
              <Input
                type="text"
                autoComplete="off"
                spellCheck={false}
                required
                value={localModelId}
                readOnly={busy}
                onChange={(event) => {
                  clearFeedback();
                  setLocalModelId(event.target.value);
                }}
                placeholder={intl.formatMessage({ id: "login.local.modelIdPlaceholder" })}
                data-testid="provider-onboarding-local-model-id"
              />
            </label>
          </>
        ) : null}
        {selected ? (
          <label className="flex flex-col gap-1.5 text-ui-sm text-foreground-subtle">
            {intl.formatMessage(
              {
                id: isLocalSelected
                  ? "login.local.apiKeyLabel"
                  : "login.otherProviders.apiKeyLabel",
              },
              { provider: selected.label },
            )}
            <Input
              ref={isLocalSelected ? undefined : focusOnMount}
              type="password"
              autoComplete="off"
              spellCheck={false}
              required={!isLocalSelected}
              value={apiKeyValue}
              readOnly={busy}
              onChange={(event) => {
                clearFeedback();
                setApiKeyValue(event.target.value);
              }}
              data-testid="provider-onboarding-api-key"
            />
          </label>
        ) : null}
        {apiKeyUrl ? (
          <button
            type="button"
            className="self-start text-ui-sm text-brand underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => platform.openExternal(apiKeyUrl)}
          >
            {intl.formatMessage({ id: "login.otherProviders.getKey" })}
          </button>
        ) : null}
        {busy ? (
          <p className="text-ui-sm text-foreground-subtle" role="status">
            {intl.formatMessage({
              id: progress === "validating" ? "login.apiKey.validating" : "login.apiKey.saving",
            })}
          </p>
        ) : null}
        {error ? (
          <ProviderCredentialAlert testId="provider-onboarding-save-error" message={error} />
        ) : null}
        {check ? (
          <ProviderCredentialAlert
            testId="provider-onboarding-save-error"
            message={intl.formatMessage({ id: check.messageId }, check.values ?? {})}
            {...(check.status === "unverified"
              ? {
                  unverified: {
                    onRetry: () => void connect(),
                    onSaveAnyway: () => void connect(true),
                  },
                }
              : {})}
          />
        ) : null}
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            className="h-10 flex-1"
            disabled={busy}
            onClick={() => {
              clickHandledSelectionRef.current = undefined;
              setSelectedTemplateId(null);
              setApiKeyValue("");
              setBaseUrlValue("");
              setLocalModelId("");
              setCustom(EMPTY_CUSTOM_PROVIDER);
              clearFeedback();
            }}
          >
            {intl.formatMessage({ id: "login.otherProviders.back" })}
          </Button>
          <Button type="submit" variant="default" className="h-10 flex-1" disabled={busy}>
            {busy ? (
              <LoaderCircle
                className="size-4 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : null}
            {intl.formatMessage({ id: "login.otherProviders.connect" })}
          </Button>
        </div>
      </motion.form>
    );
  }

  const searching = normalizedQuery !== "";
  // 推荐组只在未搜索时出现；搜索时所有匹配项合并进一个列表。
  const curatedTemplates = OFFICIAL_PROVIDER_TEMPLATE_IDS.flatMap((id) =>
    templates.filter(({ template }) => template.templateId === id),
  );
  const curatedLogins = MAIN_LOGIN_PROVIDER_IDS.flatMap((id) =>
    loginCatalog.providers.filter((entry) => entry.id === id && entry.supported),
  );
  const listedTemplates = searching
    ? visible
    : visible.filter(
        ({ template }) => !OFFICIAL_PROVIDER_TEMPLATE_IDS.includes(template.templateId),
      );
  const listedLogins = searching
    ? filterLoginProviders(loginCatalog.providers, normalizedQuery, locale)
    : loginCatalog.providers.filter((entry) => !curatedLogins.includes(entry));
  // 根因修复：以前只看 API Key 模板，登录供应商有匹配时仍显示“没有匹配”。
  const noResults =
    searching &&
    visible.length === 0 &&
    listedLogins.length === 0 &&
    loginCatalog.status !== "loading";

  const openLogin = (providerId: string) => {
    setUnusableLoginName(null);
    setSelectedLoginId(providerId);
  };

  const openTemplate = (templateId: string, templateBaseUrl: string) => {
    setUnusableLoginName(null);
    clickHandledSelectionRef.current = templateId;
    setSelectedTemplateId(templateId);
    // F-9: clear any key typed for the previously selected provider.
    setApiKeyValue("");
    setLocalModelId("");
    setBaseUrlValue(templateBaseUrl);
    clearFeedback();
  };

  const renderTemplate = ({ template, label }: (typeof templates)[number]) => (
    <li
      key={template.templateId}
      className="[contain-intrinsic-size:auto_52px] [content-visibility:auto]"
    >
      <button
        type="button"
        data-testid={`provider-onboarding-item-${template.templateId}`}
        onClick={() => {
          // 预填模板的已配置端点：本地模板仅在模板值通过本地校验时预填，
          // 模板没有 baseUrl 时留空让用户填写，不再静默回退到 11434 默认端口。
          // F-9: non-local baseUrl is neither shown nor sent, so
          // prefill only the local template's validated value.
          const templateBaseUrl = template.config.api?.baseUrl;
          openTemplate(
            template.templateId,
            template.templateId === LOCAL_PROVIDER_TEMPLATE_ID && templateBaseUrl
              ? (normalizeLocalBaseUrl(templateBaseUrl) ?? "")
              : "",
          );
        }}
        className={ITEM_CLASS_NAME}
      >
        <span className="flex size-8 shrink-0 items-center justify-center">
          <ProviderLogo logo={template.config.logo} className="size-7" />
        </span>
        <span className="min-w-0 flex-1 truncate text-ui-base text-foreground">{label}</span>
      </button>
    </li>
  );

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
          ref={focusOnMount}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={intl.formatMessage({ id: "login.otherProviders.search" })}
          aria-label={intl.formatMessage({ id: "login.otherProviders.search" })}
          className="pl-9"
          data-testid="provider-onboarding-search"
        />
      </div>
      {/* 放在搜索框之后：两者同时挂载时焦点落在提示上。 */}
      {unusableLoginName === null ? null : (
        <ProviderCredentialAlert
          testId="provider-onboarding-login-no-provider"
          message={intl.formatMessage(
            { id: "login.providers.noProviderAdded" },
            { provider: unusableLoginName },
          )}
        />
      )}
      {searching ? null : (
        <section className="flex flex-col gap-1.5" data-testid="provider-onboarding-curated">
          <h3 className="text-ui-sm font-medium text-foreground-subtle">
            {intl.formatMessage({ id: "login.otherProviders.curated" })}
          </h3>
          <ul className="flex flex-col gap-1.5" role="list">
            {curatedTemplates.map(renderTemplate)}
            <ProviderLoginButtons providers={curatedLogins} onSelect={openLogin} />
          </ul>
        </section>
      )}
      {noResults ? (
        <p
          className="py-4 text-center text-ui-sm text-foreground-subtle"
          role="status"
          data-testid="provider-onboarding-no-results"
        >
          {intl.formatMessage({ id: "login.otherProviders.noResults" })}
        </p>
      ) : null}
      {listedTemplates.length > 0 || !searching ? (
        <section className="flex flex-col gap-1.5">
          {searching ? null : (
            <h3 className="text-ui-sm font-medium text-foreground-subtle">
              {intl.formatMessage({ id: "login.otherProviders.all" })}
            </h3>
          )}
          <ul className="flex max-h-72 flex-col gap-1.5 overflow-y-auto" role="list">
            {searching ? null : (
              <li>
                <button
                  type="button"
                  data-testid="provider-onboarding-item-custom-openai-compatible"
                  onClick={() => openTemplate(CUSTOM_STEP_ID, "")}
                  className={ITEM_CLASS_NAME}
                >
                  <span className="flex size-8 shrink-0 items-center justify-center">
                    <PlusIcon className="size-4" aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-ui-base text-foreground">
                    {intl.formatMessage({ id: "login.otherProviders.custom" })}
                  </span>
                </button>
              </li>
            )}
            {listedTemplates.map(renderTemplate)}
          </ul>
        </section>
      ) : null}
      <ProviderLoginCatalogStatus catalog={loginCatalog} />
      {listedLogins.length > 0 ? (
        <div className="flex flex-col gap-1.5" data-testid="provider-login-section">
          <h3 className="text-ui-sm font-medium text-foreground-subtle">
            {intl.formatMessage({ id: "login.providers.title" })}
          </h3>
          <ul className="flex max-h-56 flex-col gap-1.5 overflow-y-auto" role="list">
            <ProviderLoginButtons providers={listedLogins} onSelect={openLogin} />
          </ul>
        </div>
      ) : null}
      <MuseAiBridgeSection variant="onboarding" />
      {onSkipped ? (
        <Button
          type="button"
          variant="ghost"
          className="h-10"
          disabled={skipping}
          onClick={() => void skip()}
          data-testid="provider-onboarding-skip"
        >
          {intl.formatMessage({ id: "login.skip" })}
        </Button>
      ) : null}
    </div>
  );
}
