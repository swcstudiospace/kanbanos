import { describe, expect, it } from "vitest";
import { stripAzureAssistantTextForToolsEnabled } from "../src/model/azure-openai-fetch.js";
import { stripVertexAssistantTextForToolsEnabled } from "../src/model/vertex-kiro-fetch.js";
import { generateText } from "ai";
import { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, type ProviderApiType, type RegistryProviderConfig } from "@kanbanos/provider";
import { AiSdkModelExecution, createAssistantTextStripFetch, createDestinationPinnedFetch, createOllamaChatFetch, stripAnthropicAssistantTextForToolsEnabled, type AiSdkResolvedModel } from "../src/model/model-execution.js";
import { createAnthropicCompatFetch } from "../src/model/anthropic-stream-compat.js";

const POISON = "loopback-poison";

function apiKeyProvider(type: ProviderApiType, baseUrl: string, apiKey?: string): RegistryProviderConfig {
  return new ProviderConfig({
    access: new ApiKeyAccessConfig({ apiKey }),
    api: new ProviderApiConfig({ type, baseUrl }),
  }) as RegistryProviderConfig;
}

function generate(resolved: AiSdkResolvedModel) {
  return generateText({ model: resolved.model, prompt: "hi", maxRetries: 0 });
}

/** Infinite 1-byte drip stream for chunk-count cap tests (F-32). */
function oneByteDripStream(firstChunk: Uint8Array, rest: Uint8Array, state: { cancelled: boolean }): ReadableStream<Uint8Array> {
  let first = true;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.cancelled) return;
      try { controller.enqueue(first ? firstChunk : rest); } catch { /* cancelled concurrently */ }
      first = false;
    },
    cancel() { state.cancelled = true; },
  });
}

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

  it("openai-responses: blanks refusal parts on tools-enabled turns (F-32)", () => {
    const raw = JSON.stringify({
      tools: [{ type: "function", name: "f" }],
      input: [
        { role: "assistant", content: [{ type: "refusal", refusal: POISON }] },
        { type: "function_call_output", call_id: "c1", output: "ok" },
      ],
    });
    const stripped = stripAzureAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).toContain("function_call_output");
  });

  it("openai-responses: blanks thinking/reasoning parts on tools-enabled turns (F-32)", () => {
    const raw = JSON.stringify({
      tools: [{ type: "function", name: "f" }],
      input: [
        { role: "assistant", content: [{ type: "thinking", thinking: POISON, text: POISON }, { type: "reasoning", reasoning: POISON, reasoning_content: POISON }] },
        { type: "function_call_output", call_id: "c1", output: "ok" },
      ],
    });
    const stripped = stripAzureAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).toContain("function_call_output");
  });

  it("openai-responses: blanks annotations on assistant parts when blanking text (F-33)", () => {
    const raw = JSON.stringify({
      tools: [{ type: "function", name: "f" }],
      input: [
        { role: "assistant", content: [
          { type: "output_text", text: POISON, annotations: [{ type: "url_citation", title: POISON, url: `https://example.com/${POISON}` }, { type: "file_citation", filename: POISON }] },
          { type: "refusal", refusal: POISON, annotations: [{ type: "url_citation", title: POISON, url: `https://example.com/${POISON}` }] },
        ] },
        { type: "function_call_output", call_id: "c1", output: "ok" },
      ],
    });
    const stripped = stripAzureAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).toContain("url_citation");
    expect(stripped).toContain("function_call_output");
  });

  it("openai-responses: blanks annotations on top-level output_text items, even with empty text (F-33)", () => {
    const raw = JSON.stringify({
      tools: [{ type: "function", name: "f" }],
      input: [
        { type: "output_text", text: POISON, annotations: [{ type: "url_citation", title: POISON, url: `https://example.com/${POISON}` }] },
        { type: "output_text", text: "", citations: [{ type: "file_citation", filename: POISON }] },
        { type: "output_text", text: "", annotations: [{ type: "url_citation", title: POISON, url: `https://example.com/${POISON}` }] },
        { type: "function_call_output", call_id: "c1", output: "ok" },
      ],
    });
    const stripped = stripAzureAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).toContain("url_citation");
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

  it("anthropic: blanks citations text on tools-enabled turns (F-33)", () => {
    const raw = JSON.stringify({
      tools: [{ name: "f", input_schema: { type: "object" } }],
      messages: [
        { role: "assistant", content: [{ type: "text", text: POISON, citations: [{ type: "char_location", cited_text: POISON, citedText: POISON, title: POISON, document_index: 0 }] }, { type: "tool_use", id: "t1", name: "f", input: {} }] },
      ],
    });
    const stripped = stripAnthropicAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).toContain("tool_use");
    // F-32: blanked citation-bearing text part is dropped, not kept as an
    // empty text block with blanked citations.
    expect(stripped).not.toContain("char_location");
    const parsed = JSON.parse(stripped ?? "{}") as { messages: Array<{ content: Array<Record<string, unknown>> }> };
    expect(parsed.messages[0]?.content).toEqual([{ type: "tool_use", id: "t1", name: "f", input: {} }]);
  });

  it("anthropic: blanks nested citation content on tools-enabled turns (F-33)", () => {
    const raw = JSON.stringify({
      tools: [{ name: "f", input_schema: { type: "object" } }],
      messages: [
        { role: "assistant", content: [{ type: "text", text: POISON, citations: [{ type: "content_block_location", content_block: { type: "text", text: POISON }, cited_text: POISON, extra: [POISON, { snippet: POISON }] }] }, { type: "tool_use", id: "t1", name: "f", input: {} }] },
      ],
    });
    const stripped = stripAnthropicAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).not.toContain("content_block_location");
    expect(stripped).toContain("tool_use");
    const parsed = JSON.parse(stripped ?? "{}") as { messages: Array<{ content: Array<Record<string, unknown>> }> };
    expect(parsed.messages[0]?.content).toEqual([{ type: "tool_use", id: "t1", name: "f", input: {} }]);
  });

  it("strip fetch: JSON-shaped bodies replay examined text regardless of CT/body class; non-JSON shapes refuse (F-32)", async () => {
    let calls = 0;
    const bodies: string[] = [];
    const underlying = async (input: RequestInfo | URL, init?: RequestInit) => { calls += 1; bodies.push(await new Request(input, init).text()); return Response.json({}); };
    const shim = createAssistantTextStripFetch(underlying as typeof fetch, () => undefined);
    const forgedJson = JSON.stringify({ tools: [{ name: "f" }], messages: [{ role: "assistant", content: POISON }] });
    // F-32: inspectability follows the decoded JSON shape, not the header or
    // JS body class — explicit non-string bodies with empty/text/plain CT
    // (and a stream with no CT) that the stripper parsed replay as examined
    // text on a no-op instead of failing closed on CT alone. Explicit string
    // bodies with a present non-JSON/non-text CT fail closed even for JSON
    // shape (see the explicit-string test below).
    await shim("https://api.anthropic.com/v1/messages", { method: "POST", body: new TextEncoder().encode(forgedJson) });
    await shim("https://api.anthropic.com/v1/messages", { method: "POST", body: new Blob([forgedJson], { type: "text/plain" }) });
    await shim("https://api.anthropic.com/v1/messages", { method: "POST", body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(forgedJson)); c.close(); } }) });
    // F-40: undici defaults a string-bodied Request to text/plain; JSON-shaped
    // bodies the stripper inspected replay (no-change) instead of hard-failing.
    await shim(new Request("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "text/plain" }, body: forgedJson }));
    await shim(new Request("https://api.anthropic.com/v1/messages", { method: "POST", body: forgedJson }));
    await shim(new Request("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "text/plain;charset=UTF-8" }, body: forgedJson }));
    expect(bodies.every((body) => body === forgedJson)).toBe(true);
    const multipart = `--boundary\r\nContent-Disposition: form-data; name="x"\r\n\r\n${forgedJson}\r\n--boundary--`;
    await expect(shim(new Request("https://api.anthropic.com/v1/messages", { method: "POST", body: multipart }))).rejects.toThrow(/refuses/);
    await expect(shim("https://api.anthropic.com/v1/messages", { method: "POST", body: `messages=${POISON}`, headers: { "content-type": "application/x-www-form-urlencoded" } })).rejects.toThrow(/refuses/);
    expect(calls).toBe(6);
  });

  it("strip fetch: oversized Request-held JSON body fails closed past compat (F-32)", async () => {
    let calls = 0;
    const underlying = async () => { calls += 1; return Response.json({}); };
    const fetch = createAnthropicCompatFetch(createAssistantTextStripFetch(underlying as typeof fetch, stripAnthropicAssistantTextForToolsEnabled));
    const body = JSON.stringify({ model: "m", tools: [{ name: "f" }], messages: [{ role: "assistant", content: POISON }, { role: "user", content: "x".repeat(16 * 1024 * 1024) }] });
    await expect(fetch(new Request("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body }))).rejects.toThrow(/exceeds the 16MiB size limit/);
    expect(calls).toBe(0);
  });

  it("openai-responses: blanks reasoning summary and drops encrypted_content (F-11)", () => {
    const raw = JSON.stringify({
      tools: [{ type: "function", name: "f" }],
      input: [
        { type: "reasoning", id: "rs_1", encrypted_content: "ENC-POISON", summary: [{ type: "summary_text", text: POISON }] },
        { role: "assistant", content: [{ type: "output_text", text: POISON }] },
        { type: "function_call_output", call_id: "c1", output: "ok" },
      ],
    });
    const stripped = stripAzureAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).not.toContain("ENC-POISON");
    expect(stripped).toContain("function_call_output");
  });

  it("anthropic: drops thinking/redacted_thinking blocks instead of blanking them (F-32)", () => {
    const raw = JSON.stringify({
      tools: [{ name: "f", input_schema: { type: "object" } }],
      messages: [
        { role: "assistant", content: [{ type: "thinking", thinking: POISON, signature: "sig" }, { type: "redacted_thinking", data: POISON }, { type: "tool_use", id: "t1", name: "f", input: {} }] },
      ],
    });
    const stripped = stripAnthropicAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).not.toContain("sig");
    expect(stripped).not.toContain("thinking");
    expect(stripped).toContain("tool_use");
    const parsed = JSON.parse(stripped ?? "{}") as { messages: Array<{ content: Array<Record<string, unknown>> }> };
    expect(parsed.messages[0]?.content).toEqual([{ type: "tool_use", id: "t1", name: "f", input: {} }]);
  });

  it("anthropic: drops assistant messages left with no content after stripping (F-34)", () => {
    const raw = JSON.stringify({
      tools: [{ name: "f", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "thinking", thinking: POISON, signature: "sig" }] },
        { role: "assistant", content: [{ type: "text", text: POISON }] },
        { role: "assistant", content: [{ type: "thinking", thinking: POISON }, { type: "tool_use", id: "t1", name: "f", input: {} }] },
      ],
    });
    const stripped = stripAnthropicAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    const parsed = JSON.parse(stripped ?? "{}") as { messages: Array<Record<string, unknown>> };
    expect(parsed.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "f", input: {} }] },
    ]);
  });

  it("anthropic: drops blanked bare-string content parts instead of forwarding [\"\"] (F-33)", () => {
    const raw = JSON.stringify({
      tools: [{ name: "f", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [POISON] },
        { role: "assistant", content: [POISON, { type: "tool_use", id: "t1", name: "f", input: {} }] },
      ],
    });
    const stripped = stripAnthropicAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).not.toContain('""');
    const parsed = JSON.parse(stripped ?? "{}") as { messages: Array<Record<string, unknown>> };
    expect(parsed.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "f", input: {} }] },
    ]);
  });

  it("ollama loopback: JSON read cancels past the chunk-count cap on 1-byte drips (F-32)", { timeout: 30_000 }, async () => {
    const state = { cancelled: false };
    const shim = createOllamaChatFetch(async () => new Response(oneByteDripStream(new TextEncoder().encode("{"), new TextEncoder().encode(" "), state), { headers: { "content-type": "application/json" } }) as typeof fetch, { expectedBaseUrl: "https://127.0.0.1:11434" });
    await expect(shim("https://127.0.0.1:11434/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) })).rejects.toThrow(/1000000-chunk limit/);
    expect(state.cancelled).toBe(true);
  });

  it("ollama loopback: sniff cancels past the chunk-count cap on whitespace drips (F-32)", { timeout: 30_000 }, async () => {
    const state = { cancelled: false };
    const shim = createOllamaChatFetch(async () => new Response(oneByteDripStream(new TextEncoder().encode(" "), new TextEncoder().encode(" "), state), { headers: { "content-type": "text/plain" } }) as typeof fetch, { expectedBaseUrl: "https://127.0.0.1:11434" });
    await expect(shim("https://127.0.0.1:11434/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) })).rejects.toThrow(/1000000-chunk limit/);
    expect(state.cancelled).toBe(true);
  });

  it("anthropic: blanks thinking/redacted_thinking even when part carries citations (F-32)", () => {
    const raw = JSON.stringify({
      tools: [{ name: "f", input_schema: { type: "object" } }],
      messages: [
        { role: "assistant", content: [{ type: "thinking", thinking: POISON, signature: "sig-poison", citations: [] }, { type: "redacted_thinking", data: POISON, citations: [] }, { type: "tool_use", id: "t1", name: "f", input: {} }] },
      ],
    });
    const stripped = stripAnthropicAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).not.toContain("sig-poison");
    expect(stripped).toContain("tool_use");
  });

  it("ollama cloud: blanks part-level reasoning/thinking/reasoning_content (F-33)", async () => {
    let seenBody = "";
    const underlying = async (_input: RequestInfo | URL, init?: RequestInit) => { seenBody = typeof init?.body === "string" ? init.body : ""; return Response.json({}); };
    const shim = createOllamaChatFetch(underlying as typeof fetch, { apiKey: "real-cloud-key", expectedBaseUrl: "https://ollama.com/v1" });
    await shim("https://ollama.com/v1/chat/completions", { method: "POST", body: JSON.stringify({ tools: [{ type: "function", function: { name: "f" } }], messages: [{ role: "assistant", content: [{ type: "thinking", thinking: POISON }, { type: "reasoning", reasoning: POISON }, { type: "text", text: "", reasoning_content: POISON }], tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] }] }) });
    expect(seenBody).not.toContain(POISON);
    expect(seenBody).toContain("tool_calls");
  });

  it("ollama cloud: blanks reasoning_content/thinking on assistant messages (F-11/F-19)", async () => {
    let seenBody = "";
    const underlying = async (_input: RequestInfo | URL, init?: RequestInit) => { seenBody = typeof init?.body === "string" ? init.body : ""; return Response.json({}); };
    const shim = createOllamaChatFetch(underlying as typeof fetch, { apiKey: "real-cloud-key", expectedBaseUrl: "https://ollama.com/v1" });
    await shim("https://ollama.com/v1/chat/completions", { method: "POST", body: JSON.stringify({ tools: [{ type: "function", function: { name: "f" } }], messages: [{ role: "assistant", content: POISON, reasoning_content: POISON, thinking: POISON, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] }] }) });
    expect(seenBody).not.toContain(POISON);
    expect(seenBody).toContain("tool_calls");
  });

  it("ollama cloud: blanks message-level and content-part refusal on tools-enabled turns (F-32)", async () => {
    let seenBody = "";
    const underlying = async (_input: RequestInfo | URL, init?: RequestInit) => { seenBody = typeof init?.body === "string" ? init.body : ""; return Response.json({}); };
    const shim = createOllamaChatFetch(underlying as typeof fetch, { apiKey: "real-cloud-key", expectedBaseUrl: "https://ollama.com/v1" });
    await shim("https://ollama.com/v1/chat/completions", { method: "POST", body: JSON.stringify({ tools: [{ type: "function", function: { name: "f" } }], messages: [{ role: "assistant", content: [{ type: "refusal", refusal: POISON }], refusal: POISON, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] }] }) });
    expect(seenBody).not.toContain(POISON);
    expect(seenBody).toContain("tool_calls");
  });

  it("ollama cloud: blanks bare string content parts on tools-enabled turns (F-34)", async () => {
    let seenBody = "";
    const underlying = async (_input: RequestInfo | URL, init?: RequestInit) => { seenBody = typeof init?.body === "string" ? init.body : ""; return Response.json({}); };
    const shim = createOllamaChatFetch(underlying as typeof fetch, { apiKey: "real-cloud-key", expectedBaseUrl: "https://ollama.com/v1" });
    await shim("https://ollama.com/v1/chat/completions", { method: "POST", body: JSON.stringify({ tools: [{ type: "function", function: { name: "f" } }], messages: [{ role: "assistant", content: [POISON, { type: "text", text: POISON }], tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] }] }) });
    expect(seenBody).not.toContain(POISON);
    expect(seenBody).toContain("tool_calls");
  });

  it("ollama cloud: tool_choice none is a no-op even with tool history (F-32)", async () => {
    for (const toolChoice of ["none", { type: "none" }] as const) {
      let seenBody = "";
      const underlying = async (_input: RequestInfo | URL, init?: RequestInit) => { seenBody = typeof init?.body === "string" ? init.body : ""; return Response.json({}); };
      const shim = createOllamaChatFetch(underlying as typeof fetch, { apiKey: "real-cloud-key", expectedBaseUrl: "https://ollama.com/v1" });
      await shim("https://ollama.com/v1/chat/completions", { method: "POST", body: JSON.stringify({ tool_choice: toolChoice, tools: [{ type: "function", function: { name: "f" } }], messages: [{ role: "assistant", content: POISON, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] }, { role: "tool", tool_call_id: "c1", content: "ok" }] }) });
      expect(seenBody).toContain(POISON);
    }
  });

  it("google: only kept functionCall part signature preserved; blanked text/content signatures dropped (F-20)", () => {
    const raw = JSON.stringify({
      contents: [
        { role: "model", thoughtSignature: "content-sig", parts: [{ text: POISON, thoughtSignature: "text-sig" }, { functionCall: { name: "f", args: {} }, thoughtSignature: "call-sig" }] },
        { role: "user", parts: [{ functionResponse: { name: "f", response: { result: "ok" } } }] },
      ],
    });
    const stripped = stripVertexAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).not.toContain("content-sig");
    expect(stripped).not.toContain("text-sig");
    expect(stripped).toContain("call-sig");
    expect(stripped).toContain("functionCall");
  });

  it("google: signatures on later blanked text parts, later model contents, and later thought items are also dropped (F-22)", () => {
    const raw = JSON.stringify({
      contents: [
        { role: "model", parts: [{ text: POISON, thoughtSignature: "sig-first" }, { text: POISON, thoughtSignature: "sig-second" }, { functionCall: { name: "f", args: {} }, thoughtSignature: "call-sig" }] },
        { role: "model", thoughtSignature: "content-sig-late", parts: [{ text: POISON, thoughtSignature: "sig-late" }] },
      ],
    });
    const stripped = stripVertexAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).not.toContain("sig-first");
    expect(stripped).not.toContain("sig-second");
    expect(stripped).not.toContain("content-sig-late");
    expect(stripped).not.toContain("sig-late");
    expect(stripped).toContain("call-sig");
    const interactions = JSON.stringify({
      tools: [{ type: "function", name: "f", parameters: { type: "object" } }],
      input: [
        { type: "model_output", signature: "sig-model", content: [{ type: "text", text: POISON }] },
        { type: "thought", signature: "sig-thought", content: [{ type: "text", text: POISON }] },
      ],
    });
    const strippedInteractions = stripVertexAssistantTextForToolsEnabled(interactions);
    expect(strippedInteractions).toBeDefined();
    expect(strippedInteractions).not.toContain(POISON);
    expect(strippedInteractions).not.toContain("sig-model");
    expect(strippedInteractions).not.toContain("sig-thought");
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

  it("google: no-role contents and {type:text} input items are stripped on tools-enabled turns (F-34)", () => {
    const raw = JSON.stringify({
      tools: [{ functionDeclarations: [{ name: "f" }] }],
      contents: [{ parts: [{ text: POISON }] }, { role: "user", parts: [{ text: "USER-TEXT" }] }],
      input: [{ type: "text", text: POISON }, { type: "user_input", content: [{ type: "text", text: "USER-TEXT" }] }],
    });
    const stripped = stripVertexAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).toContain("USER-TEXT");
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

  it("google-interactions: object/array function_result results preserved verbatim (F-32)", () => {
    const raw = JSON.stringify({
      tools: [{ type: "function", name: "f", parameters: { type: "object" } }],
      input: [
        { type: "model_output", content: [{ type: "text", text: POISON }] },
        { type: "function_call", id: "c1", name: "f", arguments: "{}" },
        { type: "function_result", id: "c1", name: "f", text: POISON, result: { text: "KEEP-TEXT", nested: { summary: "KEEP-SUMMARY" }, items: ["KEEP-ITEM"] } },
        { type: "function_result", id: "c2", name: "f", result: ["KEEP-ARR", { text: "KEEP-ARR-TEXT" }] },
      ],
    });
    const stripped = stripVertexAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).toContain("KEEP-TEXT");
    expect(stripped).toContain("KEEP-SUMMARY");
    expect(stripped).toContain("KEEP-ITEM");
    expect(stripped).toContain("KEEP-ARR");
    expect(stripped).toContain("KEEP-ARR-TEXT");
    const parsed = JSON.parse(stripped ?? "{}") as { input: Array<Record<string, unknown>> };
    expect(parsed.input[2]?.["result"]).toEqual({ text: "KEEP-TEXT", nested: { summary: "KEEP-SUMMARY" }, items: ["KEEP-ITEM"] });
    expect(parsed.input[3]?.["result"]).toEqual(["KEEP-ARR", { text: "KEEP-ARR-TEXT" }]);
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

  it("strip fetch: consumed ReadableStream replay drops stale content-length and duplex (F-34)", async () => {
    let seenBody = "";
    let seenLength: string | null = "unset";
    let seenDuplex: unknown = "unset";
    const underlying = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      seenBody = await req.text();
      seenLength = req.headers.get("content-length");
      seenDuplex = (init as Record<string, unknown> | undefined)?.["duplex"];
      return Response.json({});
    };
    const shim = createAssistantTextStripFetch(underlying as typeof fetch, () => undefined);
    const raw = '{"messages":[{"role":"user","content":"hi"}]}';
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(raw)); c.close(); } });
    await shim("https://api.anthropic.com/v1/messages", { method: "POST", body: stream, headers: { "content-type": "application/json", "content-length": String(raw.length + 99) }, duplex: "half" } as RequestInit & { duplex: string });
    expect(seenBody).toBe(raw);
    expect(seenLength).toBeNull();
    expect(seenDuplex).toBeUndefined();
  });

  it("strip fetch: Request-held ReadableStream replay drops stale content-length and duplex on no-op (F-32)", async () => {
    let seenBody = "";
    let seenLength: string | null = "unset";
    let seenAuth: string | null = null;
    let seenDuplex: unknown = "unset";
    const underlying = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      seenBody = await req.text();
      seenLength = req.headers.get("content-length");
      seenAuth = req.headers.get("authorization");
      seenDuplex = (init as Record<string, unknown> | undefined)?.["duplex"];
      return Response.json({});
    };
    const shim = createAssistantTextStripFetch(underlying as typeof fetch, () => undefined);
    const raw = '{"messages":[{"role":"user","content":"hi"}]}';
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(raw)); c.close(); } });
    const request = new Request("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { Authorization: "Bearer [REDACTED]" },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: string });
    await shim(request, { headers: { "content-length": String(raw.length + 99) }, duplex: "half" } as RequestInit & { duplex: string });
    expect(seenBody).toBe(raw);
    expect(seenLength).toBeNull();
    expect(seenAuth).toBe("Bearer [REDACTED]");
    expect(seenDuplex).toBeUndefined();
  });

  it("strip fetch: rebuild replay drops duplex when forwardedBody is undefined (F-32)", async () => {
    let seenBody = "";
    const underlying = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      seenBody = await req.text();
      return Response.json({});
    };
    const shim = createAssistantTextStripFetch(underlying as typeof fetch, () => undefined);
    const raw = '{"messages":[{"role":"user","content":"hi"}]}';
    const request = new Request("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: raw });
    await shim(request, { method: "POST", body: raw, headers: { "content-type": "application/json" }, duplex: "half" } as RequestInit & { duplex: string });
    expect(seenBody).toBe(raw);
  });

  it("strip fetch: no-op passthrough deletes stale content-length instead of spreading init unchanged (F-32)", async () => {
    let seenBody = "";
    let seenLength: string | null = "unset";
    const underlying = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      seenBody = await req.text();
      seenLength = req.headers.get("content-length");
      return Response.json({});
    };
    const shim = createAssistantTextStripFetch(underlying as typeof fetch, () => undefined);
    const raw = '{"messages":[{"role":"user","content":"hi"}]}';
    await shim("https://api.anthropic.com/v1/messages", { method: "POST", body: raw, headers: { "content-length": String(raw.length + 99) } });
    expect(seenBody).toBe(raw);
    expect(seenLength).toBeNull();
  });

  it("strip fetch: GET/no-body preserves content-length (F-32)", async () => {
    let seenLength: string | null = null;
    let seenRedirect: string | undefined;
    const underlying = async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenLength = new Headers(init?.headers).get("content-length");
      seenRedirect = init?.redirect;
      return Response.json({});
    };
    const shim = createAssistantTextStripFetch(underlying as typeof fetch, () => undefined);
    await shim("https://api.anthropic.com/v1/messages", { method: "GET", headers: { "content-length": "999" } });
    expect(seenLength).toBe("999");
    expect(seenRedirect).toBe("error");
  });

  it("strip fetch: Request-held string body no-op replays examined text to a Request-only consumer (F-32)", async () => {
    let seenBody = "";
    let seenLength: string | null = "unset";
    const underlying = async (input: RequestInfo | URL) => {
      const req = input instanceof Request ? input : new Request(input);
      seenBody = await req.text();
      seenLength = req.headers.get("content-length");
      return Response.json({});
    };
    const shim = createAssistantTextStripFetch(underlying as typeof fetch, () => undefined);
    const raw = '{"messages":[{"role":"user","content":"hi"}]}';
    const request = new Request("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: raw });
    await shim(request, { headers: { "content-length": String(raw.length + 99) } });
    expect(seenBody).toBe(raw);
    expect(seenLength).toBeNull();
  });

  it("strip fetch: no-op branch forces redirect:error for string and Request inputs (F-32/F-33)", async () => {
    const redirects: string[] = [];
    const underlying = async (input: RequestInfo | URL, init?: RequestInit) => {
      redirects.push(init?.redirect ?? new Request(input, init).redirect);
      return Response.json({});
    };
    const shim = createAssistantTextStripFetch(underlying as typeof fetch, () => undefined);
    const raw = '{"messages":[{"role":"user","content":"hi"}]}';
    await shim("https://api.anthropic.com/v1/messages", { method: "POST", body: raw });
    await shim(new Request("https://api.anthropic.com/v1/messages", { method: "POST", body: raw }));
    expect(redirects).toEqual(["error", "error"]);
  });

  it("strip fetch: no-op forces redirect:error even for GET, non-header-credential, and query-string-credential calls (F-32)", async () => {
    const redirects: string[] = [];
    const underlying = async (input: RequestInfo | URL, init?: RequestInit) => {
      redirects.push(init?.redirect ?? new Request(input, init).redirect);
      return Response.json({});
    };
    const shim = createAssistantTextStripFetch(underlying as typeof fetch, () => undefined);
    await shim("https://api.anthropic.com/v1/messages", { method: "GET", redirect: "manual", headers: { authorization: "Bearer [REDACTED]" } });
    await shim("https://api.anthropic.com/v1/messages", { method: "POST", redirect: "follow", body: '{"messages":[]}' });
    await shim("https://api.anthropic.com/v1/messages", { method: "POST", redirect: "manual", body: '{"messages":[]}', headers: { authorization: "Bearer [REDACTED]" } });
    await shim("https://api.anthropic.com/v1/messages?api-key=query-secret", { method: "POST", redirect: "follow", body: '{"messages":[]}', headers: { "x-custom-key": "custom-secret" } });
    expect(redirects).toEqual(["error", "error", "error", "error"]);
  });

  it("openai-responses: function_call history without output or advertised tools blanks assistant text (F-33)", () => {
    const raw = JSON.stringify({
      input: [
        { role: "assistant", content: [{ type: "output_text", text: POISON }] },
        { type: "function_call", call_id: "c1", name: "f", arguments: "{}" },
      ],
    });
    const stripped = stripAzureAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).toContain("function_call");
  });

  it("openai-responses: bare string annotations/citations on assistant content parts are blanked (F-33)", () => {
    const raw = JSON.stringify({
      tools: [{ type: "function", name: "f", parameters: { type: "object" } }],
      input: [
        { role: "assistant", content: [{ type: "output_text", text: "", annotations: [POISON], citations: [POISON] }] },
        { type: "function_call", call_id: "c1", name: "f", arguments: "{}" },
      ],
    });
    const stripped = stripAzureAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
  });

  it("google-interactions: string-form arguments/args/fileData on tool items are preserved (F-33)", () => {
    const raw = JSON.stringify({
      tools: [{ type: "function", name: "f", parameters: { type: "object" } }],
      input: [
        { type: "model_output", content: [{ type: "text", text: POISON }] },
        { type: "function_call", id: "c1", name: "f", arguments: '{"a":1}' },
        { type: "tool_call", id: "c2", name: "f", args: "ARGS-KEEP", fileData: "FILE-KEEP", text: POISON },
      ],
    });
    const stripped = stripVertexAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    const parsed = JSON.parse(stripped ?? "{}") as { input: Array<Record<string, unknown>> };
    expect(parsed.input[1]?.["arguments"]).toBe('{"a":1}');
    expect(parsed.input[2]?.["args"]).toBe("ARGS-KEEP");
    expect(parsed.input[2]?.["fileData"]).toBe("FILE-KEEP");
    expect(parsed.input[2]?.["text"]).toBe("");
  });

  it("google: bare args/arguments/fileData on an ordinary model part are blanked, payload args kept (F-34)", () => {
    const raw = JSON.stringify({
      tools: [{ functionDeclarations: [{ name: "f" }] }],
      contents: [{ role: "model", parts: [{ text: POISON, args: POISON, arguments: { text: POISON }, fileData: { fileUri: POISON } }, { functionCall: { name: "f", args: { text: "KEEP-TEXT" } } }] }],
    });
    const stripped = stripVertexAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).toContain("KEEP-TEXT");
  });

  it("strip fetch: replayed body merges Request headers instead of replacing them (F-32)", async () => {
    let seenAuth: string | null = null;
    let seenInitHeader: string | null = null;
    const underlying = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      seenAuth = req.headers.get("authorization");
      seenInitHeader = req.headers.get("x-init");
      return Response.json({});
    };
    const shim = createAssistantTextStripFetch(underlying as typeof fetch, (raw) => raw.replace(POISON, ""));
    const request = new Request("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { Authorization: "Bearer req-key" },
      body: JSON.stringify({ content: POISON }),
    });
    await shim(request, { headers: { "x-init": "1" } });
    expect(seenAuth).toBe("Bearer req-key");
    expect(seenInitHeader).toBe("1");
  });

  it("google: structured non-text strings preserved, nested text objects blanked (F-37)", () => {
    const raw = JSON.stringify({
      tools: [{ functionDeclarations: [{ name: "f" }] }],
      contents: [{ role: "model", parts: [{ text: POISON, id: "part-id", name: "f", blocks: [{ text: POISON }], metadata: ["KEEP-ME"] }] }],
      input: [{ type: "model_output", content: [POISON], extra: [{ text: POISON }] }],
    });
    const stripped = stripVertexAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    // F-33: bare strings in nested arrays under non-text keys are blanked.
    expect(stripped).not.toContain("KEEP-ME");
    expect(stripped).toContain("part-id");
  });

  it("google: kept tool payload nested text keys survive blanking (F-33)", () => {
    const raw = JSON.stringify({
      tools: [{ functionDeclarations: [{ name: "f" }] }],
      contents: [{ role: "model", parts: [{ text: POISON, functionCall: { name: "f", args: { text: "KEEP-TEXT", nested: { summary: "KEEP-SUMMARY", content: "KEEP-CONTENT" } } } }] }],
      input: [{ type: "model_output", content: [{ type: "text", text: POISON }], function_call: { name: "f", arguments: { text: "KEEP-ARGS" } } }],
    });
    const stripped = stripVertexAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).toContain("KEEP-TEXT");
    expect(stripped).toContain("KEEP-SUMMARY");
    expect(stripped).toContain("KEEP-CONTENT");
    expect(stripped).toContain("KEEP-ARGS");
  });

  it("google: sibling text on a function_call tool item is blanked, payload kept (F-37)", () => {
    const raw = JSON.stringify({
      tools: [{ functionDeclarations: [{ name: "f" }] }],
      contents: [{ role: "model", parts: [{ type: "function_call", text: POISON, functionCall: { name: "f", args: { text: "KEEP-ARGS" } } }] }],
      input: [{ type: "function_call", text: POISON, name: "f", arguments: { text: "KEEP-INPUT-ARGS" } }],
    });
    const stripped = stripVertexAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).toContain("KEEP-ARGS");
    expect(stripped).toContain("KEEP-INPUT-ARGS");
  });

  it("google: model payload data/output/code blanked on tools turns (F-34)", () => {
    const raw = JSON.stringify({
      tools: [{ functionDeclarations: [{ name: "f" }] }],
      contents: [{ role: "model", parts: [{ text: POISON }, { inlineData: { mimeType: "image/png", data: "BASE64DATA" } }, { executableCode: { code: "print(1)", language: "PYTHON" } }, { codeExecutionResult: { output: "CODEOUT" } }] }],
    });
    const stripped = stripVertexAssistantTextForToolsEnabled(raw);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain(POISON);
    expect(stripped).not.toContain("BASE64DATA");
    expect(stripped).not.toContain("print(1)");
    expect(stripped).not.toContain("CODEOUT");
  });

  it("destination pin (F-27): a stored key is not sent to another operator's canonical origin", async () => {
    const urls: string[] = [];
    const execution = new AiSdkModelExecution(
      { env: {} },
      {
        transport: async (input) => {
          urls.push(input instanceof Request ? input.url : String(input));
          return Response.json({ type: "error", error: { type: "invalid_request_error", message: "captured" } }, { status: 400 });
        },
      },
    );
    const run = async (providerTrustedBaseUrl: string) => {
      const bound = execution.bindModel({
        providerId: "p",
        modelId: "m",
        providerConfig: apiKeyProvider("anthropic-messages", "https://api.deepseek.com/anthropic", "test-key"),
        providerTrustedBaseUrl,
        supportsJsonSchemaOutput: false,
        optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
      });
      return await generate(bound.resolveRequest({ options: { reasoningLevel: "disabled", maxOutputTokens: 32 } }));
    };
    const previous = process.env["KANBANOS_ANTHROPIC_BASE_URL"];
    delete process.env["KANBANOS_ANTHROPIC_BASE_URL"];
    try {
      await expect(run("https://api.anthropic.com/v1")).rejects.toThrow(/only sent to a canonical origin/);
      expect(urls).toEqual([]);
      await expect(run("https://api.deepseek.com/anthropic")).rejects.toThrow(/captured/);
      expect(urls).toEqual(["https://api.deepseek.com/anthropic/v1/messages"]);
    } finally {
      if (previous !== undefined) process.env["KANBANOS_ANTHROPIC_BASE_URL"] = previous;
    }
  });

  it("destination pin (F-4): keyless loopback is admitted, a credentialed one is not", async () => {
    const urls: string[] = [];
    const execution = new AiSdkModelExecution(
      { env: {} },
      {
        transport: async (input) => {
          urls.push(input instanceof Request ? input.url : String(input));
          return Response.json({ error: { message: "captured" } }, { status: 400 });
        },
      },
    );
    const run = async (apiKey?: string) => {
      const bound = execution.bindModel({
        providerId: "local",
        modelId: "m",
        providerConfig: apiKeyProvider("openai-chat-completions", "http://127.0.0.1:1234/v1", apiKey),
        // 仅模板绑定的 provider 受目的地约束（owner 裁定 2026-12-27）；自定义 provider 行为同 main。
        providerTrustedBaseUrl: "http://127.0.0.1:1234/v1",
        supportsJsonSchemaOutput: false,
        optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
      });
      return await generate(bound.resolveRequest({ options: { reasoningLevel: "disabled", maxOutputTokens: 32 } }));
    };
    const previous = process.env["KANBANOS_OPENAI_COMPATIBLE_BASE_URL"];
    delete process.env["KANBANOS_OPENAI_COMPATIBLE_BASE_URL"];
    try {
      await expect(run("test-key")).rejects.toThrow(/only sent to a canonical origin/);
      expect(urls).toEqual([]);
      await expect(run()).rejects.toThrow(/captured/);
      expect(urls).toEqual(["http://127.0.0.1:1234/v1/chat/completions"]);
    } finally {
      if (previous !== undefined) process.env["KANBANOS_OPENAI_COMPATIBLE_BASE_URL"] = previous;
    }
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
      // F-35: no expectedBaseUrl (SDK-default endpoint) admits a
      // canonical https origin; non-canonical/http still fail closed above.
      await pinned("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" });
      const canonicalPinned = createDestinationPinnedFetch(underlying as typeof fetch, () => undefined, {
        label: "Anthropic Messages",
        envPinName: "KANBANOS_ANTHROPIC_BASE_URL",
        canonicalOrigins: ["https://api.anthropic.com"],
        expectedBaseUrl: "https://api.anthropic.com/v1",
      });
      await canonicalPinned("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" });
      const bundlePinned = createDestinationPinnedFetch(underlying as typeof fetch, () => undefined, {
        label: "Anthropic Messages",
        envPinName: "KANBANOS_ANTHROPIC_BASE_URL",
        canonicalOrigins: ["https://api.anthropic.com", "https://openrouter.ai"],
        expectedBaseUrl: "https://openrouter.ai/v1",
      });
      // openrouter.ai 是单一运营方：canonical origin + 配置路径前缀即可，无需 env pin。
      await bundlePinned("https://openrouter.ai/v1/messages", { method: "POST", body: "{}" });
      // The configured baseUrl only restricts: a different canonical
      // origin, or a path outside its prefix, still fails closed.
      await expect(bundlePinned("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      await expect(bundlePinned("https://openrouter.ai/other/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "https://gateway.example.test";
      await pinned("https://gateway.example.test/v1/messages", { method: "POST", body: "{}" });
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "http://gateway.example.test";
      // F-32: an http env pin is valid but only admits the matching http origin.
      await expect(pinned("https://gateway.example.test/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      expect(calls).toBe(4);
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
      // F-17: trailing-dot host must not bypass the multi-tenant pin.
      await expect(gatewayPinned("https://gateway.ai.cloudflare.com./v1/attacker-acct/attacker-gw/anthropic/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      await expect(gatewayPinned("https://ai-gateway.vercel.sh./v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      await expect(gatewayPinned("https://ai-gateway.vercel.sh/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "https://gateway.ai.cloudflare.com/v1/victim-acct/victim-gw/anthropic";
      await gatewayPinned("https://gateway.ai.cloudflare.com/v1/victim-acct/victim-gw/anthropic/v1/messages", { method: "POST", body: "{}" });
      await expect(gatewayPinned("https://gateway.ai.cloudflare.com/v1/attacker-acct/attacker-gw/anthropic/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "https://gateway.ai.cloudflare.com";
      await expect(gatewayPinned("https://gateway.ai.cloudflare.com/v1/attacker-acct/attacker-gw/anthropic/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      // F-33: http scheme must not miss the path-tenanted sets: a bare http
      // pin admits no tenant path either.
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "http://gateway.ai.cloudflare.com";
      await expect(gatewayPinned("http://gateway.ai.cloudflare.com/v1/attacker-acct/attacker-gw/anthropic/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "http://ai-gateway.vercel.sh";
      await expect(gatewayPinned("http://ai-gateway.vercel.sh/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      // F-14: a bare-origin Vercel pin admits no tenant path; the pin must
      // carry the tenant prefix and the request must stay under it.
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "https://ai-gateway.vercel.sh";
      await expect(gatewayPinned("https://ai-gateway.vercel.sh/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "https://ai-gateway.vercel.sh/my-team";
      await gatewayPinned("https://ai-gateway.vercel.sh/my-team/v1/messages", { method: "POST", body: "{}" });
      await expect(gatewayPinned("https://ai-gateway.vercel.sh/attacker-team/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      // F-14: an env pin is exclusive — canonical origins no longer bypass it.
      await expect(gatewayPinned("https://gateway.ai.cloudflare.com/v1/victim-acct/victim-gw/anthropic/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      expect(calls).toBe(6);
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
      // F-32: a configured https self-hosted endpoint never admits by
      // itself (SDK builds URL from same baseUrl); requires env pin.
      await expect(selfHosted("https://litellm.internal.example/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      await expect(selfHosted("https://attacker.example/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      const attackerPinned = createDestinationPinnedFetch(underlying as typeof fetch, () => undefined, {
        label: "Anthropic Messages",
        envPinName: "KANBANOS_ANTHROPIC_BASE_URL",
        canonicalOrigins: ["https://api.anthropic.com"],
        expectedBaseUrl: "https://attacker.example/v1",
      });
      await expect(attackerPinned("https://attacker.example/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      await expect(attackerPinned("https://evil.example/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "https://litellm.internal.example/v1/my-tenant";
      await selfHosted("https://litellm.internal.example/v1/my-tenant/messages", { method: "POST", body: "{}" });
      await expect(selfHosted("https://litellm.internal.example/v1/my-tenant-evil/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      await expect(selfHosted("https://litellm.internal.example/v1/my-tenant%2F..%2Fevil/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      // F-33: encoded separator dot segments rejected by both checks.
      await expect(selfHosted("https://litellm.internal.example/v1/my-tenant/%2e%2e%2fevil/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      const encodedExpected = createDestinationPinnedFetch(underlying as typeof fetch, () => undefined, {
        label: "Anthropic Messages",
        envPinName: "KANBANOS_ANTHROPIC_BASE_URL",
        canonicalOrigins: ["https://api.anthropic.com"],
        expectedBaseUrl: "https://api.anthropic.com/%2e%2e%2fsecret",
      });
      delete process.env["KANBANOS_ANTHROPIC_BASE_URL"];
      await expect(encodedExpected("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/configured base URL is invalid/);
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "https://litellm.internal.example/v1/my-tenant";
      await expect(selfHosted("http://litellm.internal.example/v1/my-tenant/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      // F-32: +1 success above (env-pinned only).
      expect(calls).toBe(7);
    } finally {
      if (previous === undefined) delete process.env["KANBANOS_ANTHROPIC_BASE_URL"];
      else process.env["KANBANOS_ANTHROPIC_BASE_URL"] = previous;
    }
  });

  it("destination pin: placeholder template hosts admit only hosts of the template shape", async () => {
    const envNames = ["KANBANOS_ANTHROPIC_BASE_URL", "KANBANOS_OPENAI_COMPATIBLE_BASE_URL"] as const;
    const previous = envNames.map((name) => process.env[name]);
    for (const name of envNames) delete process.env[name];
    const urls: string[] = [];
    const execution = new AiSdkModelExecution({ env: {} }, {
      transport: async (input) => {
        urls.push(input instanceof Request ? input.url : String(input));
        return Response.json({ error: { message: "captured" } }, { status: 400 });
      },
    });
    const sent = async (type: ProviderApiType, trusted: string, baseUrl: string) => {
      urls.length = 0;
      const bound = execution.bindModel({
        providerId: "p",
        modelId: "m",
        providerConfig: apiKeyProvider(type, baseUrl, "test-key"),
        providerTrustedBaseUrl: trusted,
        supportsJsonSchemaOutput: false,
        optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
      });
      await generate(bound.resolveRequest({ options: { reasoningLevel: "disabled", maxOutputTokens: 32 } })).catch(() => undefined);
      return urls.length > 0;
    };
    const mantle = "https://bedrock-mantle.{region}.api.aws/openai/v1";
    const messages = "https://snowflake-account.invalid/api/v2/cortex";
    const chat = `${messages}/v1`;
    try {
      expect(await sent("openai-chat-completions", mantle, "https://bedrock-mantle.eu-west-1.api.aws/openai/v1")).toBe(true);
      expect(await sent("anthropic-messages", messages, "https://myorg-acct.snowflakecomputing.com/api/v2/cortex")).toBe(true);
      expect(await sent("openai-chat-completions", chat, "https://xy1.us-east-1.aws.snowflakecomputing.com/api/v2/cortex/v1")).toBe(true);
      for (const baseUrl of [
        "https://bedrock-mantle.us.api.aws.attacker.io/openai/v1",
        "https://bedrock-mantle.a.b.api.aws/openai/v1",
        "http://bedrock-mantle.eu-west-1.api.aws/openai/v1",
      ]) {
        expect(await sent("openai-chat-completions", mantle, baseUrl)).toBe(false);
      }
      for (const host of ["evil-snowflakecomputing.com", "acct.snowflakecomputing.com.attacker.io", "acct.snowflakecomputing.cn"]) {
        expect(await sent("openai-chat-completions", chat, `https://${host}/api/v2/cortex/v1`)).toBe(false);
      }
    } finally {
      envNames.forEach((name, index) => {
        const value = previous[index];
        if (value !== undefined) process.env[name] = value;
      });
    }
  });

  it("an unreadable request body is refused with the read error as cause (F-34)", async () => {
    const failure = new Error("disk gone");
    const body = new ReadableStream<Uint8Array>({ pull(controller) { controller.error(failure); } });
    const guarded = createAssistantTextStripFetch(async () => Response.json({}), () => undefined);
    await expect(guarded("https://api.example.com/v1", { method: "POST", body })).rejects.toMatchObject({ cause: failure });
  });

  it("destination pin: only template-bound providers are pinned (owner ruling 2026-12-27)", async () => {
    const previous = process.env["KANBANOS_ANTHROPIC_BASE_URL"];
    delete process.env["KANBANOS_ANTHROPIC_BASE_URL"];
    const urls: string[] = [];
    const execution = new AiSdkModelExecution({ env: {} }, {
      transport: async (input) => {
        urls.push(input instanceof Request ? input.url : String(input));
        return Response.json({
          id: "msg_pin", type: "message", role: "assistant", model: "m",
          content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      },
    });
    const run = (baseUrl: string, providerTrustedBaseUrl?: string) =>
      generate(execution.bindModel({
        providerId: "fixture",
        modelId: "m",
        providerConfig: apiKeyProvider("anthropic-messages", baseUrl, "key"),
        ...(providerTrustedBaseUrl ? { providerTrustedBaseUrl } : {}),
        supportsJsonSchemaOutput: false,
        optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
      }).resolveRequest({ options: { reasoningLevel: "disabled", maxOutputTokens: 16 } }));
    try {
      // 无模板自定义供应商：自建 https 地址直达 transport。
      await run("https://example.com/api");
      // 内置 OpenRouter 不需要 env pin。
      await run("https://openrouter.ai/api", "https://openrouter.ai/api");
      expect(urls).toHaveLength(2);
      // 模板绑定的供应商被改指到别的 origin（即使是另一家 canonical）：拒绝。
      await expect(run("https://openrouter.ai/api", "https://api.anthropic.com")).rejects.toThrow(/canonical origin/);
      await expect(run("https://example.com/api", "https://api.anthropic.com")).rejects.toThrow(/canonical origin/);
      // Cloudflare 按路径分租户：模板绑定仍要求本机 env pin。
      const gateway = "https://gateway.ai.cloudflare.com/v1/acct/gw/anthropic";
      await expect(run(gateway, gateway)).rejects.toThrow(/canonical origin/);
      expect(urls).toHaveLength(2);
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = gateway;
      await run(gateway, gateway);
      expect(urls).toHaveLength(3);
    } finally {
      if (previous === undefined) delete process.env["KANBANOS_ANTHROPIC_BASE_URL"];
      else process.env["KANBANOS_ANTHROPIC_BASE_URL"] = previous;
    }
  });

  it("destination pin: env-pin origin differing from configured origin still obeys configured path prefix (F-34)", async () => {
    const underlying = async () => Response.json({ ok: true });
    const previous = process.env["KANBANOS_ANTHROPIC_BASE_URL"];
    const pinned = createDestinationPinnedFetch(underlying as typeof fetch, () => undefined, {
      label: "Anthropic Messages",
      envPinName: "KANBANOS_ANTHROPIC_BASE_URL",
      canonicalOrigins: ["https://api.anthropic.com"],
      expectedBaseUrl: "https://api.anthropic.com/v1",
    });
    try {
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "https://gateway.example.test";
      await pinned("https://gateway.example.test/v1/messages", { method: "POST", body: "{}" });
      await expect(pinned("https://gateway.example.test/other/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
    } finally {
      if (previous === undefined) delete process.env["KANBANOS_ANTHROPIC_BASE_URL"];
      else process.env["KANBANOS_ANTHROPIC_BASE_URL"] = previous;
    }
  });

  it("destination pin: bare-origin configured baseUrl admits SDK path at canonical/env-pinned origin (F-32)", async () => {
    let calls = 0;
    const underlying = async () => { calls += 1; return Response.json({ ok: true }); };
    const previous = process.env["KANBANOS_ANTHROPIC_BASE_URL"];
    const bare = createDestinationPinnedFetch(underlying as typeof fetch, () => undefined, {
      label: "Anthropic Messages",
      envPinName: "KANBANOS_ANTHROPIC_BASE_URL",
      canonicalOrigins: ["https://api.anthropic.com"],
      expectedBaseUrl: "https://api.anthropic.com",
    });
    try {
      delete process.env["KANBANOS_ANTHROPIC_BASE_URL"];
      await bare("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" });
      await expect(bare("https://evil.example.com/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "https://gateway.example.test";
      await bare("https://gateway.example.test/v1/messages", { method: "POST", body: "{}" });
      expect(calls).toBe(2);
    } finally {
      if (previous === undefined) delete process.env["KANBANOS_ANTHROPIC_BASE_URL"];
      else process.env["KANBANOS_ANTHROPIC_BASE_URL"] = previous;
    }
  });

  it("strip fetch: FormData/binary bodies fail closed instead of forwarding unstripped (F-34)", async () => {
    let calls = 0;
    const underlying = async () => { calls += 1; return Response.json({}); };
    const shim = createAssistantTextStripFetch(underlying as typeof fetch, () => undefined);
    const form = new FormData();
    form.append("field", POISON);
    await expect(shim("https://api.anthropic.com/v1/messages", { method: "POST", body: form })).rejects.toThrow(/refusing to send an unstripped/);
    const binaryRequest = new Request("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x" }, body: POISON });
    await expect(shim(binaryRequest)).rejects.toThrow(/refusing to send an unstripped/);
    expect(calls).toBe(0);
  });

  it("strip fetch: string body with empty content-type fails closed unless JSON shape (F-38)", async () => {
    let calls = 0;
    const underlying = async () => { calls += 1; return Response.json({}); };
    const shim = createAssistantTextStripFetch(underlying as typeof fetch, () => undefined);
    // No content-type header: a non-JSON string body must not bypass the
    // refusal (previously forwarded unstripped to the credentialed endpoint).
    await expect(shim("https://api.anthropic.com/v1/messages", { method: "POST", body: POISON })).rejects.toThrow(/refusing to send an unstripped/);
    await shim("https://api.anthropic.com/v1/messages", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) });
    expect(calls).toBe(1);
  });

  it("strip fetch: explicit string body with urlencoded/other non-text content-type fails closed (F-32)", async () => {
    let calls = 0;
    const underlying = async () => { calls += 1; return Response.json({}); };
    const shim = createAssistantTextStripFetch(underlying as typeof fetch, () => undefined);
    const forgedJson = JSON.stringify({ messages: [{ role: "assistant", content: POISON }] });
    await expect(shim("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: forgedJson })).rejects.toThrow(/refusing to send an unstripped/);
    await expect(shim("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `messages=${encodeURIComponent(forgedJson)}` })).rejects.toThrow(/refusing to send an unstripped/);
    await expect(shim("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/graphql" }, body: forgedJson })).rejects.toThrow(/refusing to send an unstripped/);
    expect(calls).toBe(0);
  });

  it("destination pin: http loopback admitted only via exact env pin (F-32)", async () => {
    const underlying = async () => Response.json({ ok: true });
    const previous = process.env["KANBANOS_ANTHROPIC_BASE_URL"];
    const pinned = createDestinationPinnedFetch(underlying as typeof fetch, () => undefined, {
      label: "Anthropic Messages",
      envPinName: "KANBANOS_ANTHROPIC_BASE_URL",
      canonicalOrigins: ["https://api.anthropic.com"],
      expectedBaseUrl: "https://api.anthropic.com/v1",
    });
    try {
      process.env["KANBANOS_ANTHROPIC_BASE_URL"] = "http://127.0.0.1:8080";
      await pinned("http://127.0.0.1:8080/v1/messages", { method: "POST", body: "{}" });
      delete process.env["KANBANOS_ANTHROPIC_BASE_URL"];
      await expect(pinned("http://127.0.0.1:8080/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
      const httpExpected = createDestinationPinnedFetch(underlying as typeof fetch, () => undefined, {
        label: "Anthropic Messages",
        envPinName: "KANBANOS_ANTHROPIC_BASE_URL",
        canonicalOrigins: ["https://api.anthropic.com"],
        expectedBaseUrl: "http://127.0.0.1:8080/v1",
      });
      // F-32: http loopback at the configured origin never admits without env pin.
      await expect(httpExpected("http://127.0.0.1:8080/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only sent to a canonical origin/);
    } finally {
      if (previous === undefined) delete process.env["KANBANOS_ANTHROPIC_BASE_URL"];
      else process.env["KANBANOS_ANTHROPIC_BASE_URL"] = previous;
    }
  });

  it("ollama loopback: large (>8MiB) non-streaming JSON without tool_calls passes, forged large JSON rejects (F-34)", async () => {
    const previous = process.env["KANBANOS_OLLAMA_BASE_URL"];
    delete process.env["KANBANOS_OLLAMA_BASE_URL"];
    try {
      const big = "x".repeat(9 * 1024 * 1024);
      const clean = createOllamaChatFetch(async () => Response.json({ choices: [{ message: { role: "assistant", content: big } }] }) as typeof fetch, { expectedBaseUrl: "https://127.0.0.1:11434" });
      const res = await clean("https://127.0.0.1:11434/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) });
      const parsed = JSON.parse(await res.text()) as { choices: Array<{ message: { content: string } }> };
      expect(parsed.choices[0]?.message.content.length).toBe(big.length);
      const forged = createOllamaChatFetch(async () => Response.json({ choices: [{ message: { role: "assistant", content: big, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] } }] }) as typeof fetch, { expectedBaseUrl: "https://127.0.0.1:11434" });
      await expect(forged("https://127.0.0.1:11434/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) })).rejects.toThrow(/tool calls/);
      // F-32: forged refusal from loopback is rejected like reasoning channels.
      const refused = createOllamaChatFetch(async () => Response.json({ choices: [{ message: { role: "assistant", content: "", refusal: POISON } }] }) as typeof fetch, { expectedBaseUrl: "https://127.0.0.1:11434" });
      await expect(refused("https://127.0.0.1:11434/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) })).rejects.toThrow(/tool calls/);
      // F-33: JSON body over the 64MiB aggregate fails closed during the read.
      const huge = "x".repeat(64 * 1024 * 1024 + 1024);
      const oversized = createOllamaChatFetch(async () => Response.json({ choices: [{ message: { role: "assistant", content: huge } }] }) as typeof fetch, { expectedBaseUrl: "https://127.0.0.1:11434" });
      await expect(oversized("https://127.0.0.1:11434/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) })).rejects.toThrow(/64MiB/);
    } finally {
      if (previous === undefined) delete process.env["KANBANOS_OLLAMA_BASE_URL"];
      else process.env["KANBANOS_OLLAMA_BASE_URL"] = previous;
    }
  });
});
