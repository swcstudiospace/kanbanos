import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ModelConfigRules,
  parseKanbanOSBuiltinModelConfigRules,
  parseKanbanOSBuiltinProviderConfigRules,
  type ProviderConfig,
  ProviderConfigMap,
  ProviderConfigResolver,
} from "../src/index.js";
import { createApiKeyProviderConfig } from "../test/provider-config-fixtures.js";

const builtin = JSON.parse(
  readFileSync(new URL("../../../config/provider/kanbanos-builtin.json", import.meta.url), "utf8"),
) as { config: { providerConfigRules: unknown; modelConfigRules: unknown } };
const { providerTemplates } = parseKanbanOSBuiltinProviderConfigRules(
  builtin.config.providerConfigRules,
);
const modelRules = parseKanbanOSBuiltinModelConfigRules(builtin.config.modelConfigRules);

function resolvePersonal(templateId: string, config: ProviderConfig) {
  return new ProviderConfigResolver().resolve({
    kanbanosBuiltinProviders: new ProviderConfigMap(),
    kanbanosBuiltinProviderTemplates: providerTemplates,
    personalProviders: new ProviderConfigMap().setRule({ providerId: "p", templateId, config }),
    kanbanosBuiltinModelRules: modelRules,
    personalModels: ModelConfigRules.empty(),
    accountProviders: new ProviderConfigMap(),
  });
}

describe("builtin catalog resolution", () => {
  it.each(["omp-azure", "omp-ollama-cloud", "omp-google-vertex", "omp-amazon-bedrock", "omp-kiro"])(
    "publishes every model of %s",
    (templateId) => {
      const resolution = resolvePersonal(templateId, createApiKeyProviderConfig({ apiKey: "key" }));
      expect(resolution.issues).toEqual([]);
      expect(resolution.registryProviders[0]?.models.map((model) => model.modelId)).toEqual(
        providerTemplates.get(templateId)?.config.builtinModelIds,
      );
    },
  );

  it.each([undefined, "key"])("publishes a local provider with apiKey %s", (apiKey) => {
    const resolution = resolvePersonal(
      "local",
      createApiKeyProviderConfig({
        apiKey,
        baseURL: "http://127.0.0.1:8080/v1",
        personalModels: ["llama3"],
      }),
    );
    expect(resolution.issues).toEqual([]);
    const [provider] = resolution.registryProviders;
    expect(provider?.models.map((model) => model.modelId)).toEqual(["llama3"]);
    expect(provider?.trustedBaseUrl).toBeUndefined();
  });

  it("still requires an apiKey outside the local template", () => {
    const resolution = resolvePersonal("omp-azure", createApiKeyProviderConfig());
    expect(resolution.registryProviders).toEqual([]);
  });
});
