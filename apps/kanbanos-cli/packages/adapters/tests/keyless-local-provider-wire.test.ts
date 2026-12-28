import { afterEach, describe, expect, it, vi } from "vitest";
import { generateText } from "ai";
import { AiSdkModelExecution } from "../src/model/model-execution.js";
import type { ModelRequestSecurityState } from "../src/model/request-security.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("keyless local provider", () => {
  it.each([
    ["anthropic-messages", "http://127.0.0.1:8080/v1"],
    ["openai-responses", "http://127.0.0.1:8080/v1"],
    ["google-generative-ai", "http://127.0.0.1:8080/v1beta"],
  ] as const)("%s sends no cloud key from the environment", async (type, baseUrl) => {
    vi.stubEnv("OPENAI_API_KEY", "sk-real-openai");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-real-anthropic");
    vi.stubEnv("GOOGLE_GENERATIVE_AI_API_KEY", "real-google");
    const seen: Headers[] = [];
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      seen.push(new Request(input, init).headers);
      return new Response("{}", { status: 400 });
    });
    const state: ModelRequestSecurityState = {
      createExecution: vi.fn(() => ({ protectTransport: vi.fn(() => transport), take: vi.fn(() => []) })),
    };
    const resolved = new AiSdkModelExecution({ env: {} }, { requestSecurityState: state })
      .bindModel({
        providerId: "local",
        modelId: "llama3",
        supportsJsonSchemaOutput: false,
        optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
        providerConfig: { api: { type, baseUrl }, access: { type: "api-key" } },
      })
      .resolveRequest({ options: { reasoningLevel: "disabled", maxOutputTokens: 32 } });

    await expect(generateText({ model: resolved.model, prompt: "hi", maxRetries: 0 })).rejects.toThrow();

    expect(seen).toHaveLength(1);
    expect(seen[0]?.has("authorization")).toBe(false);
    expect(seen[0]?.has("x-api-key")).toBe(false);
    expect(seen[0]?.has("x-goog-api-key")).toBe(false);
  });
});
