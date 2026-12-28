import { describe, expect, it } from "vitest";
import { generateText } from "ai";
import { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, type ProviderApiType, type RegistryProviderConfig } from "@kanbanos/provider";
import { AiSdkModelExecution, createDestinationPinnedFetch, createOllamaChatFetch, type AiSdkResolvedModel } from "../src/model/model-execution.js";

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

describe("generic destination pinning and keyless loopback guards", () => {
  it("ollama keyed loopback: admitted only at the origin of a provider without a published anchor", async () => {
    let calls = 0;
    const underlying = async () => { calls += 1; return Response.json({ choices: [] }); };
    const url = "http://localhost:11434/v1/chat/completions";
    const local = createOllamaChatFetch(underlying as typeof fetch, { apiKey: "local-key", localBaseUrl: "http://localhost:11434/v1" });
    await local(url, { method: "POST", body: "{}" });
    await expect(local("http://127.0.0.1:9999/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/loopback/);
    const anchored = createOllamaChatFetch(underlying as typeof fetch, { apiKey: "cloud-key" });
    await expect(anchored(url, { method: "POST", body: "{}" })).rejects.toThrow(/loopback/);
    expect(calls).toBe(1);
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
    const pinned = createDestinationPinnedFetch(underlying as typeof fetch, {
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
      const canonicalPinned = createDestinationPinnedFetch(underlying as typeof fetch, {
        label: "Anthropic Messages",
        envPinName: "KANBANOS_ANTHROPIC_BASE_URL",
        canonicalOrigins: ["https://api.anthropic.com"],
        expectedBaseUrl: "https://api.anthropic.com/v1",
      });
      await canonicalPinned("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" });
      const bundlePinned = createDestinationPinnedFetch(underlying as typeof fetch, {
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
      const gatewayPinned = createDestinationPinnedFetch(underlying as typeof fetch, {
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
      const selfHosted = createDestinationPinnedFetch(underlying as typeof fetch, {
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
      const attackerPinned = createDestinationPinnedFetch(underlying as typeof fetch, {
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
      const encodedExpected = createDestinationPinnedFetch(underlying as typeof fetch, {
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
    const pinned = createDestinationPinnedFetch(underlying as typeof fetch, {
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
    const bare = createDestinationPinnedFetch(underlying as typeof fetch, {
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

  it("destination pin: http loopback admitted only via exact env pin (F-32)", async () => {
    const underlying = async () => Response.json({ ok: true });
    const previous = process.env["KANBANOS_ANTHROPIC_BASE_URL"];
    const pinned = createDestinationPinnedFetch(underlying as typeof fetch, {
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
      const httpExpected = createDestinationPinnedFetch(underlying as typeof fetch, {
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
