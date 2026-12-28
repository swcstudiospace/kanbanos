import { useId } from "react";
import { isLoopbackLocalBaseUrl, type ProviderApiType } from "@kanbanos/provider";
import { Input } from "@/components/ui/input.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { focusOnMount } from "@/login/ProviderCredentialAlert.js";
import { ProviderApiFormatSelect } from "@/settings/model-provider-section/ProviderApiFormatSelect.js";

export interface CustomProviderValues {
  readonly name: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly modelId: string;
  readonly apiFormat: ProviderApiType;
}

export const EMPTY_CUSTOM_PROVIDER: CustomProviderValues = {
  name: "",
  baseUrl: "",
  apiKey: "",
  modelId: "",
  apiFormat: "openai-chat-completions",
};

const OPENAI_COMPATIBLE_API_FORMATS: readonly ProviderApiType[] = [
  "openai-chat-completions",
  "openai-responses",
];

/** 返回首个不合格项的 i18n id；全部合格返回 null。回环/内网地址由服务端拒绝（走本地供应商）。 */
export function findCustomProviderError(values: CustomProviderValues): string | null {
  if (!values.name.trim()) return "login.custom.emptyNameError";
  try {
    const url = new URL(values.baseUrl.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return "login.custom.invalidBaseUrlError";
    }
    // 非回环 http 会明文发送 apiKey（含校验请求）：远程端点必须 https。
    const isLoopback =
      url.hostname === "localhost" ||
      url.hostname.endsWith(".localhost") ||
      isLoopbackLocalBaseUrl(url.toString());
    if (url.protocol === "http:" && !isLoopback) {
      return "login.custom.insecureBaseUrlError";
    }
  } catch {
    return "login.custom.invalidBaseUrlError";
  }
  if (!values.apiKey.trim()) return "login.apiKey.emptyError";
  if (!values.modelId.trim()) return "login.custom.emptyModelError";
  return null;
}

const TEXT_FIELDS = [
  { key: "name", type: "text" },
  { key: "baseUrl", type: "text" },
  { key: "apiKey", type: "password" },
  { key: "modelId", type: "text" },
] as const;

/** 自定义 OpenAI 兼容端点的字段；提交与保存由 ProviderOnboardingForm 负责。 */
export function CustomProviderFields({
  values,
  onChange,
  readOnly,
}: {
  values: CustomProviderValues;
  onChange: (values: CustomProviderValues) => void;
  readOnly: boolean;
}) {
  const { intl } = useKanbanOSIntl();
  const formatId = useId();
  return (
    <>
      {TEXT_FIELDS.map(({ key, type }, index) => (
        <label key={key} className="flex flex-col gap-1.5 text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: `login.custom.field.${key}` })}
          <Input
            ref={index === 0 ? focusOnMount : undefined}
            type={type}
            inputMode={key === "baseUrl" ? "url" : undefined}
            autoComplete="off"
            spellCheck={false}
            required
            readOnly={readOnly}
            value={values[key]}
            onChange={(event) => onChange({ ...values, [key]: event.target.value })}
            data-testid={`provider-onboarding-custom-${key}`}
          />
        </label>
      ))}
      <div className="flex flex-col gap-1.5 text-ui-sm text-foreground-subtle">
        <label htmlFor={formatId}>
          {intl.formatMessage({ id: "settings.modelProvider.apiFormat" })}
        </label>
        <ProviderApiFormatSelect
          triggerId={formatId}
          apiFormatOptions={OPENAI_COMPATIBLE_API_FORMATS}
          value={values.apiFormat}
          onChange={(apiFormat) => onChange({ ...values, apiFormat })}
        />
      </div>
    </>
  );
}
