import { generateText, jsonSchema, tool } from "ai";
import { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, type ProviderApiType, type RegistryProviderConfig } from "@kanbanos/provider";
import { describe, expect, it } from "vitest";
import { AiSdkModelExecution } from "../src/model/model-execution.js";

async function sentOnToolsTurn(type: ProviderApiType, baseUrl: string, trustedBaseUrl?: string): Promise<string> {
  let sent = "";
  const execution = new AiSdkModelExecution({ env: {} }, {
    transport: async (input, init) => {
      sent = input instanceof Request ? await input.text() : String(init?.body);
      return Response.json({ error: { message: "captured" } }, { status: 400 });
    },
  });
  const resolved = execution.bindModel({
    providerId: "p",
    modelId: "m",
    providerConfig: new ProviderConfig({
      access: new ApiKeyAccessConfig({ apiKey: "key" }),
      api: new ProviderApiConfig({ type, baseUrl }),
    }) as RegistryProviderConfig,
    ...(trustedBaseUrl ? { providerTrustedBaseUrl: trustedBaseUrl } : {}),
    supportsJsonSchemaOutput: false,
    optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
  }).resolveRequest({ options: { reasoningLevel: "disabled", maxOutputTokens: 16 } });
  await expect(
    generateText({
      model: resolved.model,
      maxRetries: 0,
      tools: { f: tool({ inputSchema: jsonSchema({ type: "object", properties: {} }) }) },
      messages: [
        { role: "user", content: "first question" },
        { role: "assistant", content: "PRIOR-ANSWER" },
        { role: "user", content: "use the tool" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "PRIOR-PREAMBLE" },
            { type: "tool-call", toolCallId: "c1", toolName: "f", input: {} },
          ],
        },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "f", output: { type: "text", value: "ok" } }] },
      ],
    }),
  ).rejects.toThrow();
  return sent;
}

describe("assistant history on tools-enabled turns", () => {
  it.each([
    ["custom anthropic", "anthropic-messages", "https://example.com/api", undefined],
    ["custom chat completions", "openai-chat-completions", "https://example.com/v1", undefined],
    ["template-bound OpenRouter", "openai-chat-completions", "https://openrouter.ai/api/v1", "https://openrouter.ai/api/v1"],
    ["template-bound DeepSeek", "anthropic-messages", "https://api.deepseek.com/anthropic", "https://api.deepseek.com/anthropic"],
  ] as const)("replays prior answers unchanged: %s", async (_name, type, baseUrl, trustedBaseUrl) => {
    const sent = await sentOnToolsTurn(type, baseUrl, trustedBaseUrl);
    expect(sent).toContain("PRIOR-ANSWER");
    expect(sent).toContain("PRIOR-PREAMBLE");
  });
});
