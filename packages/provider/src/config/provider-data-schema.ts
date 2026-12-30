import { z } from "zod";
import { sparseShape } from "@kanbanos/shared/config-schema";

export const providerApiTypeDataSchema = z.enum([
  "anthropic-messages",
  "openai-chat-completions",
  "openai-responses",
  "gitlab-duo-agent",
  // W4 (kanbanos-tools-wiring): Muse AI bridge — a non-wire, agentic dispatch
  // protocol like gitlab-duo-agent; the fetch shim in muse-bridge-fetch.ts
  // translates chat completions into bridge dispatches (specs/muse-bridge.md).
  "muse-bridge",
  "openai-codex-responses",
  // 2026-12-01 新增 Google 原生协议，见 apps/kanbanos-cli/docs/design/v2/model/google-gemini-protocols.md
  "google-interactions",
  "google-generative-ai",
  // SPE-53329 U2e-1: Azure Responses（api-key 头 + api-version，见 specs/provider-onboarding.md）与 Ollama OpenAI 兼容面。
  "azure-openai-responses",
  "ollama-chat",
  // SPE-53329 slice 2: Vertex 走 google-generative-ai transport + ADC bearer（project/location/ADC 路径只取登录绑定的 materialized 凭据或本机环境变量，config headers 的 x-kanbanos-vertex-* 一律剥离、不作目的地/ADC 路径依据，见 vertex-kiro-fetch.ts），
  // Kiro 走 bearer + event-stream 翻译（见 vertex-kiro-fetch.ts）。
  "google-vertex",
  "kiro-api",
  // SPE-53329 slice 3: Bedrock 走 openai-compatible transport + SigV4 ConverseStream fetch shim
  //（见 bedrock-converse-fetch.ts；凭据为登录录入序列化的 access key JSON，不进模板配置）。
  "bedrock-converse-stream",
]);
export const providerGroupDataSchema = z.enum([
  "standard-personal",
  "zai-family",
  "bigmodel-family",
]);
export const zhipuAccountModeDataSchema = z.enum([
  "start-plan",
  "individual-coding-plan",
  "team-coding-plan",
  "off-peak",
  // 加速卡访问类别；与 kanbanosProviderAccountAccessSchema.mode 同值，改动需同步两处。
  "highspeed",
]);
export const providerVisibilityDataSchema = z.enum(["visible", "hidden"]);
/** 需要登录（device-code / oauth-code / 凭据录入）供应商的登录流类型；npm-key 与 zhipu-account 不设此字段。 */
export const providerLoginKindDataSchema = z.enum([
  "device-code",
  "oauth-code",
  "credential-entry",
]);
export const providerLogoDataSchema = z
  .object({ type: z.literal("builtin"), key: z.string().min(1) })
  .strict();

const nonBlankRequiredString = z.string().refine((value) => value.trim().length > 0, {
  message: "必填配置不能为空",
  params: { configIssueCode: "required-field-missing" },
});

export const apiKeyAccessDataSchema = z
  .object({
    type: z.enum(["api-key", "zhipu-coding-plan-api-key"]),
    apiKey: z.string().nullable().optional(),
    apiKeyManagementUrl: z.string().url().nullable().optional(),
  })
  .strict();
export const completeApiKeyAccessDataSchema = apiKeyAccessDataSchema.extend({
  apiKey: nonBlankRequiredString,
});

export const completeZhipuAccountAccessDataSchema = z
  .object({
    type: z.literal("zhipu-account"),
    accountType: z.enum(["zai", "bigmodel"]),
    mode: zhipuAccountModeDataSchema,
    entitled: z.boolean(),
  })
  .strict();
export const zhipuAccountAccessDataSchema = z
  .object({
    ...sparseShape(completeZhipuAccountAccessDataSchema.shape),
    type: completeZhipuAccountAccessDataSchema.shape.type,
  })
  .strict();
export const providerAccessDataSchema = z.discriminatedUnion("type", [
  apiKeyAccessDataSchema,
  zhipuAccountAccessDataSchema,
]);
export const completeProviderAccessDataSchema = z.discriminatedUnion("type", [
  completeApiKeyAccessDataSchema,
  completeZhipuAccountAccessDataSchema,
]);

export const completeProviderApiDataSchema = z
  .object({
    type: providerApiTypeDataSchema,
    baseUrl: nonBlankRequiredString.pipe(z.string().url()),
    headers: z.record(z.string(), z.string()).readonly().nullable().optional(),
  })
  .strict();
export const providerApiDataSchema = z
  .object({
    ...sparseShape(completeProviderApiDataSchema.shape),
    baseUrl: z.string().url().nullable().optional(),
  })
  .strict();
// Personal 允许暂存编辑中的 endpoint；完整 schema 仍拒绝，且只影响该 Provider 的准入。
export const personalProviderApiDataSchema = providerApiDataSchema.extend({
  baseUrl: z.string().nullable().optional(),
});

const modelIdsDataSchema = z.array(z.string().min(1)).readonly().nullable().optional();
export const providerConfigDataSchema = z
  .object({
    group: providerGroupDataSchema.nullable().optional(),
    logo: providerLogoDataSchema.nullable().optional(),
    access: providerAccessDataSchema.nullable().optional(),
    api: providerApiDataSchema.nullable().optional(),
    builtinModelIds: modelIdsDataSchema,
    personalModelIds: modelIdsDataSchema,
    modelOrder: modelIdsDataSchema,
    visibility: providerVisibilityDataSchema.nullable().optional(),
    loginKind: providerLoginKindDataSchema.nullable().optional(),
  })
  .strict();
export const completeProviderConfigDataSchema = providerConfigDataSchema.extend({
  group: providerGroupDataSchema,
  access: completeProviderAccessDataSchema,
  api: completeProviderApiDataSchema,
});

export const providerTemplateNameMapDataSchema = z
  .object({
    "zh-CN": z.string().min(1).optional(),
    "en-US": z.string().min(1).optional(),
  })
  .strict();
export const providerTemplateDataSchema = z
  .object({
    templateId: z.string().min(1),
    templateNameMap: providerTemplateNameMapDataSchema,
    config: providerConfigDataSchema,
  })
  .strict();
