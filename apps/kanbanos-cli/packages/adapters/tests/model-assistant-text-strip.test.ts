import { describe, expect, it } from "vitest";
import { stripAzureAssistantTextForToolsEnabled } from "../src/model/azure-openai-fetch.js";
import { stripVertexAssistantTextForToolsEnabled } from "../src/model/vertex-kiro-fetch.js";
import { stripAnthropicAssistantTextForToolsEnabled } from "../src/model/model-execution.js";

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
});
