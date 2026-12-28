import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  KanbanOSProviderLoginBeginResult,
  KanbanOSProviderLoginCatalogProvider,
} from "@kanbanos/shared";
import { ArrowLeftIcon, LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { focusOnMount, ProviderCredentialAlert } from "@/login/ProviderCredentialAlert.js";
import { ProviderEnvPinNotice } from "@/login/ProviderEnvPinNotice.js";
import { providerEnvPins } from "@/login/providerEnvPins.js";
import {
  type ProviderCredentialCheck,
  validateProviderCredential,
} from "@/login/providerCredentialValidation.js";

/** 按密文处理的登录字段。 */
const SECRET_FIELDS: ReadonlySet<string> = new Set([
  "token",
  "apiKey",
  "accessKeyId",
  "secretAccessKey",
  "sessionToken",
]);

export interface ProviderLoginFormProps {
  readonly provider: KanbanOSProviderLoginCatalogProvider;
  readonly onBack: () => void;
  readonly onComplete?: () => void | Promise<void>;
  /**
   * onComplete 会卸载本表单时（首启步骤）设为 true：需要环境变量 pin 的供应商先停在完成页，
   * 用户点“完成”后才回调，避免提示一闪而过。
   */
  readonly holdForEnvPins?: boolean;
}

type LoginPhase =
  | { readonly status: "starting" }
  | {
      readonly status: "waiting";
      readonly login: KanbanOSProviderLoginBeginResult;
      /** begin 必给的授权/验证地址（协议里可选，缺失时按失败处理，不进 waiting）。 */
      readonly verificationUri: string;
      /** 自定义 scheme 重定向（如 vscode://…）：需要用户粘贴回调地址。 */
      readonly manual: boolean;
      readonly intervalSeconds: number;
    }
  | { readonly status: "complete" }
  | { readonly status: "failed"; readonly messageId?: string; readonly detail?: string };

/** 回调地址不是本地 http 回环（http://127.0.0.1 / localhost）时，判定为手动粘贴。 */
function needsManualCallback(verificationUri: string): boolean {
  try {
    const redirect = new URL(verificationUri).searchParams.get("redirect_uri");
    if (redirect === null) return false;
    const scheme = redirect.slice(0, redirect.indexOf(":")).toLowerCase();
    return scheme !== "http" && scheme !== "https";
  } catch {
    return false;
  }
}

function isValidExternalUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

function failureMessageId(status: "expired" | "denied" | "cancelled"): string {
  if (status === "expired") return "login.providers.expired";
  if (status === "denied") return "login.providers.denied";
  return "login.providers.cancelled";
}

/**
 * Provider 登录会话表单（device-code / oauth-code）：开始 → 等待（轮询）→ 完成。
 * 依赖 provider/loginBegin|loginPoll|loginCancel 协议；凭据由 CLI 写入凭据库，这里只显示状态。
 * 规格：specs/provider-onboarding.md。
 */
export function ProviderLoginForm({
  provider,
  onBack,
  onComplete,
  holdForEnvPins = false,
}: ProviderLoginFormProps) {
  const { intl } = useKanbanOSIntl();
  const platform = usePlatform();
  const { kanbanosAgentService } = useServices();
  const [phase, setPhase] = useState<LoginPhase>({ status: "starting" });
  const [callbackUrl, setCallbackUrl] = useState("");
  const [fieldValues, setFieldValues] = useState<Readonly<Record<string, string>>>({});
  const [begun, setBegun] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [validating, setValidating] = useState(false);
  const [check, setCheck] = useState<Exclude<ProviderCredentialCheck, { status: "ok" }> | null>(
    null,
  );
  const requiredFields = useMemo(() => provider.requiredFields ?? [], [provider.requiredFields]);
  const needsFields = requiredFields.length > 0;
  const optionalFields = useMemo(() => provider.optionalFields ?? [], [provider.optionalFields]);
  const formFields = [...requiredFields, ...optionalFields];
  const holdCompletion = holdForEnvPins && providerEnvPins(provider.id) !== undefined;
  const fieldValuesRef = useRef<Readonly<Record<string, string>>>({});
  fieldValuesRef.current = fieldValues;
  const loginIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const completingRef = useRef(false);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  const cancelSession = useCallback(
    (loginId: string) => {
      void kanbanosAgentService.cancelProviderLogin({ loginId }).catch((cause: unknown) => {
        logger.warn("[provider-login] 取消登录会话失败", { error: String(cause) });
      });
    },
    [kanbanosAgentService],
  );

  const completeLogin = useCallback(() => {
    loginIdRef.current = null;
    setPhase({ status: "complete" });
    if (!holdCompletion) void onCompleteRef.current?.();
  }, [holdCompletion]);

  const start = useCallback(
    async (skipValidation = false) => {
      if (provider.authKind === "none" || !provider.supported) return;
      const fields = Object.fromEntries(
        [...requiredFields, ...optionalFields]
          .map((name) => [name, (fieldValuesRef.current[name] ?? "").trim()] as const)
          // 空的可选字段不发送：validate 会把任何空值判为缺失。
          .filter(([name, value]) => value !== "" || requiredFields.includes(name)),
      );
      setCheck(null);
      // 根因修复：凭据录入流程以前不经 provider/validate 就开始登录并写入凭据库。
      if (needsFields && !skipValidation) {
        setValidating(true);
        const result = await validateProviderCredential(kanbanosAgentService, {
          providerId: provider.id,
          fields,
        });
        setValidating(false);
        // 校验期间用户已返回（组件卸载）时不再开始登录，避免遗留会话。
        if (!mountedRef.current) return;
        if (result.status !== "ok") {
          setCheck(result);
          return;
        }
      }
      setBegun(true);
      setPhase({ status: "starting" });
      try {
        const login = await kanbanosAgentService.beginProviderLogin({
          providerId: provider.id,
          authKind: provider.authKind,
          ...(needsFields ? { fields } : {}),
        });
        const verificationUri = login.verificationUri;
        if (verificationUri === undefined) {
          cancelSession(login.loginId);
          setPhase({
            status: "failed",
            detail: "provider login did not return a verification URL",
          });
          return;
        }
        loginIdRef.current = login.loginId;
        setFieldValues({});
        setPhase({
          status: "waiting",
          login,
          verificationUri,
          manual: needsManualCallback(verificationUri),
          intervalSeconds: Math.max(login.intervalSeconds ?? 5, 1),
        });
        if (isValidExternalUrl(verificationUri)) platform.openExternal(verificationUri);
      } catch (error) {
        setPhase({
          status: "failed",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [
      cancelSession,
      kanbanosAgentService,
      platform,
      provider.authKind,
      provider.id,
      provider.supported,
      needsFields,
      requiredFields,
      optionalFields,
    ],
  );

  useEffect(() => {
    // 需要先填字段的供应商(Snowflake 账号 / AI Gateway 凭据)等用户填写后点按钮再 begin,不自动开始。
    if (needsFields) return;
    void start();
  }, [start, needsFields]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 卸载时取消仍在进行的登录会话，避免服务端保留未完成的会话。
  useEffect(
    () => () => {
      const loginId = loginIdRef.current;
      loginIdRef.current = null;
      if (loginId !== null) cancelSession(loginId);
    },
    [cancelSession],
  );

  useEffect(() => {
    if (phase.status !== "waiting" || phase.manual) return;
    const loginId = phase.login.loginId;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let intervalMs = phase.intervalSeconds * 1000;

    const schedule = () => {
      timer = setTimeout(() => {
        void pollOnce();
      }, intervalMs);
    };

    const handleTerminal = (status: "expired" | "denied" | "cancelled") => {
      loginIdRef.current = null;
      setPhase({ status: "failed", messageId: failureMessageId(status) });
    };

    const pollOnce = async () => {
      try {
        const result = await kanbanosAgentService.pollProviderLogin({ loginId });
        if (cancelled) return;
        if (result.status === "complete") {
          completeLogin();
          return;
        }
        if (result.status === "pending") {
          schedule();
          return;
        }
        if (result.status === "slow_down") {
          intervalMs =
            Math.max(result.intervalSeconds ?? Math.ceil(intervalMs / 1000) + 5, 1) * 1000;
          schedule();
          return;
        }
        handleTerminal(result.status);
      } catch (error) {
        if (cancelled) return;
        setPhase({
          status: "failed",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    };

    schedule();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [completeLogin, kanbanosAgentService, phase]);

  const submitManualCallback = async () => {
    if (phase.status !== "waiting") return;
    const value = callbackUrl.trim();
    if (!value) return;
    setSubmitting(true);
    try {
      const result = await kanbanosAgentService.pollProviderLogin({
        loginId: phase.login.loginId,
        callbackUrl: value,
      });
      if (result.status === "complete") {
        completeLogin();
        return;
      }
      if (
        result.status === "expired" ||
        result.status === "denied" ||
        result.status === "cancelled"
      ) {
        loginIdRef.current = null;
        setPhase({ status: "failed", messageId: failureMessageId(result.status) });
      }
      // pending / slow_down：保持等待，用户可修正地址后再次提交。
    } catch (error) {
      setSubmitting(false);
      setPhase({
        status: "failed",
        detail: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    setSubmitting(false);
  };

  // 根因：onComplete 先刷新供应商目录（可达 20 秒），其间再点 Done/返回会让首启完成执行两次。
  const leaveComplete = () => {
    if (!holdCompletion) {
      onBack();
      return;
    }
    if (completingRef.current) return;
    completingRef.current = true;
    setCompleting(true);
    void Promise.resolve(onCompleteRef.current?.()).finally(() => {
      completingRef.current = false;
      if (mountedRef.current) setCompleting(false);
    });
  };

  const back = () => {
    const loginId = loginIdRef.current;
    loginIdRef.current = null;
    if (loginId !== null) cancelSession(loginId);
    if (phase.status === "complete") leaveComplete();
    else onBack();
  };

  return (
    <div
      className="flex flex-col gap-3"
      data-testid="provider-login-form"
      aria-busy={validating || submitting || (begun && phase.status === "starting")}
    >
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={back}
          aria-label={intl.formatMessage({ id: "login.otherProviders.back" })}
        >
          <ArrowLeftIcon className="size-4" aria-hidden="true" />
        </Button>
        <h2
          ref={focusOnMount}
          tabIndex={-1}
          className="min-w-0 flex-1 truncate rounded text-ui-base font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {provider.name}
        </h2>
      </div>

      <ProviderEnvPinNotice providerId={provider.id} />

      {needsFields && !begun ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void start();
          }}
        >
          {formFields.map((name, index) => (
            <label key={name} className="flex flex-col gap-1.5 text-ui-sm text-foreground-subtle">
              {optionalFields.includes(name)
                ? intl.formatMessage(
                    { id: "login.providers.optionalField" },
                    { label: intl.formatMessage({ id: `login.providers.field.${name}` }) },
                  )
                : intl.formatMessage({ id: `login.providers.field.${name}` })}
              <Input
                ref={index === 0 ? focusOnMount : undefined}
                type={SECRET_FIELDS.has(name) ? "password" : "text"}
                autoComplete="off"
                spellCheck={false}
                readOnly={validating}
                value={fieldValues[name] ?? ""}
                onChange={(event) => {
                  setCheck(null);
                  setFieldValues((current) => ({ ...current, [name]: event.target.value }));
                }}
                placeholder={
                  name === "account"
                    ? intl.formatMessage({ id: "login.providers.accountPlaceholder" })
                    : undefined
                }
                data-testid={`provider-login-field-${name}`}
              />
            </label>
          ))}
          {requiredFields.includes("account") ? (
            <p className="text-ui-xs text-foreground-subtlest">
              {intl.formatMessage({ id: "login.providers.accountHint" })}
            </p>
          ) : null}
          {validating ? (
            <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle" role="status">
              <LoaderCircle
                className="size-4 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              {intl.formatMessage({ id: "login.apiKey.validating" })}
            </p>
          ) : null}
          {check ? (
            <ProviderCredentialAlert
              testId="provider-login-validation-error"
              message={intl.formatMessage({ id: check.messageId }, check.values ?? {})}
              {...(check.status === "unverified"
                ? {
                    unverified: {
                      onRetry: () => void start(),
                      onSaveAnyway: () => void start(true),
                    },
                  }
                : {})}
            />
          ) : null}
          <Button
            type="submit"
            variant="default"
            className="h-10"
            disabled={
              validating || requiredFields.some((name) => (fieldValues[name] ?? "").trim() === "")
            }
          >
            {intl.formatMessage({
              id:
                requiredFields.length === 1 && requiredFields[0] === "account"
                  ? "login.providers.accountStart"
                  : "login.providers.fieldsStart",
            })}
          </Button>
        </form>
      ) : null}

      {phase.status === "starting" && !(needsFields && !begun) ? (
        <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle" role="status">
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
          {intl.formatMessage({ id: "login.providers.starting" })}
        </p>
      ) : null}

      {phase.status === "waiting" ? (
        <>
          {phase.login.userCode ? (
            <p className="text-ui-base text-foreground" data-testid="provider-login-user-code">
              {intl.formatMessage(
                { id: "login.providers.userCode" },
                { code: phase.login.userCode },
              )}
            </p>
          ) : null}
          {isValidExternalUrl(phase.verificationUri) ? (
            <button
              ref={phase.manual ? undefined : focusOnMount}
              type="button"
              className="self-start text-ui-sm text-brand underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => platform.openExternal(phase.verificationUri)}
            >
              {intl.formatMessage({ id: "login.providers.open" })}
            </button>
          ) : null}
          {phase.manual ? (
            <form
              className="flex flex-col gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void submitManualCallback();
              }}
            >
              <label className="flex flex-col gap-1.5 text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "login.providers.manualLabel" })}
                <Input
                  ref={focusOnMount}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={callbackUrl}
                  readOnly={submitting}
                  onChange={(event) => setCallbackUrl(event.target.value)}
                  aria-describedby="provider-login-manual-hint"
                  data-testid="provider-login-callback-url"
                />
              </label>
              <p id="provider-login-manual-hint" className="text-ui-xs text-foreground-subtlest">
                {intl.formatMessage({ id: "login.providers.manualHint" })}
              </p>
              <Button type="submit" variant="default" className="h-10" disabled={submitting}>
                {intl.formatMessage({ id: "login.providers.complete" })}
              </Button>
            </form>
          ) : (
            <p className="text-ui-sm text-foreground-subtle" role="status">
              {intl.formatMessage({ id: "login.providers.waiting" })}
            </p>
          )}
        </>
      ) : null}

      {phase.status === "complete" ? (
        <div className="flex flex-col gap-3" role="status">
          <p className="text-ui-base text-foreground">
            {intl.formatMessage({ id: "login.providers.completeTitle" })}
          </p>
          <Button
            ref={focusOnMount}
            type="button"
            variant="default"
            className="h-10"
            disabled={completing}
            onClick={leaveComplete}
          >
            {intl.formatMessage({ id: "login.providers.done" })}
          </Button>
        </div>
      ) : null}

      {phase.status === "failed" ? (
        <ProviderCredentialAlert
          testId="provider-login-error"
          message={
            phase.messageId
              ? intl.formatMessage({ id: phase.messageId })
              : intl.formatMessage({ id: "login.providers.failed" }, { error: phase.detail ?? "" })
          }
        />
      ) : null}

      {phase.status === "waiting" || phase.status === "starting" ? (
        <Button type="button" variant="outline" className="h-10" onClick={back}>
          {intl.formatMessage({ id: "login.providers.cancel" })}
        </Button>
      ) : null}
    </div>
  );
}
