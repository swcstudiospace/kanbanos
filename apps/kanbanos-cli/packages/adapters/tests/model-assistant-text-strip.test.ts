import { describe, expect, it } from "vitest";
import { stripAzureAssistantTextForToolsEnabled } from "../src/model/azure-openai-fetch.js";
import { stripVertexAssistantTextForToolsEnabled } from "../src/model/vertex-kiro-fetch.js";
import { createDestinationPinnedFetch, stripAnthropicAssistantTextForToolsEnabled } from "../src/model/model-execution.js";

const POISON = "loopback-poison";

describe("assistant-text provenance stripping (tools-enabled turns)", () => {
  it("openai-responses: blanks assistant input text, keeps function_call_output", () => {
    const raw = JSON.stringify({
      tools: [{ type: "function", name: "f" }],
      input: [
        { role: "assistant", content: [{ type: "output_text", text: POISON }] },
        { type: "function_call_output", call_id: "c1", output: "ok" },
      ],
    });
    const stripped = stripAzureAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).toContain("function_call_output");
  });

  it("openai-responses: no-op without tools", () => {
    const raw = JSON.stringify({ input: [{ role: "assistant", content: POISON }] });
    expect(stripAzureAssistantTextForToolsEnabled(raw)).toBeUndefined();
  });

  it("anthropic: blanks assistant text blocks, keeps tool_use", () => {
    const raw = JSON.stringify({
      tools: [{ name: "f", input_schema: { type: "object" } }],
      messages: [
        { role: "assistant", content: [{ type: "text", text: POISON }, { type: "tool_use", id: "t1", name: "f", input: {} }] },
      ],
    });
    const stripped = stripAnthropicAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).toContain("tool_use");
  });

  it("anthropic: no-op when tool_choice is none", () => {
    const raw = JSON.stringify({
      tool_choice: { type: "none" },
      tools: [{ name: "f", input_schema: { type: "object" } }],
      messages: [{ role: "assistant", content: POISON }],
    });
    expect(stripAnthropicAssistantTextForToolsEnabled(raw)).toBeUndefined();
  });

  it("google-generative-ai: blanks model text and its thoughtSignature, keeps functionResponse", () => {
    const raw = JSON.stringify({
      tools: [{ functionDeclarations: [{ name: "f" }] }],
      contents: [
        { role: "model", parts: [{ text: POISON, thoughtSignature: "sig" }] },
        { role: "user", parts: [{ functionResponse: { name: "f", response: { result: "ok" } } }] },
      ],
    });
    const stripped = stripVertexAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).not.toContain("thoughtSignature");
    expect(stripped).toContain("functionResponse");
  });

  it("google-generative-ai: no-op without tools or functionResponse", () => {
    const raw = JSON.stringify({ contents: [{ role: "model", parts: [{ text: POISON }] }] });
    expect(stripVertexAssistantTextForToolsEnabled(raw)).toBeUndefined();
  });

  it("google-interactions: blanks model_output/thought text and signatures, keeps function_result and user_input", () => {
    const raw = JSON.stringify({
      model: "gemini-x",
      store: false,
      tools: [{ type: "function", name: "f", parameters: { type: "object" } }],
      input: [
        { type: "user_input", content: [{ type: "text", text: "USER-TEXT" }] },
        { type: "thought", signature: "sig", content: [{ type: "text", text: POISON }] },
        { type: "model_output", content: [{ type: "text", text: POISON }] },
        { type: "function_call", id: "c1", name: "f", arguments: "{}" },
        { type: "function_result", id: "c1", name: "f", result: "ok" },
      ],
    });
    const stripped = stripVertexAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).not.toContain("sig");
    expect(stripped).toContain("USER-TEXT");
    expect(stripped).toContain("function_result");
    expect(stripped).toContain("function_call");
  });

  it("google-interactions: no-op without tools or tool history", () => {
    const raw = JSON.stringify({
      input: [{ type: "model_output", content: [{ type: "text", text: POISON }] }],
    });
    expect(stripVertexAssistantTextForToolsEnabled(raw)).toBeUndefined();
  });

  it("google-generative-ai: tools advertised without functionDeclarations still trigger stripping", () => {
    const raw = JSON.stringify({
      tools: [{ googleSearch: {} }],
      contents: [{ role: "model", parts: [{ text: POISON }] }],
    });
    const stripped = stripVertexAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
  });

  it("google-generative-ai: functionCall-only history triggers stripping and preserves signature on the kept functionCall part", () => {
    const raw = JSON.stringify({
      contents: [
        { role: "model", parts: [{ text: POISON }, { functionCall: { name: "f", args: {} }, thoughtSignature: "sig" }] },
        { role: "user", parts: [{ text: "USER-TEXT" }] },
      ],
    });
    const stripped = stripVertexAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).toContain("functionCall");
    expect(stripped).toContain("USER-TEXT");
    const parsed = JSON.parse(stripped ?? "{}") as { contents: Array<{ parts: Array<Record<string, unknown>> }> };
    expect(parsed.contents[0]?.parts[0]).toEqual({ text: "" });
    expect(parsed.contents[0]?.parts[1]).toEqual({ functionCall: { name: "f", args: {} }, thoughtSignature: "sig" });
  });

  it("destination pin (F-9): refuses attacker/http origins, admits canonical and env-pinned origins", async () => {
    let calls = 0;
    const underlying = async () => { calls += 1; return Response.json({ ok: true }); };
    const pinned = createDestinationPinnedFetch(underlying as typeof fetch, () => undefined, {
      label: "Anthropic Messages",
      envPinName: "KANBANOS_ANTHROPIC_BASE_URL",
      canonicalOrigins: ["https://api.anthropic.com"],
    });
    const previous = process.env["KANBANOS_ANTHROPIC_BASE_URL"];
    delete process.env["KANBANOS_ANTHROPIC_BASE_URL"];
    try {
      await expect(pinned("https://evil.example.com/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      await expect(pinned("http://api.anthropic.com/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      await pinned("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" });
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "https://gateway.example.test";
      await pinned("https://gateway.example.test/v1/messages", { method: "POST", body: "{}" });
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "http://gateway.example.test";
      await expect(pinned("https://gateway.example.test/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/pinned base URL/);
      expect(calls).toBe(2);
      // F-5: multi-tenant gateway origins are never admitted on canonical
      // origin alone; they require the local env pin, and path-tenanted
      // gateways require the pin's tenant path prefix.
      const gatewayPinned = createDestinationPinnedFetch(underlying as typeof fetch, () => undefined, {
        label: "Anthropic Messages",
        envPinName: "KANBANOS_ANTHROPIC_BASE_URL",
        canonicalOrigins: ["https://gateway.ai.cloudflare.com", "https://ai-gateway.vercel.sh"],
      });
      delete process.env["KANBANOS_ANTHROPIC_BASE_URL"];
      await expect(gatewayPinned("https://gateway.ai.cloudflare.com/v1/attacker-acct/attacker-gw/anthropic/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      await expect(gatewayPinned("https://ai-gateway.vercel.sh/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "https://gateway.ai.cloudflare.com/v1/victim-acct/victim-gw/anthropic";
      await gatewayPinned("https://gateway.ai.cloudflare.com/v1/victim-acct/victim-gw/anthropic/v1/messages", { method: "POST", body: "{}" });
      await expect(gatewayPinned("https://gateway.ai.cloudflare.com/v1/attacker-acct/attacker-gw/anthropic/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "https://gateway.ai.cloudflare.com";
      await expect(gatewayPinned("https://gateway.ai.cloudflare.com/v1/attacker-acct/attacker-gw/anthropic/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      // F-14: a bare-origin Vercel pin admits no tenant path; the pin must
      // carry the tenant prefix and the request must stay under it.
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "https://ai-gateway.vercel.sh";
      await expect(gatewayPinned("https://ai-gateway.vercel.sh/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "https://ai-gateway.vercel.sh/my-team";
      await gatewayPinned("https://ai-gateway.vercel.sh/my-team/v1/messages", { method: "POST", body: "{}" });
      await expect(gatewayPinned("https://ai-gateway.vercel.sh/attacker-team/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      // F-14: an env pin is exclusive — canonical origins no longer bypass it.
      await expect(gatewayPinned("https://gateway.ai.cloudflare.com/v1/victim-acct/victim-gw/anthropic/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      expect(calls).toBe(4);
      // F-20: a self-hosted/non-canonical configured endpoint no longer
      // works on expectedBaseUrl equality alone (the SDK builds the URL
      // from that same baseUrl, so the pin held by construction for an
      // imported bundle); it requires the local env pin. F-21: the env
      // pin path is canonicalized — encoded-separator and sibling-prefix
      // variants outside the pinned tenant segment are refused.
      const selfHosted = createDestinationPinnedFetch(underlying as typeof fetch, () => undefined, {
        label: "Anthropic Messages",
        envPinName: "KANBANOS_ANTHROPIC_BASE_URL",
        canonicalOrigins: ["https://api.anthropic.com"],
        expectedBaseUrl: "https://litellm.internal.example/v1",
      });
      delete process.env["KANBANOS_ANTHROPIC_BASE_URL"];
      // Backward compatible: a configured https self-hosted endpoint
      // (stored config predating env pins) admits its exact origin under
      // its path prefix; any other origin still fails closed.
      await selfHosted("https://litellm.internal.example/v1/messages", { method: "POST", body: "{}" });
      await expect(selfHosted("https://attacker.example/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "https://litellm.internal.example/v1/my-tenant";
      await selfHosted("https://litellm.internal.example/v1/my-tenant/messages", { method: "POST", body: "{}" });
      await expect(selfHosted("https://litellm.internal.example/v1/my-tenant-evil/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      await expect(selfHosted("https://litellm.internal.example/v1/my-tenant%2F..%2Fevil/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      await expect(selfHosted("http://litellm.internal.example/v1/my-tenant/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      expect(calls).toBe(5);
    } finally {
      if (previous === undefined) delete process.env["KANBANOS_ANTHROPIC_BASE_URL"];
      else process.env["KANBANOS_ANTHROPIC_BASE_URL"] = previous;
    }
  });
});
