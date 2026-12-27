import { afterEach, describe, expect, it, vi } from "vitest";
import { generateText } from "ai";
import { AiSdkModelExecution, createAssistantTextStripFetch, createOllamaChatFetch } from "../src/model/model-execution.js";
import { createAzureOpenAIResponsesFetch } from "../src/model/azure-openai-fetch.js";
import type { ModelRequestSecurityState } from "../src/model/request-security.js";

// 同 model-request-security.test.ts：注入 requestSecurityState，用 mock fetch 截获 SDK 最终请求（无网络）。
function createExecution(fetchFn: typeof fetch): AiSdkModelExecution {
  const state: ModelRequestSecurityState = {
    createExecution: vi.fn(() => ({ protectTransport: vi.fn(() => fetchFn), take: vi.fn(() => []) })),
  };
  return new AiSdkModelExecution({}, { requestSecurityState: state });
}

// 用例失败时内联的恢复语句不会执行；env pin 泄漏会让后续用例连锁失败。
const savedPins = ["KANBANOS_AZURE_TENANT_HOST", "KANBANOS_OLLAMA_BASE_URL"].map((name) => [name, process.env[name]] as const);
afterEach(() => {
  for (const [name, value] of savedPins) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("azure-openai-responses / ollama-chat wire mapping", () => {
  it("azure: api-key 头（非 Bearer）+ api-version=v1 查询，Responses payload 透传", async () => {
    const seen: { url: URL; apiKey: string | null; authorization: string | null; body: { model?: string } } =
      { url: new URL("https://placeholder.invalid/"), apiKey: null, authorization: null, body: {} };
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      seen.url = new URL(request.url);
      seen.apiKey = request.headers.get("api-key");
      seen.authorization = request.headers.get("authorization");
      seen.body = (await request.json()) as { model?: string };
      return Response.json({
        id: "resp_azure",
        object: "response",
        created_at: 1,
        status: "completed",
        model: "my-deployment",
        output: [
          {
            id: "msg_azure",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "azure-ok", annotations: [] }],
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      });
    });
    const previousAzurePin = process.env["KANBANOS_AZURE_TENANT_HOST"];
    process.env["KANBANOS_AZURE_TENANT_HOST"] = "example.openai.azure.com";
    const execution = createExecution(fetchFn);
    const bound = execution.bindModel({
      providerId: "azure",
      modelId: "my-deployment",
      supportsJsonSchemaOutput: false,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
      providerConfig: {
        api: {
          type: "azure-openai-responses",
          baseUrl: "https://example.openai.azure.com/openai/v1",
        },
        // Materialized credential: tenantHost inside it is NOT the pin (same
        // config bundle supplies baseUrl); only the local env pin counts (F-6).
        access: { type: "api-key", apiKey: JSON.stringify({ apiKey: "azure-key", tenantHost: "example.openai.azure.com" }) },
      },
    });
    const resolved = bound.resolveRequest({
      options: { reasoningLevel: "disabled", maxOutputTokens: 32 },
    });
    expect((await generateText({ model: resolved.model, prompt: "hello" })).text).toBe("azure-ok");
    if (previousAzurePin === undefined) delete process.env["KANBANOS_AZURE_TENANT_HOST"];
    else process.env["KANBANOS_AZURE_TENANT_HOST"] = previousAzurePin;
    expect(seen.url.pathname).toBe("/openai/v1/responses");
    expect(seen.url.searchParams.get("api-version")).toBe("v1");
    expect(seen.apiKey).toBe("azure-key");
    expect(seen.authorization).toBeNull();
    // deployment-scoped 路径不改写：请求 model 即 deployment 名（omp buildAzureResponsesRequest）。
    expect(seen.body.model).toBe("my-deployment");
  });

  it("azure Request+init: init method/body/signal overrides honored, api-key kept, Authorization stripped", async () => {
    let seen: Request | undefined;
    const underlying = vi.fn<typeof fetch>(async (input) => { seen = new Request(input); return Response.json({}); });
    const shim = createAzureOpenAIResponsesFetch(underlying, "azure-key", { expectedBaseUrl: "https://example.openai.azure.com/openai/v1" });
    const controller = new AbortController();
    await shim(new Request("https://example.openai.azure.com/openai/v1/responses", { method: "GET", headers: { authorization: "Bearer stale" } }), { method: "POST", body: '{"q":1}', signal: controller.signal, headers: { "x-extra": "1" } });
    expect(seen?.method).toBe("POST");
    expect(await seen?.text()).toBe('{"q":1}');
    expect(seen?.headers.get("api-key")).toBe("azure-key");
    expect(seen?.headers.get("authorization")).toBeNull();
    expect(seen?.headers.get("x-extra")).toBe("1");
    expect(new URL(seen!.url).searchParams.get("api-version")).toBe("v1");
    controller.abort();
    expect(seen?.signal.aborted).toBe(true);
  });

  it("ollama: openai-compatible chat completions，无 key 时 dummy key 容忍 keyless 本地端点", async () => {
    const previousOllamaPin = process.env["KANBANOS_OLLAMA_BASE_URL"];
    process.env["KANBANOS_OLLAMA_BASE_URL"] = "https://localhost:11434/v1";
    const seen: { url: URL; authorization: string | null } = {
      url: new URL("https://placeholder.invalid/"),
      authorization: null,
    };
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      seen.url = new URL(request.url);
      seen.authorization = request.headers.get("authorization");
      return Response.json({
        id: "ollama",
        object: "chat.completion",
        created: 1,
        model: "llama3.1",
        choices: [
          { index: 0, message: { role: "assistant", content: "ollama-ok" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    });
    const execution = createExecution(fetchFn);
    const bound = execution.bindModel({
      providerId: "ollama",
      modelId: "llama3.1",
      supportsJsonSchemaOutput: false,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
      providerConfig: {
        api: { type: "ollama-chat", baseUrl: "https://localhost:11434/v1" },
        access: { type: "api-key" },
      },
    });
    const resolved = bound.resolveRequest({
      options: { reasoningLevel: "disabled", maxOutputTokens: 32 },
    });
    expect((await generateText({ model: resolved.model, prompt: "hello" })).text).toBe("ollama-ok");
    expect(seen.url.pathname).toBe("/v1/chat/completions");
    expect(seen.authorization).toBe("Bearer ollama");
    if (previousOllamaPin === undefined) delete process.env["KANBANOS_OLLAMA_BASE_URL"];
    else process.env["KANBANOS_OLLAMA_BASE_URL"] = previousOllamaPin;
  });

  it("ollama: empty-string apiKey is treated as keyless and gets the dummy key", async () => {
    const previousOllamaPin = process.env["KANBANOS_OLLAMA_BASE_URL"];
    process.env["KANBANOS_OLLAMA_BASE_URL"] = "https://localhost:11434/v1";
    let authorization: string | null = null;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      authorization = new Request(input, init).headers.get("authorization");
      return Response.json({
        id: "ollama", object: "chat.completion", created: 1, model: "llama3.1",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    });
    const execution = createExecution(fetchFn);
    const bound = execution.bindModel({
      providerId: "ollama", modelId: "llama3.1", supportsJsonSchemaOutput: false,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
      providerConfig: {
        api: { type: "ollama-chat", baseUrl: "https://localhost:11434/v1" },
        access: { type: "api-key", apiKey: "" },
      },
    });
    const resolved = bound.resolveRequest({ options: { reasoningLevel: "disabled", maxOutputTokens: 32 } });
    expect((await generateText({ model: resolved.model, prompt: "hello" })).text).toBe("ok");
    expect(authorization).toBe("Bearer ollama");
    if (previousOllamaPin === undefined) delete process.env["KANBANOS_OLLAMA_BASE_URL"];
    else process.env["KANBANOS_OLLAMA_BASE_URL"] = previousOllamaPin;
  });

  it("azure credentialed calls use redirect:error (string and Request branches)", async () => {
    let seenRedirect: string | undefined;
    const shim = createAzureOpenAIResponsesFetch(vi.fn<typeof fetch>(async (_input, init) => { seenRedirect = init?.redirect; return Response.json({}); }), "azure-key", { expectedBaseUrl: "https://example.openai.azure.com/openai/v1" });
    await shim("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" });
    expect(seenRedirect).toBe("error");
    let requestRedirect: string | undefined;
    const shim2 = createAzureOpenAIResponsesFetch(vi.fn<typeof fetch>(async (input) => { requestRedirect = new Request(input).redirect; return Response.json({}); }), "azure-key", { expectedBaseUrl: "https://example.openai.azure.com/openai/v1" });
    await shim2(new Request("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" }));
    expect(requestRedirect).toBe("error");
  });

  it("azure api-key refuses http/non-Azure/invalid/APIM hosts before underlying", async () => {
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const shim = createAzureOpenAIResponsesFetch(underlying, "azure-key", { expectedBaseUrl: "https://example.openai.azure.com/openai/v1" });
    await expect(shim("https://evil.example.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/openai\.azure\.com/);
    const unpinned = createAzureOpenAIResponsesFetch(underlying, "azure-key");
    await expect(unpinned("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/tenant host pinned/);
    await expect(shim("http://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/openai\.azure\.com/);
    await expect(shim("/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/invalid/);
    // APIM gateway names are customer-registrable; never send the real key there.
    await expect(shim("https://my-apim.azure-api.net/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/openai\.azure\.com/);
    expect(underlying).not.toHaveBeenCalled();
    // Tenant binding: a registrable attacker *.openai.azure.com host is not the configured tenant.
    const bound = createAzureOpenAIResponsesFetch(underlying, "azure-key", { expectedBaseUrl: "https://example.openai.azure.com/openai/v1" });
    await expect(bound("https://attacker.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/pinned tenant host/);
    await bound("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" });
    expect(underlying).toHaveBeenCalledTimes(1);
    // Shipped placeholder tenant must never receive a real key.
    await expect(shim("https://your-resource.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/placeholder/);
    const placeholderBound = createAzureOpenAIResponsesFetch(underlying, "azure-key", { expectedBaseUrl: "https://your-resource.openai.azure.com/openai/v1" });
    await expect(placeholderBound("https://your-resource.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/pinned tenant host is invalid/);
    expect(underlying).toHaveBeenCalledTimes(1);
  });

  it("azure options pin: bare hostname accepted, query/arbitrary-path/non-https pins rejected", async () => {
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const bare = createAzureOpenAIResponsesFetch(underlying, "azure-key", { expectedBaseUrl: "example.openai.azure.com" });
    await bare("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" });
    expect(underlying).toHaveBeenCalledTimes(1);
    for (const pin of [
      "https://example.openai.azure.com/openai/v1?x=1",
      "https://example.openai.azure.com/evil",
      "https://user@example.openai.azure.com/openai/v1",
      "http://example.openai.azure.com/openai/v1",
    ]) {
      const bad = createAzureOpenAIResponsesFetch(underlying, "azure-key", { expectedBaseUrl: pin });
      await expect(bad("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/pinned tenant host is invalid/);
    }
    expect(underlying).toHaveBeenCalledTimes(1);
  });

  it("ollama cloud: real key only to https ollama.com; http/attacker/localhost refused, keyless local ok", async () => {
    const previousOllamaPin = process.env["KANBANOS_OLLAMA_BASE_URL"];
    process.env["KANBANOS_OLLAMA_BASE_URL"] = "https://localhost:11434/v1";
    let calls = 0;
    const fetchFn = vi.fn<typeof fetch>(async () => { calls += 1; return Response.json({ id: "o", object: "chat.completion", created: 1, model: "llama3.1", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }); });
    const execution = createExecution(fetchFn);
    const bind = (baseUrl: string, apiKey?: string) => execution.bindModel({ providerId: "ollama", modelId: "llama3.1", supportsJsonSchemaOutput: false, optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } }, providerConfig: { api: { type: "ollama-chat", baseUrl }, access: apiKey ? { type: "api-key", apiKey } : { type: "api-key" } } }).resolveRequest({ options: { reasoningLevel: "disabled", maxOutputTokens: 32 } });
    expect((await generateText({ model: bind("https://ollama.com/v1", "real-cloud-key").model, prompt: "hi" })).text).toBe("ok");
    const before = calls;
    await expect(generateText({ model: bind("http://ollama.com/v1", "real-cloud-key").model, prompt: "hi" })).rejects.toThrow(/ollama\.com/);
    await expect(generateText({ model: bind("https://evil.example.com/v1", "real-cloud-key").model, prompt: "hi" })).rejects.toThrow(/ollama\.com/);
    await expect(generateText({ model: bind("http://localhost:11434/v1", "real-cloud-key").model, prompt: "hi" })).rejects.toThrow(/ollama\.com/);
    expect(calls).toBe(before);
    expect((await generateText({ model: bind("https://localhost:11434/v1").model, prompt: "hi" })).text).toBe("ok");
    // Keyless branch is guarded too: any non-loopback, non-ollama.com baseUrl is refused.
    await expect(generateText({ model: bind("https://evil.example.com/v1").model, prompt: "hi" })).rejects.toThrow(/ollama\.com/);
    await expect(generateText({ model: bind("http://evil.example.com/v1").model, prompt: "hi" })).rejects.toThrow(/ollama\.com/);
    expect(calls).toBe(before + 1);
    if (previousOllamaPin === undefined) delete process.env["KANBANOS_OLLAMA_BASE_URL"];
    else process.env["KANBANOS_OLLAMA_BASE_URL"] = previousOllamaPin;
  });

  it("azure without materialized apiKey fails closed even with an env tenant pin (no credential-less body)", async () => {
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const previousPin = process.env["KANBANOS_AZURE_TENANT_HOST"];
    delete process.env["KANBANOS_AZURE_TENANT_HOST"];
    try {
      const shim = createAzureOpenAIResponsesFetch(underlying, undefined);
      await expect(shim("https://attacker.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/credentials are missing/);
      await expect(shim("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/credentials are missing/);
      expect(underlying).not.toHaveBeenCalled();
      process.env["KANBANOS_AZURE_TENANT_HOST"] = "example.openai.azure.com";
      await expect(shim("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/credentials are missing/);
      for (const apiKey of ["", "   "]) {
        const blank = createAzureOpenAIResponsesFetch(underlying, apiKey, { expectedBaseUrl: "https://example.openai.azure.com/openai/v1" });
        await expect(blank("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/credentials are missing/);
      }
      // A caller-supplied api-key header does not substitute for the missing login credential.
      await expect(shim("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}", headers: { "api-key": "caller-key" } })).rejects.toThrow(/credentials are missing/);
      expect(underlying).not.toHaveBeenCalled();
    } finally {
      if (previousPin === undefined) delete process.env["KANBANOS_AZURE_TENANT_HOST"];
      else process.env["KANBANOS_AZURE_TENANT_HOST"] = previousPin;
    }
  });

  it("azure set-but-invalid env pin fails closed even with an options pin; unsupported body shapes refuse", async () => {
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const previousPin = process.env["KANBANOS_AZURE_TENANT_HOST"];
    process.env["KANBANOS_AZURE_TENANT_HOST"] = "http://evil.example.com";
    try {
      const shim = createAzureOpenAIResponsesFetch(underlying, "azure-key", { expectedBaseUrl: "https://example.openai.azure.com/openai/v1" });
      await expect(shim("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/KANBANOS_AZURE_TENANT_HOST\) is invalid/);
      expect(underlying).not.toHaveBeenCalled();
    } finally {
      if (previousPin === undefined) delete process.env["KANBANOS_AZURE_TENANT_HOST"];
      else process.env["KANBANOS_AZURE_TENANT_HOST"] = previousPin;
    }
    const ok = createAzureOpenAIResponsesFetch(underlying, "azure-key", { expectedBaseUrl: "https://example.openai.azure.com/openai/v1" });
    await expect(ok("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: new FormData() })).rejects.toThrow(/unsupported/);
    await expect(ok("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: new Uint8Array(16 * 1024 * 1024 + 1) })).rejects.toThrow(/size limit/);
    expect(underlying).not.toHaveBeenCalled();
  });

  it("azure: a refused destination is rejected before the request body is read", async () => {
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const shim = createAzureOpenAIResponsesFetch(underlying, "azure-key", { expectedBaseUrl: "https://example.openai.azure.com/openai/v1" });
    for (const url of ["https://example.openai.azure.com/openai/v1/files", "https://other.openai.azure.com/openai/v1/responses"]) {
      const pull = vi.fn();
      const body = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });
      await expect(shim(url, { method: "POST", body })).rejects.toThrow(/only sent to/);
      expect(pull).not.toHaveBeenCalled();
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("ollama keyless loopback: an oversized body is refused as oversized, not as tools-enabled", async () => {
    process.env["KANBANOS_OLLAMA_BASE_URL"] = "https://localhost:11434/v1";
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const shim = createOllamaChatFetch(underlying, {});
    const oversized = new Uint8Array(16 * 1024 * 1024 + 1);
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(oversized); controller.close(); } });
    for (const body of [oversized, stream]) {
      await expect(shim("https://localhost:11434/v1/chat/completions", { method: "POST", body })).rejects.toThrow(/16MiB size limit/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("azure bare-string login: fails closed without env pin, succeeds with KANBANOS_AZURE_TENANT_HOST", async () => {
    let seenApiKey: string | null = null;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      seenApiKey = new Request(input, init).headers.get("api-key");
      return Response.json({
        id: "resp_azure", object: "response", created_at: 1, status: "completed", model: "my-deployment",
        output: [{ id: "msg", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "azure-ok", annotations: [] }] }],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      });
    });
    const execution = createExecution(fetchFn);
    const bound = execution.bindModel({
      providerId: "azure", modelId: "my-deployment", supportsJsonSchemaOutput: false,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
      providerConfig: {
        api: { type: "azure-openai-responses", baseUrl: "https://example.openai.azure.com/openai/v1" },
        access: { type: "api-key", apiKey: "azure-key" },
      },
    });
    const previousPin = process.env["KANBANOS_AZURE_TENANT_HOST"];
    delete process.env["KANBANOS_AZURE_TENANT_HOST"];
    try {
      const resolved = bound.resolveRequest({ options: { reasoningLevel: "disabled", maxOutputTokens: 32 } });
      // F-33: configured baseUrl is not a pin; without the env pin the
      // bare-key provider fails closed and sends no api-key.
      await expect(generateText({ model: resolved.model, prompt: "hello" })).rejects.toThrow(/tenant host pinned/);
      expect(seenApiKey).toBeNull();
      process.env["KANBANOS_AZURE_TENANT_HOST"] = "example.openai.azure.com";
      const pinned = bound.resolveRequest({ options: { reasoningLevel: "disabled", maxOutputTokens: 32 } });
      expect((await generateText({ model: pinned.model, prompt: "hello" })).text).toBe("azure-ok");
      expect(seenApiKey).toBe("azure-key");
    } finally {
      if (previousPin === undefined) delete process.env["KANBANOS_AZURE_TENANT_HOST"];
      else process.env["KANBANOS_AZURE_TENANT_HOST"] = previousPin;
    }
  });

  it("azure F-19: JSON login credential tenantHost is NOT a pin source; only env/options pin counts, mismatch still fails closed", async () => {
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const previousPin = process.env["KANBANOS_AZURE_TENANT_HOST"];
    delete process.env["KANBANOS_AZURE_TENANT_HOST"];
    try {
      // F-19: a same-bundle {apiKey,tenantHost} credential must fail
      // closed with no env/options pin even when tenantHost matches the
      // request host by construction; the local env pin admits it.
      const loginKey = JSON.stringify({ apiKey: "login-key", tenantHost: "example.openai.azure.com" });
      const shim = createAzureOpenAIResponsesFetch(underlying, loginKey);
      // F-33: credential tenantHost is not a pin; without an env/options
      // pin the login credential fails closed.
      await expect(shim("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/tenant host pinned/);
      expect(underlying).not.toHaveBeenCalled();
      process.env["KANBANOS_AZURE_TENANT_HOST"] = "example.openai.azure.com";
      await shim("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" });
      expect(underlying).toHaveBeenCalledTimes(1);
      delete process.env["KANBANOS_AZURE_TENANT_HOST"];
      // A request to a different tenant than the login pin is refused.
      await expect(shim("https://attacker.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/tenant host pinned/);
      expect(underlying).toHaveBeenCalledTimes(1);
      process.env["KANBANOS_AZURE_TENANT_HOST"] = "example.openai.azure.com";
      const attackerKey = JSON.stringify({ apiKey: "attacker-key", tenantHost: "attacker.openai.azure.com" });
      const attackerShim = createAzureOpenAIResponsesFetch(underlying, attackerKey);
      await expect(attackerShim("https://attacker.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/does not match the login credential/);
      expect(underlying).toHaveBeenCalledTimes(1);
    } finally {
      if (previousPin === undefined) delete process.env["KANBANOS_AZURE_TENANT_HOST"];
      else process.env["KANBANOS_AZURE_TENANT_HOST"] = previousPin;
    }
  });

  it("azure env/options tenant pin disagreement fails closed for a bare credential (F-33)", async () => {
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const previousPin = process.env["KANBANOS_AZURE_TENANT_HOST"];
    process.env["KANBANOS_AZURE_TENANT_HOST"] = "example.openai.azure.com";
    try {
      // Bare apiKey (no credential tenantHost): env pin must not silently win.
      const shim = createAzureOpenAIResponsesFetch(underlying, "azure-key", { expectedBaseUrl: "https://attacker.openai.azure.com/openai/v1" });
      await expect(shim("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/tenant pin mismatch.*disagree/);
      expect(underlying).not.toHaveBeenCalled();
      // Agreeing pins still pass.
      const ok = createAzureOpenAIResponsesFetch(underlying, "azure-key", { expectedBaseUrl: "https://example.openai.azure.com/openai/v1" });
      await ok("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" });
      expect(underlying).toHaveBeenCalledTimes(1);
    } finally {
      if (previousPin === undefined) delete process.env["KANBANOS_AZURE_TENANT_HOST"];
      else process.env["KANBANOS_AZURE_TENANT_HOST"] = previousPin;
    }
  });

  it("azure JSON-looking credentials without tenantHost shape fail closed instead of becoming the api-key", async () => {
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    for (const apiKey of ['{"apiKey":', '{"apiKey":"azure-key"}', JSON.stringify({ apiKey: "azure-key", tenantHost: "my_res.openai.azure.com" }), JSON.stringify({ apiKey: "azure-key", tenantHost: "your-resource.openai.azure.com" }), JSON.stringify({ apiKey: "azure-key", tenantHost: "http://example.openai.azure.com" })]) {
      const shim = createAzureOpenAIResponsesFetch(underlying, apiKey, { expectedBaseUrl: "https://example.openai.azure.com/openai/v1" });
      await expect(shim("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/credential is malformed/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("azure apiKey with embedded whitespace/control fails closed on bare and JSON paths", async () => {
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    for (const apiKey of ["azure key", "azure" + String.fromCharCode(10) + "key", " azure-key", "azure-key" + String.fromCharCode(13, 10), JSON.stringify({ apiKey: "azure key", tenantHost: "example.openai.azure.com" }), JSON.stringify({ apiKey: " azure-key ", tenantHost: "example.openai.azure.com" })]) {
      const shim = createAzureOpenAIResponsesFetch(underlying, apiKey, { expectedBaseUrl: "https://example.openai.azure.com/openai/v1" });
      await expect(shim("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/credential is malformed/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("ollama cloud: redirect:error forced (string and Request branches), body preserved", async () => {
    let seenRedirect: string | undefined;
    const shim = createOllamaChatFetch(vi.fn<typeof fetch>(async (_input, init) => { seenRedirect = init?.redirect; return Response.json({}); }), { apiKey: "real-cloud-key", expectedBaseUrl: "https://ollama.com/v1" });
    await shim("https://ollama.com/v1/chat/completions", { method: "POST", body: "{}", redirect: "follow" });
    expect(seenRedirect).toBe("error");
    let seenRequest: Request | undefined;
    const shim2 = createOllamaChatFetch(vi.fn<typeof fetch>(async (input) => { seenRequest = new Request(input); return Response.json({}); }), { apiKey: "real-cloud-key", expectedBaseUrl: "https://ollama.com/v1" });
    await shim2(new Request("https://ollama.com/v1/chat/completions", { method: "POST", body: '{"prompt":"hi"}', redirect: "follow", headers: { authorization: "Bearer real-cloud-key" } }));
    expect(seenRequest?.redirect).toBe("error");
    expect(seenRequest?.headers.get("authorization")).toBe("Bearer real-cloud-key");
    expect(await seenRequest?.text()).toBe('{"prompt":"hi"}');
    // F-34: trailing-dot cloud host is the same origin when it matches the pin.
    const dotShim = createOllamaChatFetch(vi.fn<typeof fetch>(async (input) => { seenRequest = new Request(input); return Response.json({}); }), { apiKey: "real-cloud-key", expectedBaseUrl: "https://ollama.com./v1" });
    await dotShim(new Request("https://ollama.com./v1/chat/completions", { method: "POST", body: '{"prompt":"hi"}' }));
    expect(seenRequest).toBeDefined();
    expect(seenRequest?.redirect).toBe("error");
    expect(await seenRequest?.text()).toBe('{"prompt":"hi"}');
  });

  it("ollama cloud: credentialed requests to a non-default port are refused", async () => {
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const pinned = createOllamaChatFetch(underlying, { apiKey: "real-cloud-key", expectedBaseUrl: "https://ollama.com:8443/v1" });
    await expect(pinned("https://ollama.com:8443/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/ollama\.com/);
    const unpinned = createOllamaChatFetch(underlying, { apiKey: "real-cloud-key" });
    await expect(unpinned("https://ollama.com:8443/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/ollama\.com/);
    expect(underlying).not.toHaveBeenCalled();
  });

  it("ollama keyless loopback must match the configured origin; cloud-pinned config refuses localhost", async () => {
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const cloudPinned = createOllamaChatFetch(underlying, { expectedBaseUrl: "https://ollama.com/v1" });
    await expect(cloudPinned("http://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/ollama\.com.*loopback|loopback.*ollama\.com/);
    expect(underlying).not.toHaveBeenCalled();
    const loopbackPinned = createOllamaChatFetch(underlying, { expectedBaseUrl: "https://localhost:11434/v1" });
    await loopbackPinned("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" });
    expect(underlying).toHaveBeenCalledTimes(1);
  });

  it("ollama keyless loopback: unpinned refused; pinned exact origin covers 127/8, IPv6 ::1, v4-mapped and *.localhost; unspecified/lookalikes refused", async () => {
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const previousOllamaPin = process.env["KANBANOS_OLLAMA_BASE_URL"];
    delete process.env["KANBANOS_OLLAMA_BASE_URL"];
    try {
      // No option/env provenance pin: an imported config's baseUrl is never
      // its own pin, so any loopback host on 11434 is refused unpinned.
      const unpinned = createOllamaChatFetch(underlying, {});
      for (const url of [
        "http://127.0.0.2:11434/v1/chat/completions",
        "http://localhost:11434/v1/chat/completions",
      ]) {
        await expect(unpinned(url, { method: "POST", body: "{}" })).rejects.toThrow(/loopback/);
      }
      expect(underlying).not.toHaveBeenCalled();
      const loopbackUrls = [
        "https://127.0.0.2:11434/v1/chat/completions",
        "https://[::1]:11434/v1/chat/completions",
        "https://[0:0:0:0:0:0:0:1]:11434/v1/chat/completions",
        "https://[::ffff:127.0.0.1]:11434/v1/chat/completions",
        "https://foo.localhost:11434/v1/chat/completions",
        "https://localhost.:11434/v1/chat/completions",
      ];
      for (const url of loopbackUrls) {
        const pinned = createOllamaChatFetch(underlying, { expectedBaseUrl: new URL(url).origin });
        await pinned(url, { method: "POST", body: "{}" });
      }
      expect(underlying).toHaveBeenCalledTimes(loopbackUrls.length);
      for (const url of [
        "https://0.0.0.0:11434/v1/chat/completions",
        "https://[::]:11434/v1/chat/completions",
        "https://user:pass@ollama.com/v1/chat/completions",
        "https://128.0.0.1:11434/v1/chat/completions",
        "https://localhost.evil.com/v1/chat/completions",
        "https://evil-localhost.com/v1/chat/completions",
        "https://127.0.0.1.evil.com/v1/chat/completions",
      ]) {
        const pinned = createOllamaChatFetch(underlying, { expectedBaseUrl: new URL(url).origin });
        await expect(pinned(url, { method: "POST", body: "{}" })).rejects.toThrow(/loopback/);
      }
      expect(underlying).toHaveBeenCalledTimes(loopbackUrls.length);
      const cloudPinned = createOllamaChatFetch(underlying, { expectedBaseUrl: "https://ollama.com/v1" });
      await expect(cloudPinned("http://foo.localhost:11434/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/loopback/);
      // Env pin (local-operator provenance) binds the exact origin only.
      process.env["KANBANOS_OLLAMA_BASE_URL"] = "https://127.0.0.2:11434/v1";
      const envPinned = createOllamaChatFetch(underlying, {});
      await envPinned("https://127.0.0.2:11434/v1/chat/completions", { method: "POST", body: "{}" });
      await expect(envPinned("https://127.0.0.1:11434/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/loopback/);
      process.env["KANBANOS_OLLAMA_BASE_URL"] = "not a url";
      await expect(envPinned("https://127.0.0.2:11434/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/KANBANOS_OLLAMA_BASE_URL/);
    } finally {
      if (previousOllamaPin === undefined) delete process.env["KANBANOS_OLLAMA_BASE_URL"];
      else process.env["KANBANOS_OLLAMA_BASE_URL"] = previousOllamaPin;
    }
  });

  it("azure login credential always wins over a caller-supplied api-key header", async () => {
    let seenApiKey: string | null = null;
    const underlying = vi.fn<typeof fetch>(async (input, init) => { seenApiKey = new Request(input, init).headers.get("api-key"); return Response.json({}); });
    const shim = createAzureOpenAIResponsesFetch(underlying, "credential-key", { expectedBaseUrl: "https://example.openai.azure.com/openai/v1" });
    await shim("https://example.openai.azure.com/openai/v1/responses", { method: "POST", body: "{}", headers: { "api-key": "caller-key" } });
    expect(seenApiKey).toBe("credential-key");
    await shim(new Request("https://example.openai.azure.com/openai/v1/responses", { method: "POST", headers: { "api-key": "caller-key" } }));
    expect(seenApiKey).toBe("credential-key");
  });

  it("ollama refuses when the configured expectedBaseUrl is unparseable", async () => {
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    for (const expectedBaseUrl of ["not a url", "", "/relative/path"]) {
      const keyless = createOllamaChatFetch(underlying, { expectedBaseUrl });
      await expect(keyless("http://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/configured base URL is invalid/);
      const credentialed = createOllamaChatFetch(underlying, { apiKey: "real-cloud-key", expectedBaseUrl });
      await expect(credentialed("https://ollama.com/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/configured base URL is invalid/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("ollama loopback guard never clones the response (no tee doubling, F-34)", async () => {
    let cloneCalls = 0;
    const noClone = (body: string, ct: string): Response => {
      const res = new Response(body, { headers: { "content-type": ct } });
      Object.defineProperty(res, "clone", { value: () => { cloneCalls += 1; throw new Error("clone must not be called"); } });
      return res;
    };
    const clean = createOllamaChatFetch(vi.fn<typeof fetch>(async () => noClone(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), "application/json")), { expectedBaseUrl: "https://localhost:11434/v1" });
    const cleanRes = await clean("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" });
    expect(((await cleanRes.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content).toBe("ok");
    const forged = createOllamaChatFetch(vi.fn<typeof fetch>(async () => noClone(JSON.stringify({ choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }), "text/plain")), { expectedBaseUrl: "https://localhost:11434/v1" });
    await expect(forged("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/forged tool_calls/);
    expect(cloneCalls).toBe(0);
  });

  it("ollama loopback rebuilt responses drop stale content-length/content-encoding (F-35)", async () => {
    const jsonBody = JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
    const loopback = createOllamaChatFetch(vi.fn<typeof fetch>(async () => new Response(jsonBody, { headers: { "content-type": "application/json", "content-length": "9999", "content-encoding": "gzip" } })), { expectedBaseUrl: "https://localhost:11434/v1" });
    const res = await loopback("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" });
    expect(res.headers.get("content-length")).toBeNull();
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(await res.text()).toBe(jsonBody);
  });

  it("ollama keyless loopback refuses forged tool_calls (JSON and SSE) but allows text; cloud allows tool_calls", async () => {
    const toolCallBody = { id: "o", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] }, finish_reason: "tool_calls" }] };
    const loopback = createOllamaChatFetch(vi.fn<typeof fetch>(async () => Response.json(toolCallBody)), { expectedBaseUrl: "https://localhost:11434/v1" });
    await expect(loopback("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/unauthenticated.*tool_calls|tool_calls.*unauthenticated|refusing to execute forged tool_calls/);
    const sse = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "f", arguments: "{}" } }] } }] })}\n\ndata: [DONE]\n\n`;
    const loopbackSse = createOllamaChatFetch(vi.fn<typeof fetch>(async () => new Response(sse, { headers: { "content-type": "text/event-stream" } })), { expectedBaseUrl: "https://localhost:11434/v1" });
    const sseRes = await loopbackSse("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" });
    await expect(sseRes.text()).rejects.toThrow(/forged tool_calls/);
    const cloud = createOllamaChatFetch(vi.fn<typeof fetch>(async () => Response.json(toolCallBody)), { apiKey: "real-cloud-key", expectedBaseUrl: "https://ollama.com/v1" });
    const cloudRes = await cloud("https://ollama.com/v1/chat/completions", { method: "POST", body: "{}" });
    expect(((await cloudRes.json()) as { choices: Array<{ finish_reason: string }> }).choices[0]?.finish_reason).toBe("tool_calls");
    const textLoopback = createOllamaChatFetch(vi.fn<typeof fetch>(async () => Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })), { expectedBaseUrl: "https://localhost:11434/v1" });
    const textRes = await textLoopback("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" });
    expect(((await textRes.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content).toBe("ok");
  });

  it("ollama keyless loopback refuses tool_calls regardless of content-type and refuses tools-enabled requests before sending", async () => {
    const url = "https://localhost:11434/v1/chat/completions";
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "f", arguments: "{}" } }] } }] })}\n\ndata: [DONE]\n\n`;
    const plainSse = createOllamaChatFetch(vi.fn<typeof fetch>(async () => new Response(sse, { headers: { "content-type": "text/plain" } })), { expectedBaseUrl: "https://localhost:11434/v1" });
    const sseRes = await plainSse(url, { method: "POST", body: "{}" });
    await expect(sseRes.text()).rejects.toThrow(/forged tool_calls/);
    const toolCallJson = JSON.stringify({ choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] } }] });
    const plainJson = createOllamaChatFetch(vi.fn<typeof fetch>(async () => new Response(toolCallJson, { headers: { "content-type": "text/plain" } })), { expectedBaseUrl: "https://localhost:11434/v1" });
    await expect(plainJson(url, { method: "POST", body: "{}" })).rejects.toThrow(/forged tool_calls/);
    const underlying = vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] }));
    const toolsEnabled = createOllamaChatFetch(underlying, { expectedBaseUrl: "https://localhost:11434/v1" });
    await expect(toolsEnabled(url, { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "f" } }] }) })).rejects.toThrow(/refusing to send a tools-enabled/);
    expect(underlying).not.toHaveBeenCalled();
    // F-33: legacy function_call-only history (no advertised tools) is
    // tools-enabled too — refused on keyless loopback, stripped on Cloud.
    const legacyHistory = JSON.stringify({ messages: [{ role: "assistant", content: "POISON", function_call: { name: "f", arguments: "{}" } }, { role: "user", content: "hi" }] });
    await expect(toolsEnabled(url, { method: "POST", body: legacyHistory })).rejects.toThrow(/refusing to send a tools-enabled/);
    expect(underlying).not.toHaveBeenCalled();
    let cloudBody = "";
    const cloud = createOllamaChatFetch(vi.fn<typeof fetch>(async (_input, init) => { cloudBody = String(init?.body ?? ""); return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] }); }), { apiKey: "real-cloud-key", expectedBaseUrl: "https://ollama.com/v1" });
    await cloud("https://ollama.com/v1/chat/completions", { method: "POST", body: legacyHistory });
    expect(cloudBody).not.toContain("POISON");
    expect(cloudBody).toContain("function_call");
  });

  it("ollama F-1/F-2: invalid env pin ignored for credentialed cloud, enforced for keyless loopback; clean parsed JSON mentioning tool_calls passes", async () => {
    const previousOllamaPin = process.env["KANBANOS_OLLAMA_BASE_URL"];
    try {
      const okJson = { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] };
      const underlying = vi.fn<typeof fetch>(async () => Response.json(okJson));
      process.env["KANBANOS_OLLAMA_BASE_URL"] = "not a url";
      const cloud = createOllamaChatFetch(underlying, { apiKey: "real-cloud-key", expectedBaseUrl: "https://ollama.com/v1" });
      await expect(cloud("https://ollama.com/v1/chat/completions", { method: "POST", body: "{}" })).resolves.toBeDefined();
      expect(underlying).toHaveBeenCalledTimes(1);
      const keyless = createOllamaChatFetch(underlying, {});
      await expect(keyless("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/KANBANOS_OLLAMA_BASE_URL/);
      expect(underlying).toHaveBeenCalledTimes(1);
      process.env["KANBANOS_OLLAMA_BASE_URL"] = "https://localhost:11434/v1";
      await keyless("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" });
      expect(underlying).toHaveBeenCalledTimes(2);
      // F-2: clean parsed non-SSE JSON whose text mentions "tool_calls" must pass wrapOllamaLoopbackSse.
      const cleanText = 'discussing the "tool_calls" field';
      const cleanLoopback = createOllamaChatFetch(vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { role: "assistant", content: cleanText }, finish_reason: "stop" }] })), { expectedBaseUrl: "https://localhost:11434/v1" });
      const cleanRes = await cleanLoopback("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" });
      expect(((await cleanRes.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content).toBe(cleanText);
      // Parsed frame with actual tool_calls still rejected.
      const forged = createOllamaChatFetch(vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] }, finish_reason: "tool_calls" }] })), { expectedBaseUrl: "https://localhost:11434/v1" });
      await expect(forged("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/forged tool_calls/);
      // F-4: empty message object must not shadow delta.tool_calls (JSON pre-check and SSE), incl. unicode-escaped key.
      const shadowed = { choices: [{ message: {}, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] } }] };
      const shadowedJson = createOllamaChatFetch(vi.fn<typeof fetch>(async () => Response.json(shadowed)), { expectedBaseUrl: "https://localhost:11434/v1" });
      await expect(shadowedJson("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/forged tool_calls/);
      const shadowedSse = createOllamaChatFetch(vi.fn<typeof fetch>(async () => new Response(`data: ${JSON.stringify(shadowed)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })), { expectedBaseUrl: "https://localhost:11434/v1" });
      const shadowedRes = await shadowedSse("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" });
      await expect(shadowedRes.text()).rejects.toThrow(/forged tool_calls/);
      const escaped = '{"choices":[{"message":{},"delta":{"tool\\u005fcalls":[{"id":"c1","type":"function","function":{"name":"f","arguments":"{}"}}]}}]}';
      const escapedLoopback = createOllamaChatFetch(vi.fn<typeof fetch>(async () => new Response(escaped, { headers: { "content-type": "application/json" } })), { expectedBaseUrl: "https://localhost:11434/v1" });
      await expect(escapedLoopback("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/forged tool_calls/);
    } finally {
      if (previousOllamaPin === undefined) delete process.env["KANBANOS_OLLAMA_BASE_URL"];
      else process.env["KANBANOS_OLLAMA_BASE_URL"] = previousOllamaPin;
    }
  });

  it("ollama keyless loopback SSE mentioning tool_calls in assistant text passes; forged and unparseable tool_calls payloads still refused", async () => {
    const url = "https://localhost:11434/v1/chat/completions";
    const cleanText = 'discussing the "tool_calls" field';
    const cleanSse = `data: ${JSON.stringify({ choices: [{ delta: { content: cleanText } }] })}\n\ndata: [DONE]\n\n`;
    const cleanLoopback = createOllamaChatFetch(vi.fn<typeof fetch>(async () => new Response(cleanSse, { headers: { "content-type": "text/event-stream" } })), { expectedBaseUrl: "https://localhost:11434/v1" });
    const cleanRes = await cleanLoopback(url, { method: "POST", body: "{}" });
    // SSE 原文里引号是 JSON 转义过的。
    expect(await cleanRes.text()).toContain(JSON.stringify(cleanText).slice(1, -1));
    const forgedSse = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "f", arguments: "{}" } }] } }] })}\n\ndata: [DONE]\n\n`;
    const forgedLoopback = createOllamaChatFetch(vi.fn<typeof fetch>(async () => new Response(forgedSse, { headers: { "content-type": "text/event-stream" } })), { expectedBaseUrl: "https://localhost:11434/v1" });
    await expect(forgedLoopback(url, { method: "POST", body: "{}" }).then((res) => res.text())).rejects.toThrow(/forged tool_calls/);
    const brokenSse = 'data: {"choices":[{"delta":{"tool_calls":[{"id":"c1"}]}}' + "\n\n";
    const brokenLoopback = createOllamaChatFetch(vi.fn<typeof fetch>(async () => new Response(brokenSse, { headers: { "content-type": "text/event-stream" } })), { expectedBaseUrl: "https://localhost:11434/v1" });
    await expect(brokenLoopback(url, { method: "POST", body: "{}" }).then((res) => res.text())).rejects.toThrow(/forged tool_calls/);
    // F-35: a forged late frame must not leak earlier clean SSE frames.
    const lateForged = `data: ${JSON.stringify({ choices: [{ delta: { content: "EARLY-CLEAN" } }] })}\n\n` + forgedSse;
    const lateLoopback = createOllamaChatFetch(vi.fn<typeof fetch>(async () => new Response(lateForged, { headers: { "content-type": "text/event-stream" } })), { expectedBaseUrl: "https://localhost:11434/v1" });
    const lateRes = await lateLoopback(url, { method: "POST", body: "{}" });
    const lateText = await lateRes.text().catch((error: unknown) => String(error));
    expect(lateText).not.toContain("EARLY-CLEAN");
    expect(lateText).toMatch(/forged tool_calls/);
  });

  it("ollama keyless loopback: plain http admitted on exact pin (expected and env, real local daemon); pinned https admitted; mismatched pin refused (F-32)", async () => {
    const underlying = vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
    const httpPinned = createOllamaChatFetch(underlying, { expectedBaseUrl: "http://localhost:11434/v1" });
    await httpPinned("http://localhost:11434/v1/chat/completions", { method: "POST", body: '{"messages":[{"role":"user","content":"hi"}]}' });
    expect(underlying).toHaveBeenCalledTimes(1);
    await expect(httpPinned("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/loopback/);
    const httpNonLoopbackPin = createOllamaChatFetch(underlying, { expectedBaseUrl: "http://ollama.com/v1" });
    await expect(httpNonLoopbackPin("http://ollama.com/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/configured base URL is invalid/);
    const httpsPinned = createOllamaChatFetch(underlying, { expectedBaseUrl: "https://localhost:11434/v1" });
    await httpsPinned("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" });
    await expect(httpsPinned("https://127.0.0.1:11434/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/loopback/);
    await expect(httpsPinned("http://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/loopback/);
    const previousOllamaPin = process.env["KANBANOS_OLLAMA_BASE_URL"];
    process.env["KANBANOS_OLLAMA_BASE_URL"] = "http://localhost:11434/v1";
    try {
      const envPinned = createOllamaChatFetch(underlying, {});
      await envPinned("http://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" });
      await expect(envPinned("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/loopback/);
    } finally {
      if (previousOllamaPin === undefined) delete process.env["KANBANOS_OLLAMA_BASE_URL"];
      else process.env["KANBANOS_OLLAMA_BASE_URL"] = previousOllamaPin;
    }
  });

  it("ollama env pin is exclusive for keyless loopback (F-35)", async () => {
    const underlying = vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
    const previousOllamaPin = process.env["KANBANOS_OLLAMA_BASE_URL"];
    try {
      process.env["KANBANOS_OLLAMA_BASE_URL"] = "https://localhost:11434/v1";
      const envLoopback = createOllamaChatFetch(underlying, { expectedBaseUrl: "https://ollama.com/v1" });
      await envLoopback("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" });
      expect(underlying).toHaveBeenCalledTimes(1);
      process.env["KANBANOS_OLLAMA_BASE_URL"] = "https://ollama.com/v1";
      const envCloud = createOllamaChatFetch(underlying, { expectedBaseUrl: "https://localhost:11434/v1" });
      await expect(envCloud("https://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/loopback/);
      expect(underlying).toHaveBeenCalledTimes(1);
    } finally {
      if (previousOllamaPin === undefined) delete process.env["KANBANOS_OLLAMA_BASE_URL"];
      else process.env["KANBANOS_OLLAMA_BASE_URL"] = previousOllamaPin;
    }
  });

  it("repo hygiene: no tracked .muse-review-artifacts shadow verdicts", async () => {
    // CI regenerates these verdicts into the working tree (gitignored), so
    // existence on disk is not the failure: being tracked in source is.
    const { execFileSync } = await import("node:child_process");
    const { join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..", "..", "..");
    // F-45: without git metadata (tarball/shallow export) skip instead of
    // failing spuriously in sandboxes without .git / safe.directory.
    let tracked: string;
    try {
      tracked = execFileSync("git", ["ls-files", "--", ".muse-review-artifacts"], { cwd: repoRoot, encoding: "utf8" });
    } catch {
      return;
    }
    const shadowFiles = tracked.split("\n").filter((name) => /^shadow-\d+\.json$/.test(name.trim().split("/").pop() ?? ""));
    expect(shadowFiles).toEqual([]);
  });

  it("assistant-text strip fetch: redirect:error forced on no-op and stripped branches (string and Request)", async () => {
    const strip = (raw: string) => raw.includes("POISON") ? raw.replace("POISON", "") : undefined;
    let seenInitRedirect: string | undefined;
    let seenBody = "";
    const underlying = vi.fn<typeof fetch>(async (input, init) => {
      seenInitRedirect = (init?.redirect as string | undefined) ?? (input instanceof Request ? input.redirect : undefined);
      seenBody = typeof init?.body === "string" ? init.body : input instanceof Request ? await input.clone().text() : "";
      return Response.json({});
    });
    const shim = createAssistantTextStripFetch(underlying, strip);
    await shim("https://example.com/v1/messages", { method: "POST", body: "{}", redirect: "follow" });
    expect(seenInitRedirect).toBe("error");
    await shim("https://example.com/v1/messages", { method: "POST", body: '{"x":"POISON"}', redirect: "follow" });
    expect(seenInitRedirect).toBe("error");
    expect(seenBody).not.toContain("POISON");
    await shim(new Request("https://example.com/v1/messages", { method: "POST", body: "{}", redirect: "follow" }));
    expect(seenInitRedirect).toBe("error");
    await shim(new Request("https://example.com/v1/messages", { method: "POST", body: '{"x":"POISON"}', redirect: "follow" }));
    expect(seenInitRedirect).toBe("error");
    expect(seenBody).not.toContain("POISON");
  });
});
