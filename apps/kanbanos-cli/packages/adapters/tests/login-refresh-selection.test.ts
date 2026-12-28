import {
  ApiKeyAccessConfig,
  ModelConfig,
  ModelInputFormatConfig,
  ModelOptionSpecsConfig,
  ModelOutputFormatConfig,
  ModelPropertiesConfig,
  ProviderApiConfig,
  ProviderConfig,
  type RegistryModelConfig,
  type RegistryProviderConfig,
} from "@kanbanos/provider";
import { describe, expect, it, vi } from "vitest";
import type * as LoginTokenRefresh from "../src/model/login-token-refresh.js";
import { AiSdkModelAdapter } from "../src/model/runner.js";
import { createTestModelProperties } from "./test-model-format.js";

// 只替换访问共享凭据库的取 token 步骤；规格选择 loginRefreshSpecFor 保持真实实现。
vi.mock("../src/model/login-token-refresh.js", async (importOriginal) => ({
  ...(await importOriginal<typeof LoginTokenRefresh>()),
  resolveRefreshedLoginAccessToken: async () => "refreshed-token",
}));

describe("login token refresh selection", () => {
  it.each([
    ["omp-snowflake-chat", "Bearer refreshed-token"],
    [undefined, "Bearer stale-token"],
  ])("template %s sends %s", async (providerTemplateId, authorization) => {
    const properties = createTestModelProperties();
    const seen: (string | null)[] = [];
    const adapter = new AiSdkModelAdapter({
      env: {},
      retry: { maxAttempts: 1 },
      transport: async (input, init) => {
        seen.push(new Request(input, init).headers.get("authorization"));
        return Response.json({ error: { message: "captured" } }, { status: 400 });
      },
    });
    const model = adapter.createModel({
      providerId: "p",
      modelId: "m",
      providerTemplateId,
      providerConfig: new ProviderConfig({
        access: new ApiKeyAccessConfig({ apiKey: "stale-token" }),
        api: new ProviderApiConfig({
          type: "openai-chat-completions",
          baseUrl: "https://api.openai.com/v1",
        }),
      }) as RegistryProviderConfig,
      modelConfig: new ModelConfig({
        enabled: true,
        properties: new ModelPropertiesConfig({
          requiresMfjsToolSchema: false,
          ...properties,
          inputFormat: new ModelInputFormatConfig(properties.inputFormat),
          outputFormat: new ModelOutputFormatConfig(properties.outputFormat),
        }),
        optionSpecs: new ModelOptionSpecsConfig({
          reasoningLevel: { values: ["disabled"], map: "{}" },
          maxOutputTokens: { max: 1024, map: "{}" },
        }),
      }) as RegistryModelConfig,
      options: { reasoningLevel: "disabled", maxOutputTokens: 1024 },
    });

    await expect(
      model.generateText({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [] }),
    ).rejects.toThrow();
    expect(seen).toEqual([authorization]);
  });
});
