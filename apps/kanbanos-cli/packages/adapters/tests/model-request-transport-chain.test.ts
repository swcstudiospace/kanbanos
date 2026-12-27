import { generateText } from "ai";
import { describe, expect, it, vi } from "vitest";
import { TestProviderConfigFixture } from "./test-provider-config.js";
import type * as PublicEgressPolicy from "../src/http/public-egress-policy.js";

// 离线固定 DNS 校验结果，让主机名请求走真实的钉住分支而不解析公网。
vi.mock("../src/http/public-egress-policy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof PublicEgressPolicy>()),
  assertPublicEgressDestination: async () => [{ address: "93.184.216.34", family: 4 }],
}));

describe("model request transport chain", () => {
  it("routes a model request through request security and the injected transport with its DNS pin", async () => {
    const secured: string[] = [];
    const sent: { url: string; dispatcher: unknown }[] = [];
    const fixture = new TestProviderConfigFixture(
      {
        env: {},
        providers: {
          pinned: {
            kind: "openai-compatible",
            apiKey: "fake-key",
            baseURL: "https://probe.example.com/v1",
          },
        },
      },
      {
        requestSecurityState: {
          createExecution: () => ({
            protectTransport:
              ({ transport }) =>
              (input, init) => {
                secured.push(String(input));
                return transport(input, init);
              },
            take: () => [],
          }),
        },
        transport: async (input, init) => {
          sent.push({
            url: String(input),
            dispatcher: (init as { dispatcher?: unknown } | undefined)?.dispatcher,
          });
          return new Response(JSON.stringify({ error: { message: "captured" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        },
      },
    );
    const resolved = fixture.resolve(
      { providerId: "pinned", modelId: "probe-model" },
      { maxOutputTokens: 16, reasoningLevel: "disabled" },
    );

    await expect(
      generateText({ model: resolved.model, prompt: "hi", maxRetries: 0 }),
    ).rejects.toThrow();

    const url = "https://probe.example.com/v1/chat/completions";
    expect(secured).toEqual([url]);
    expect(sent.map((request) => request.url)).toEqual([url]);
    expect(sent[0]?.dispatcher).toBeDefined();
  });
});
