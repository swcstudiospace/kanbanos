import type { ProviderApiType } from "@kanbanos/provider";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import {
  TID_MODEL_PROVIDER_API_FORMAT_ITEM,
  TID_MODEL_PROVIDER_API_FORMAT_TRIGGER,
  testId,
} from "@kanbanos/shared/test-ids";

export const PROVIDER_CONNECTION_API_FORMATS: readonly ProviderApiType[] = [
  "anthropic-messages",
  "openai-chat-completions",
  "openai-responses",
  "google-interactions",
  "google-generative-ai",
];

const PROVIDER_CONNECTION_API_FORMAT_PATHS: Record<ProviderApiType, string> = {
  "anthropic-messages": "/v1/messages",
  "openai-chat-completions": "/chat/completions",
  "openai-responses": "/responses",
  "google-interactions": "/interactions",
  "google-generative-ai": "/models/{model}:streamGenerateContent",
  "gitlab-duo-agent": "/v1/messages",
  "openai-codex-responses": "/responses",
  "azure-openai-responses": "/openai/v1/responses",
  "ollama-chat": "/api/chat",
  "google-vertex": "/publishers/google/models/{model}:streamGenerateContent",
  "kiro-api": "/generateAssistantResponse",
  "bedrock-converse-stream": "/model/{modelId}/converse-stream",
  "muse-bridge": "/dispatch",
};

const PROVIDER_CONNECTION_API_FORMAT_TITLE_IDS: Record<ProviderApiType, string> = {
  "anthropic-messages": "settings.modelProvider.apiFormat.title.anthropicMessages",
  "openai-chat-completions": "settings.modelProvider.apiFormat.title.chatCompletions",
  "openai-responses": "settings.modelProvider.apiFormat.title.responses",
  "google-interactions": "settings.modelProvider.apiFormat.title.googleInteractions",
  "google-generative-ai": "settings.modelProvider.apiFormat.title.googleGenerateContent",
  "gitlab-duo-agent": "settings.modelProvider.apiFormat.title.gitlabDuoAgent",
  "openai-codex-responses": "settings.modelProvider.apiFormat.title.openaiCodexResponses",
  "azure-openai-responses": "settings.modelProvider.apiFormat.title.azureOpenaiResponses",
  "ollama-chat": "settings.modelProvider.apiFormat.title.ollamaChat",
  "google-vertex": "settings.modelProvider.apiFormat.title.googleVertex",
  "kiro-api": "settings.modelProvider.apiFormat.title.kiroApi",
  "bedrock-converse-stream": "settings.modelProvider.apiFormat.title.bedrockConverseStream",
  "muse-bridge": "settings.modelProvider.apiFormat.title.museBridge",
};

export function resolveProviderConnectionApiFormatOptions(): ProviderApiType[] {
  return [...PROVIDER_CONNECTION_API_FORMATS];
}

export function resolveProviderConnectionApiFormatDisplayLabel(
  intl: { formatMessage: (descriptor: { id: string }) => string },
  format: ProviderApiType,
): string {
  const title = intl.formatMessage({
    id: PROVIDER_CONNECTION_API_FORMAT_TITLE_IDS[format],
  });
  return `${title} (${PROVIDER_CONNECTION_API_FORMAT_PATHS[format]})`;
}

export function ProviderApiFormatSelect({
  apiFormatOptions = PROVIDER_CONNECTION_API_FORMATS,
  triggerId,
  value,
  onChange,
}: {
  apiFormatOptions?: readonly ProviderApiType[];
  triggerId?: string;
  value: ProviderApiType;
  onChange: (value: ProviderApiType) => void;
}) {
  const { intl } = useKanbanOSIntl();
  // 根因：Bedrock/Vertex/Azure 等线缆格式不在可选清单里，Select 找不到对应项就显示空白。
  const options = apiFormatOptions.includes(value)
    ? apiFormatOptions
    : [...apiFormatOptions, value];

  return (
    <Select value={value} onValueChange={(nextValue) => onChange(nextValue as ProviderApiType)}>
      <SelectTrigger
        id={triggerId}
        data-testid={TID_MODEL_PROVIDER_API_FORMAT_TRIGGER}
        size="lg"
        className="w-full justify-between"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="start">
        {options.map((format) => (
          <SelectItem
            key={format}
            value={format}
            data-testid={testId(TID_MODEL_PROVIDER_API_FORMAT_ITEM, format)}
          >
            {resolveProviderConnectionApiFormatDisplayLabel(intl, format)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
