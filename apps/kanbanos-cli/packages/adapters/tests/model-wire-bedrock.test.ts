import { describe, expect, it, vi } from "vitest";
import { generateText, streamText } from "ai";
import { AiSdkModelExecution } from "../src/model/model-execution.js";
import { createBedrockConverseFetch, decodeBedrockCredentials } from "../src/model/bedrock-converse-fetch.js";
import type { ModelRequestSecurityState } from "../src/model/request-security.js";

// 同 model-wire-vertex-kiro.test.ts：注入 requestSecurityState，用 mock fetch 截获 SDK 最终请求（无网络）；
// Bedrock 的 ConverseStream 端点由同一 mock 返回手造 eventstream 帧。
function createExecution(fetchFn: typeof fetch): AiSdkModelExecution {
  const state: ModelRequestSecurityState = {
    createExecution: vi.fn(() => ({ protectTransport: vi.fn(() => fetchFn), take: vi.fn(() => []) })),
  };
  return new AiSdkModelExecution({}, { requestSecurityState: state });
}

function encodeBedrockFrame(eventType: string, payload: Record<string, unknown>): Uint8Array {
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const nameBytes = new TextEncoder().encode(":event-type");
  const valueBytes = new TextEncoder().encode(eventType);
  const headersLen = 1 + nameBytes.length + 1 + 2 + valueBytes.length;
  const totalLen = 12 + headersLen + payloadBytes.length + 4;
  const frame = new Uint8Array(totalLen);
  const view = new DataView(frame.buffer);
  view.setUint32(0, totalLen);
  view.setUint32(4, headersLen);
  view.setUint32(8, 0);
  let offset = 12;
  frame[offset] = nameBytes.length;
  offset += 1;
  frame.set(nameBytes, offset);
  offset += nameBytes.length;
  frame[offset] = 7;
  offset += 1;
  view.setUint16(offset, valueBytes.length);
  offset += 2;
  frame.set(valueBytes, offset);
  offset += valueBytes.length;
  frame.set(payloadBytes, offset);
  return frame;
}

const TEST_CREDENTIALS = JSON.stringify({
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  sessionToken: "test-session-token",
  region: "eu-west-1",
});

function bedrockFrames(): Uint8Array {
  const frames = [
    encodeBedrockFrame("messageStart", { role: "assistant" }),
    encodeBedrockFrame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "bedrock-" } }),
    encodeBedrockFrame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "ok" } }),
    encodeBedrockFrame("messageStop", { stopReason: "end_turn" }),
    encodeBedrockFrame("metadata", { usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } }),
  ];
  const bytes = new Uint8Array(frames.reduce((sum, frame) => sum + frame.length, 0));
  let offset = 0;
  for (const frame of frames) {
    bytes.set(frame, offset);
    offset += frame.length;
  }
  return bytes;
}

function bindBedrock(execution: AiSdkModelExecution) {
  return execution.bindModel({
    providerId: "amazon-bedrock",
    modelId: "anthropic.claude-sonnet-4-5-20250929-v1:0",
    supportsJsonSchemaOutput: false,
    optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
    providerConfig: {
      api: { type: "bedrock-converse-stream", baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com" },
      access: { type: "api-key", apiKey: TEST_CREDENTIALS },
    },
  });
}

describe("bedrock-converse-stream wire mapping", () => {
  it("SigV4 签名头、converse-stream 路径、区域 host 重指向，eventstream 文本译回 completion", async () => {
    const seen: {
      url: URL;
      authorization: string | null;
      sessionToken: string | null;
      contentSha256: string | null;
      body: {
        messages?: Array<{ role?: string; content?: Array<{ text?: string }> }>;
        inferenceConfig?: { maxTokens?: number };
      };
    } = { url: new URL("https://placeholder.invalid/"), authorization: null, sessionToken: null, contentSha256: null, body: {} };
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      seen.url = new URL(request.url);
      seen.authorization = request.headers.get("authorization");
      seen.sessionToken = request.headers.get("x-amz-security-token");
      seen.contentSha256 = request.headers.get("x-amz-content-sha256");
      seen.body = (await request.json()) as typeof seen.body;
      return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const execution = createExecution(fetchFn);
    const resolved = bindBedrock(execution).resolveRequest({
      options: { reasoningLevel: "disabled", maxOutputTokens: 32 },
    });
    expect((await generateText({ model: resolved.model, prompt: "hello" })).text).toBe("bedrock-ok");
    // host 按凭据 region 重指向（模板是 us-east-1 占位），路径为 converse-stream，modelId 编码保留。
    expect(seen.url.host).toBe("bedrock-runtime.eu-west-1.amazonaws.com");
    expect(seen.url.pathname).toBe("/model/anthropic.claude-sonnet-4-5-20250929-v1%3A0/converse-stream");
    expect(seen.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/eu-west-1\/bedrock\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/,
    );
    expect(seen.authorization).toContain("x-amz-security-token");
    expect(seen.sessionToken).toBe("test-session-token");
    expect(seen.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(seen.body.messages).toEqual([{ role: "user", content: [{ text: "hello" }] }]);
  });

  it("stream:true 时 eventstream delta 译回 SSE chunk 文本", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      expect(new URL(request.url).pathname).toContain("/converse-stream");
      return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const execution = createExecution(fetchFn);
    const resolved = bindBedrock(execution).resolveRequest({
      options: { reasoningLevel: "disabled", maxOutputTokens: 32 },
    });
    let text = "";
    for await (const part of streamText({ model: resolved.model, prompt: "hello" }).textStream) {
      text += part;
    }
    expect(text).toBe("bedrock-ok");
  });

  it("decodeBedrockCredentials 拒绝缺失/非 JSON 凭据，不静默裸奔", () => {
    expect(() => decodeBedrockCredentials(undefined)).toThrow(/credentials are missing/);
    expect(() => decodeBedrockCredentials("not-json")).toThrow(/not the serialized/);
    expect(() => decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA" }))).toThrow(/requires accessKeyId/);
  });

  it("缺凭据时 createBedrockConverseFetch 明确报错而非发请求", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createBedrockConverseFetch(underlying, { apiKey: undefined });
    await expect(
      shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "m", messages: [] }),
      }),
    ).rejects.toThrow(/credentials are missing/);
    expect(underlying).not.toHaveBeenCalled();
  });
});
