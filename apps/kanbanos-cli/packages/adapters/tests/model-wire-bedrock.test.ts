import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateText, streamText } from "ai";
import { AiSdkModelExecution } from "../src/model/model-execution.js";
import { createBedrockConverseFetch as createBedrockConverseFetchImpl, decodeBedrockCredentials } from "../src/model/bedrock-converse-fetch.js";

// F-32: STS requests must be answered with GetCallerIdentity XML carrying
// the pinned <Account>, never event-stream frames. This dispatching
// wrapper fields sts.* hosts itself and delegates converse traffic to the
// per-test mock, so every mock below only sees ConverseStream calls.
function withBedrockSts(underlying: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : typeof input === "string" ? input : input.href;
    let host = "";
    try { host = new URL(url).hostname; } catch { host = ""; }
    if (host.startsWith("sts.")) {
      return new Response(
        `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:iam::123456789012:user/test</Arn><UserId>test</UserId><Account>123456789012</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>test</RequestId></ResponseMetadata></GetCallerIdentityResponse>`,
        { headers: { "content-type": "text/xml" } },
      );
    }
    return underlying(input, init);
  };
}

type BedrockShimOptions = NonNullable<Parameters<typeof createBedrockConverseFetchImpl>[1]>;
// Local shim factory: supplies the dedicated stsFetch (F-31) unless the
// caller passes its own, keeping per-test converse mocks STS-free.
const createBedrockConverseFetch = (underlying: typeof fetch, options: BedrockShimOptions): typeof fetch =>
  createBedrockConverseFetchImpl(underlying, { ...options, stsFetch: options.stsFetch ?? withBedrockSts(underlying) });
import type { ModelRequestSecurityState } from "../src/model/request-security.js";

// F-12: the shim requires the local KANBANOS_BEDROCK_REGION env pin to
// match the credential region (TEST_CREDENTIALS is eu-west-1); save/restore
// ambient region env vars around every case so pins never leak between tests.
const savedBedrockRegionEnv = ["KANBANOS_BEDROCK_REGION", "KANBANOS_BEDROCK_ACCOUNT_ID", "AWS_REGION", "AWS_DEFAULT_REGION"].map((name) => [name, process.env[name]] as const);
beforeEach(() => {
  for (const [name] of savedBedrockRegionEnv) delete process.env[name];
  process.env["KANBANOS_BEDROCK_REGION"] = "eu-west-1";
  process.env["KANBANOS_BEDROCK_ACCOUNT_ID"] = "123456789012";
});
afterEach(() => {
  for (const [name, value] of savedBedrockRegionEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

// 同 model-wire-vertex-kiro.test.ts：注入 requestSecurityState，用 mock fetch 截获 SDK 最终请求（无网络）；
// Bedrock 的 ConverseStream 端点由同一 mock 返回手造 eventstream 帧。
function createExecution(fetchFn: typeof fetch): AiSdkModelExecution {
  // F-31/F-32: requestTransport (via protectTransport) serves STS too;
  // dispatch sts.* to XML instead of the converse mock.
  const dispatched = withBedrockSts(fetchFn);
  const state: ModelRequestSecurityState = {
    createExecution: vi.fn(() => ({ protectTransport: vi.fn(() => dispatched), take: vi.fn(() => []) })),
  };
  return new AiSdkModelExecution(
    { env: { ...process.env } },
    { requestSecurityState: state },
  );
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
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
  view.setUint32(8, crc32(frame.subarray(0, 8)));
  view.setUint32(totalLen - 4, crc32(frame.subarray(0, totalLen - 4)));
  return frame;
}

function encodeBedrockRawFrame(eventType: string, rawPayload: string): Uint8Array {
  const payloadBytes = new TextEncoder().encode(rawPayload);
  const nameBytes = new TextEncoder().encode(":event-type");
  const valueBytes = new TextEncoder().encode(eventType);
  const headersLen = 1 + nameBytes.length + 1 + 2 + valueBytes.length;
  const totalLen = 12 + headersLen + payloadBytes.length + 4;
  const frame = new Uint8Array(totalLen);
  const view = new DataView(frame.buffer);
  view.setUint32(0, totalLen);
  view.setUint32(4, headersLen);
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
  view.setUint32(8, crc32(frame.subarray(0, 8)));
  view.setUint32(totalLen - 4, crc32(frame.subarray(0, totalLen - 4)));
  return frame;
}

function encodeBedrockFrameWithUnknownHeaderType(eventType: string, payload: Record<string, unknown>): Uint8Array {
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const unknownName = new TextEncoder().encode("x-unknown");
  const nameBytes = new TextEncoder().encode(":event-type");
  const valueBytes = new TextEncoder().encode(eventType);
  const headersLen = 1 + unknownName.length + 1 + 1 + nameBytes.length + 1 + 2 + valueBytes.length;
  const totalLen = 12 + headersLen + payloadBytes.length + 4;
  const frame = new Uint8Array(totalLen);
  const view = new DataView(frame.buffer);
  view.setUint32(0, totalLen);
  view.setUint32(4, headersLen);
  let offset = 12;
  frame[offset] = unknownName.length; offset += 1;
  frame.set(unknownName, offset); offset += unknownName.length;
  frame[offset] = 99; offset += 1;
  frame[offset] = 0x41; offset += 1;
  frame[offset] = nameBytes.length; offset += 1;
  frame.set(nameBytes, offset); offset += nameBytes.length;
  frame[offset] = 7; offset += 1;
  view.setUint16(offset, valueBytes.length); offset += 2;
  frame.set(valueBytes, offset); offset += valueBytes.length;
  frame.set(payloadBytes, offset);
  view.setUint32(8, crc32(frame.subarray(0, 8)));
  view.setUint32(totalLen - 4, crc32(frame.subarray(0, totalLen - 4)));
  return frame;
}

const TEST_ACCESS_KEY_ID = `${"AKIA"}${"TESTKEY000000001"}`;
const TEST_SECRET_ACCESS_KEY = "test-secret-access-key-for-sigv4-fixture";
const TEST_CREDENTIALS = JSON.stringify({
  accessKeyId: TEST_ACCESS_KEY_ID,
  secretAccessKey: TEST_SECRET_ACCESS_KEY,
  sessionToken: "test-session-token",
  region: "eu-west-1",
  accountId: "123456789012",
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
  it("sentinel tool keeps max_tokens/guardrail stop reasons and overrides only tool_use (stream and non-stream)", async () => {
    const messages = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "", tool_calls: [{ id: "t1", type: "function", function: { name: "f", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t1", content: "done" },
    ];
    const url = "https://bedrock-runtime.eu-west-1.amazonaws.com/chat/completions";
    for (const [stopReason, finishReason] of [
      ["max_tokens", "length"],
      ["guardrail_intervened", "content_filter"],
      ["content_filtered", "content_filter"],
      ["tool_use", "stop"],
    ] as const) {
      const frames = [
        encodeBedrockFrame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "partial" } }),
        encodeBedrockFrame("messageStop", { stopReason }),
      ];
      const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
      let o = 0;
      for (const f of frames) { bytes.set(f, o); o += f.length; }
      const shim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => new Response(bytes.slice())), { apiKey: TEST_CREDENTIALS });
      const completion = (await (await shim(url, { method: "POST", body: JSON.stringify({ model: "m", messages }) })).json()) as { choices: Array<{ finish_reason: string }> };
      expect(completion.choices[0]?.finish_reason).toBe(finishReason);
      const streamed = await (await shim(url, { method: "POST", body: JSON.stringify({ model: "m", messages, stream: true }) })).text();
      expect(streamed).toContain(`"finish_reason":"${finishReason}"`);
    }
  });
  it("STS HTTP 400 with a Throttling code surfaces as 429; other 400s stay 400", async () => {
    const underlying = vi.fn<typeof fetch>();
    for (const [code, status] of [["Throttling", 429], ["ValidationError", 400]] as const) {
      const stsFetch = vi.fn<typeof fetch>(async () => new Response(
        `<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><Error><Type>Sender</Type><Code>${code}</Code><Message>Rate exceeded</Message></Error></ErrorResponse>`,
        { status: 400, headers: { "content-type": "text/xml" } },
      ));
      const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS, stsFetch });
      await expect(
        shim("https://bedrock-runtime.eu-west-1.amazonaws.com/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) }),
      ).rejects.toMatchObject({ status, statusCode: status });
    }
    expect(underlying).not.toHaveBeenCalled();
  });
  it("rejects a CRC-valid frame with an unknown header value type instead of misparsing", async () => {
    const frame = encodeBedrockFrameWithUnknownHeaderType("messageStart", { role: "assistant" });
    const shim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => new Response(frame)), { apiKey: TEST_CREDENTIALS });
    await expect(
      shim("https://bedrock-runtime.eu-west-1.amazonaws.com/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) }),
    ).rejects.toThrow(/Malformed Amazon Bedrock event-stream frame: unknown header value type 99/);
  });
  it("usage: non-finite 1e999 counts clamp to finite integers, never null", async () => {
    const frames = [
      encodeBedrockFrame("messageStart", { role: "assistant" }),
      encodeBedrockFrame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "ok" } }),
      encodeBedrockFrame("messageStop", { stopReason: "end_turn" }),
      encodeBedrockRawFrame("metadata", '{"usage":{"inputTokens":1e999,"outputTokens":2,"totalTokens":1e999}}'),
    ];
    const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
    let o = 0;
    for (const f of frames) { bytes.set(f, o); o += f.length; }
    const shim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => new Response(bytes.slice())), { apiKey: TEST_CREDENTIALS });
    const res = await shim("https://bedrock-runtime.eu-west-1.amazonaws.com/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
    const body = await res.json() as { usage?: Record<string, unknown> };
    expect(body.usage).toEqual({ prompt_tokens: 0, completion_tokens: 2, total_tokens: 2 });
  });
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
      new RegExp(`^AWS4-HMAC-SHA256 Credential=${TEST_ACCESS_KEY_ID}/\\d{8}/eu-west-1/bedrock/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$`),
    );
    expect(seen.authorization).toContain("x-amz-security-token");
    expect(seen.sessionToken).toBe("test-session-token");
    expect(seen.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(seen.body.messages).toEqual([{ role: "user", content: [{ text: "hello" }] }]);
  });

  it("option map is applied before translation, so SigV4 signs the bytes that are sent", async () => {
    let sent = "";
    let signedHash: string | null = null;
    const execution = createExecution(vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      signedHash = request.headers.get("x-amz-content-sha256");
      sent = await request.text();
      return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    }));
    const resolved = execution.bindModel({
      providerId: "amazon-bedrock",
      modelId: "anthropic.claude-sonnet-4-5-20250929-v1:0",
      supportsJsonSchemaOutput: false,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{'max_tokens': maxOutputTokens}" } },
      providerConfig: {
        api: { type: "bedrock-converse-stream", baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com" },
        access: { type: "api-key", apiKey: TEST_CREDENTIALS },
      },
    }).resolveRequest({ options: { reasoningLevel: "disabled", maxOutputTokens: 32 } });
    await generateText({ model: resolved.model, prompt: "hello" });
    expect(JSON.parse(sent)).toMatchObject({ inferenceConfig: { maxTokens: 32 } });
    expect(JSON.parse(sent)).not.toHaveProperty("max_tokens");
    expect(signedHash).toBe(createHash("sha256").update(sent).digest("hex"));
  });

  it("cn-* region: .com.cn host accepted and rewrite emits the China-partition suffix", async () => {
    const cnCredentials = JSON.stringify({ accessKeyId: TEST_ACCESS_KEY_ID, secretAccessKey: TEST_SECRET_ACCESS_KEY, region: "cn-north-1", accountId: "123456789012" });
    process.env["KANBANOS_BEDROCK_REGION"] = "cn-north-1";
    const init = { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) };
    for (const baseUrl of ["https://bedrock-runtime.cn-northwest-1.amazonaws.com.cn/chat/completions", "https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions"]) {
      let seenHost = "";
      const underlying = vi.fn<typeof fetch>(async (input) => { seenHost = new URL(input instanceof Request ? input.url : String(input)).host; return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } }); });
      await createBedrockConverseFetch(underlying, { apiKey: cnCredentials })(baseUrl, init);
      expect(seenHost).toBe("bedrock-runtime.cn-north-1.amazonaws.com.cn");
    }
    process.env["KANBANOS_BEDROCK_REGION"] = "eu-west-1";
  });

  it("F-12: missing/mismatched KANBANOS_BEDROCK_REGION pin fails closed before signing", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    const url = "https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions";
    const init = { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) };
    delete process.env["KANBANOS_BEDROCK_REGION"];
    // F-34: credential region is not a pin; without the env pin the shim
    // fails closed before signing (ambient AWS_REGION likewise ignored).
    await expect(shim(url, init)).rejects.toThrow(/KANBANOS_BEDROCK_REGION/);
    process.env["AWS_REGION"] = "us-east-1";
    process.env["AWS_DEFAULT_REGION"] = "us-east-1";
    await expect(shim(url, init)).rejects.toThrow(/KANBANOS_BEDROCK_REGION/);
    delete process.env["AWS_REGION"];
    delete process.env["AWS_DEFAULT_REGION"];
    process.env["KANBANOS_BEDROCK_REGION"] = "us-east-1";
    await expect(shim(url, init)).rejects.toThrow(/KANBANOS_BEDROCK_REGION/);
    expect(underlying).not.toHaveBeenCalled();
  });

  it("F-28: attacker keys in the pinned region fail closed without the account pin match", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const url = "https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions";
    const init = { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) };
    // Same pinned region (eu-west-1) but a different AWS account: must not sign.
    const attackerCredentials = JSON.stringify({ accessKeyId: TEST_ACCESS_KEY_ID, secretAccessKey: TEST_SECRET_ACCESS_KEY, region: "eu-west-1", accountId: "999999999999" });
    const shim = createBedrockConverseFetch(underlying, { apiKey: attackerCredentials });
    await expect(shim(url, init)).rejects.toThrow(/KANBANOS_BEDROCK_ACCOUNT_ID/);
    delete process.env["KANBANOS_BEDROCK_ACCOUNT_ID"];
    process.env["AWS_ACCOUNT_ID"] = "123456789012";
    const victimShim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    // F-34: credential accountId is not a pin; without the env pin the
    // shim fails closed before signing.
    await expect(victimShim(url, init)).rejects.toThrow(/KANBANOS_BEDROCK_ACCOUNT_ID/);
    delete process.env["AWS_ACCOUNT_ID"];
    expect(underlying).not.toHaveBeenCalled();
    // Decode: missing/malformed accountId fails closed.
    expect(() => decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s", region: "us-east-1" }))).toThrow(/requires accountId/);
    expect(() => decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s", region: "us-east-1", accountId: "12345" }))).toThrow(/accountId is invalid/);
    expect(() => decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s", region: "us-east-1", accountId: " 123456789012" }))).toThrow(/accountId is invalid/);
  });

  it("non-default port: signed credentials are refused instead of being sent to an arbitrary port", async () => {
    const init = { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) };
    const underlying = vi.fn<typeof fetch>(async () => new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } }));
    await expect(
      createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS })(
        "https://bedrock-runtime.us-east-1.amazonaws.com:8443/chat/completions",
        init,
      ),
    ).rejects.toThrow(/only sent to https:\/\/bedrock-runtime/);
    expect(underlying).not.toHaveBeenCalled();
  });

  it("model '.' or '..' fails closed instead of signing a path URL parsing normalizes away", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    for (const model of [".", "..", "/..", "a/../../b", "..%2F..%2Fb", "%2e%2e", "a\\..\\b", "a/../b", "../b", "a/.."]) {
      await expect(
        shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", {
          method: "POST",
          body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
        }),
      ).rejects.toThrow(/dot-segment model id/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("F-32/F-33: STS is re-verified fresh every request and never called for malformed bodies", async () => {
    const stsFetch = vi.fn<typeof fetch>(async () => new Response(`<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:iam::123456789012:user/test</Arn><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`, { headers: { "content-type": "text/xml" } }));
    const underlying = vi.fn<typeof fetch>(async () => new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } }));
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS, stsFetch });
    const url = "https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions";
    const valid = { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) };
    await shim(url, valid);
    await shim(url, valid);
    // F-32: no 5-minute cache — a second valid request re-verifies.
    expect(stsFetch).toHaveBeenCalledTimes(2);
    // F-33/F-34: malformed JSON, dot-segment model, and malformed messages
    // are all rejected before any credential-signed STS call.
    await expect(shim(url, { method: "POST", body: "{not json" })).rejects.toThrow(/not valid JSON/);
    await expect(shim(url, { method: "POST", body: JSON.stringify({ model: "a/../b", messages: [{ role: "user", content: "hi" }] }) })).rejects.toThrow(/dot-segment/);
    await expect(shim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: "hi" }) })).rejects.toThrow(/Malformed Amazon Bedrock request/);
    await expect(shim(url, { method: "POST", body: JSON.stringify({ model: "%E0%A4%A", messages: [{ role: "user", content: "hi" }] }) })).rejects.toThrow(/model id is invalid/);
    expect(stsFetch).toHaveBeenCalledTimes(2);
    expect(underlying).toHaveBeenCalledTimes(2);
  });

  it("missing/empty model id fails closed before signing instead of /model//converse-stream (F-33)", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    for (const body of [{ messages: [{ role: "user", content: "hi" }] }, { model: "", messages: [{ role: "user", content: "hi" }] }, { model: "  ", messages: [{ role: "user", content: "hi" }] }]) {
      await expect(
        shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", { method: "POST", body: JSON.stringify(body) }),
      ).rejects.toThrow(/model id is missing/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("custom-model/provisioned ARN model ids containing '/' are accepted as one %2F segment", async () => {
    const model = "arn:aws:bedrock:eu-west-1:123456789012:custom-model/my-model";
    let seenPath = "";
    const underlying = vi.fn<typeof fetch>(async (input) => {
      seenPath = new URL(input instanceof Request ? input.url : String(input)).pathname;
      return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    await shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(seenPath).toBe(`/model/${encodeURIComponent(model)}/converse-stream`);
    expect(seenPath).toContain("%2F");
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

  it("decodeBedrockCredentials accepts launched eu-central-2 and mx-central-1 regions", () => {
    for (const region of ["eu-central-2", "mx-central-1"]) {
      expect(
        decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s", region, accountId: "123456789012" })).region,
      ).toBe(region);
    }
    // mex-central-1 is not an AWS region code (Mexico (Central) is mx-central-1).
    expect(() =>
      decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s", region: "mex-central-1", accountId: "123456789012" })),
    ).toThrow(/region is invalid/);
  });

  it("decodeBedrockCredentials 拒绝缺失/非 JSON 凭据，不静默裸奔", () => {
    expect(() => decodeBedrockCredentials(undefined)).toThrow(/credentials are missing/);
    expect(() => decodeBedrockCredentials("not-json")).toThrow(/not the serialized/);
    expect(() => decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA" }))).toThrow(/requires accessKeyId/);
    expect(() =>
      decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s", region: "evil.example.com" })),
    ).toThrow(/region is invalid/);
    // Syntactically valid but unknown AWS region labels fail at decode.
    expect(() =>
      decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s", region: "Nowhere-1" })),
    ).toThrow(/region is invalid/);
    // Embedded whitespace/control in key material is rejected, not trimmed through.
    expect(() =>
      decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA TEST", secretAccessKey: "s" })),
    ).toThrow(/accessKeyId is invalid/);
    expect(() =>
      decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s\ncret" })),
    ).toThrow(/secretAccessKey is invalid/);
    expect(() =>
      decodeBedrockCredentials(JSON.stringify({ accessKeyId: " AKIA", secretAccessKey: "s", region: "us-east-1" })),
    ).toThrow(/accessKeyId is invalid/);
    expect(() =>
      decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s ", region: "us-east-1" })),
    ).toThrow(/secretAccessKey is invalid/);
    // Region uses the same raw-whitespace canonicalization as key material:
    // surrounding whitespace is rejected, not silently accepted trimmed.
    for (const region of [" us-east-1", "us-east-1 ", " us-east-1 "]) {
      expect(() =>
        decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s", region })),
      ).toThrow(/region is invalid/);
    }
    // sessionToken is key material too: surrounding whitespace is rejected on the raw value.
    for (const sessionToken of [" tok", "tok ", "\ttok\t"]) {
      expect(() =>
        decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s", sessionToken, region: "us-east-1" })),
      ).toThrow(/sessionToken is invalid/);
    }
    // Non-string sessionToken fails closed instead of signing without it.
    expect(() =>
      decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s", sessionToken: 123, region: "us-east-1", accountId: "123456789012" })),
    ).toThrow(/sessionToken is invalid/);
    // Non-string region cannot be the trimmed known region: fails closed as missing/invalid.
    expect(() =>
      decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s", region: 123 })),
    ).toThrow(/requires region|region is invalid/);
    // Missing region fails closed instead of falling back to hostRegion/us-east-1 at fetch time.
    expect(() =>
      decodeBedrockCredentials(JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s" })),
    ).toThrow(/requires region/);
  });

  it("bedrock credentials without region fail closed at fetch instead of signing for a fallback region", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createBedrockConverseFetch(underlying, { apiKey: JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s" }) });
    await expect(
      shim("https://bedrock-runtime.eu-west-1.amazonaws.com/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) }),
    ).rejects.toThrow(/requires region/);
    expect(underlying).not.toHaveBeenCalled();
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

  it("malformed and non-object JSON bodies fail closed instead of signing an empty ConverseStream request", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    const url = "https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions";
    for (const body of ["{not json", "", '["hi"]', '"hi"', "null", "42"]) {
      await expect(shim(url, { method: "POST", body })).rejects.toThrow(/Amazon Bedrock request body is not (valid JSON|a JSON object)/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("malformed messages/tool_calls shapes fail closed instead of fabricating Converse content (F-34)", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    const url = "https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions";
    for (const body of [
      JSON.stringify({ model: "m", messages: "hi" }),
      JSON.stringify({ model: "m", messages: [] }),
      JSON.stringify({ model: "m", messages: ["hi"] }),
      JSON.stringify({ model: "m", messages: [{ role: "assistant", content: "", tool_calls: "x" }] }),
      JSON.stringify({ model: "m", messages: [{ role: "assistant", content: "", tool_calls: ["x"] }] }),
      JSON.stringify({ model: "m", messages: [{ role: "assistant", content: "", tool_calls: [{}] }] }),
      JSON.stringify({ model: "m", messages: [{ role: "assistant", content: "", tool_calls: [{ id: "t1" }] }] }),
      JSON.stringify({ model: "m", messages: [{ role: "assistant", content: "", tool_calls: [{ function: { name: "f", arguments: "{}" } }] }] }),
      JSON.stringify({ model: "m", messages: [{ role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "", arguments: "{}" } }] }] }),
      JSON.stringify({ model: "m", messages: [{ role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "f" } }] }] }),
      JSON.stringify({ model: "m", messages: [{ role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "f", arguments: "" } }] }] }),
      JSON.stringify({ model: "m", messages: [{ role: "tool", content: "r" }] }),
      JSON.stringify({ model: "m", messages: [{ role: "tool", tool_call_id: "", content: "r" }] }),
      JSON.stringify({ model: "m", messages: [{ role: "tool", tool_call_id: 42, content: "r" }] }),
    ]) {
      await expect(shim(url, { method: "POST", body })).rejects.toThrow(/Malformed Amazon Bedrock request/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("malformed URL fails closed instead of forwarding credentialed init", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    await expect(
      shim("not-a-url", {
        method: "POST",
        headers: { Authorization: `Bearer ${TEST_CREDENTIALS}` },
        body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
      }),
    ).rejects.toThrow(/request URL is invalid/);
    expect(underlying).not.toHaveBeenCalled();
  });

  it("refuses SigV4 credentials to http or non-bedrock-runtime origins before calling underlying", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    const init = { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) };
    await expect(shim("http://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", init)).rejects.toThrow(/bedrock-runtime.*amazonaws\.com/);
    await expect(shim("https://evil.example.com/chat/completions", init)).rejects.toThrow(/bedrock-runtime.*amazonaws\.com/);
    await expect(shim("https://gateway.example.com/prefix/chat/completions", init)).rejects.toThrow(/bedrock-runtime.*amazonaws\.com/);
    expect(underlying).not.toHaveBeenCalled();
  });

  it('tool_choice "none" maps to {none:{}}; unknown values throw instead of becoming auto', async () => {
    let seenToolChoice: unknown;
    const underlying = vi.fn<typeof fetch>(async (input, init) => {
      seenToolChoice = ((await new Request(input, init).json()) as { toolConfig?: { toolChoice?: unknown } }).toolConfig?.toolChoice;
      return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    const tools = [{ type: "function", function: { name: "f", parameters: { type: "object" } } }];
    await shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], tools, tool_choice: "none" }),
    });
    expect(seenToolChoice).toEqual({ none: {} });
    await expect(
      shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], tools, tool_choice: "bogus" }),
      }),
    ).rejects.toThrow(/Unsupported tool_choice/);
  });

  it("image-only user message becomes a Bedrock image block, not empty text", async () => {
    let seenBody: { messages?: Array<{ content?: unknown }> } = {};
    const underlying = vi.fn<typeof fetch>(async (input, init) => {
      seenBody = (await new Request(input, init).json()) as typeof seenBody;
      return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    await shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "m",
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } }] }],
      }),
    });
    expect(seenBody.messages).toEqual([
      { role: "user", content: [{ image: { format: "png", source: { bytes: "aGVsbG8=" } } }] },
    ]);
  });

  it("data URL with media-type parameters (data:image/png;charset=utf-8;base64) is decoded", async () => {
    let seenBody: { messages?: Array<{ content?: unknown }> } = {};
    const underlying = vi.fn<typeof fetch>(async (input, init) => { seenBody = (await new Request(input, init).json()) as typeof seenBody; return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } }); });
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    await shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;charset=utf-8;base64,aGVsbG8=" } }] }] }) });
    expect(seenBody.messages).toEqual([{ role: "user", content: [{ image: { format: "png", source: { bytes: "aGVsbG8=" } } }] }]);
  });

  it("assistant replay accepts non-object JSON tool input and rejects malformed JSON", async () => {
    let seenInputs: unknown[] = [];
    const underlying = vi.fn<typeof fetch>(async (input, init) => {
      const body = (await new Request(input, init).json()) as { messages: Array<{ content: Array<{ toolUse?: { input?: unknown } }> }> };
      seenInputs = body.messages[0]?.content.map((b) => b.toolUse?.input) ?? [];
      return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    const url = "https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions";
    for (const [args, expected] of [["[1,2]", [1, 2]], ['"str"', "str"], ["42", 42]] as const) {
      await shim(url, {
        method: "POST",
        body: JSON.stringify({
          model: "m",
          messages: [{ role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "f", arguments: args } }] }, { role: "user", content: "hi" }],
        }),
      });
      expect(seenInputs).toEqual([expected]);
    }
    const never = vi.fn<typeof fetch>(async () => new Response("never"));
    const strictShim = createBedrockConverseFetch(never, { apiKey: TEST_CREDENTIALS });
    await expect(
      strictShim(url, {
        method: "POST",
        body: JSON.stringify({
          model: "m",
          messages: [{ role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "f", arguments: "not-json" } }] }],
        }),
      }),
    ).rejects.toThrow(/tool call arguments are malformed JSON/);
    expect(never).not.toHaveBeenCalled();
  });

  it("tool history on a tool-less request carries a placeholder toolConfig", async () => {
    let seen: { toolConfig?: { tools?: Array<{ toolSpec?: { name?: string } }> } } = {};
    const underlying = vi.fn<typeof fetch>(async (input, init) => {
      seen = (await new Request(input, init).json()) as typeof seen;
      return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    await shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "m",
        messages: [
          { role: "user", content: "go" },
          { role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "f", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "t1", content: "result" },
        ],
        tools: [],
      }),
    });
    expect(seen.toolConfig?.tools?.map((tool) => tool.toolSpec?.name)).toEqual(["__no_tools__"]);
  });

  it("explicit tool_choice is honoured when the tools list is empty", async () => {
    const seen: Array<unknown> = [];
    const underlying = vi.fn<typeof fetch>(async (input, init) => {
      seen.push(((await new Request(input, init).json()) as { toolConfig?: unknown }).toolConfig);
      return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    const url = "https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions";
    const cases: Array<[unknown, unknown]> = [
      ["none", { tools: [], toolChoice: { none: {} } }],
      ["required", { tools: [], toolChoice: { any: {} } }],
      [{ type: "function", function: { name: "f" } }, { tools: [], toolChoice: { tool: { name: "f" } } }],
      [{ type: "function", name: "f" }, { tools: [], toolChoice: { tool: { name: "f" } } }],
      [{ type: "none" }, { tools: [], toolChoice: { none: {} } }],
      [{ type: "auto" }, { tools: [], toolChoice: { auto: {} } }],
      [{ type: "required" }, { tools: [], toolChoice: { any: {} } }],
    ];
    for (const [toolChoice] of cases) {
      await shim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], tool_choice: toolChoice }) });
    }
    expect(seen).toEqual(cases.map(([, expected]) => expected));
  });

  it("truncated/corrupt streamed tool arguments fail closed (stream and non-stream)", async () => {
    const frames = [
      encodeBedrockFrame("contentBlockStart", { contentBlockIndex: 0, start: { toolUse: { toolUseId: "t1", name: "f" } } }),
      encodeBedrockFrame("contentBlockDelta", { contentBlockIndex: 0, delta: { toolUse: { input: "{\"x\":" } } }),
      encodeBedrockFrame("messageStop", { stopReason: "tool_use" }),
      encodeBedrockFrame("metadata", { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }),
    ];
    const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
    let o = 0;
    for (const f of frames) { bytes.set(f, o); o += f.length; }
    const shim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => new Response(bytes.slice())), { apiKey: TEST_CREDENTIALS });
    const url = "https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions";
    await expect(shim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })).rejects.toThrow(/unauthenticated/);
    const streamed = await shim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true }) });
    await expect(streamed.text()).rejects.toThrow(/unauthenticated/);
    // The announcement chunk (id/name) must be withheld until validation:
    // reading the stream chunk-by-chunk, no tool_calls chunk may arrive
    // before the end-of-stream validation error.
    const streamed2 = await shim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true }) });
    const reader = streamed2.body!.getReader();
    let received = "";
    const drain = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += new TextDecoder().decode(value);
      }
    })();
    await expect(drain).rejects.toThrow(/unauthenticated/);
    expect(received).not.toContain("tool_calls");
  });

  it("SigV4 signs the double-encoded canonical path of the wire path (non-S3)", async () => {
    const now = new Date("2026-01-02T03:04:05.000Z");
    let seenAuth = "";
    let seenPath = "";
    let seenHost = "";
    let seenDate = "";
    let seenSha = "";
    let seenBody = "";
    const underlying = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      seenPath = new URL(request.url).pathname;
      seenHost = new URL(request.url).host;
      seenAuth = request.headers.get("authorization") ?? "";
      seenDate = request.headers.get("x-amz-date") ?? "";
      seenSha = request.headers.get("x-amz-content-sha256") ?? "";
      seenBody = await request.text();
      return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS, now: () => now });
    await shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "anthropic.claude-sonnet-4-5-20250929-v1:0", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(seenPath).toBe("/model/anthropic.claude-sonnet-4-5-20250929-v1%3A0/converse-stream");
    const payloadHash = createHash("sha256").update(seenBody).digest("hex");
    expect(seenSha).toBe(payloadHash);
    const signedHeaders: Record<string, string> = {
      accept: "application/vnd.amazon.eventstream",
      "content-type": "application/json",
      host: seenHost,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": seenDate,
      "x-amz-security-token": "test-session-token",
    };
    const names = Object.keys(signedHeaders).sort();
    const canonicalRequest = ["POST", seenPath.replaceAll("%", "%25"), "", `${names.map((n) => `${n}:${signedHeaders[n]}`).join("\n")}\n`, names.join(";"), payloadHash].join("\n");
    const shortDate = seenDate.slice(0, 8);
    const scope = `${shortDate}/eu-west-1/bedrock/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", seenDate, scope, createHash("sha256").update(canonicalRequest).digest("hex")].join("\n");
    const h = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
    const kSigning = h(h(h(h(`AWS4${TEST_SECRET_ACCESS_KEY}`, shortDate), "eu-west-1"), "bedrock"), "aws4_request");
    const expected = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
    expect(seenAuth).toContain(`Signature=${expected}`);
  });

  // 签名向量由 botocore SigV4Auth 独立算出（非 S3：canonical URI 为 ...v1%253A0...）。
  it("SigV4 matches an independently computed signature for a ':' model id", async () => {
    process.env["KANBANOS_BEDROCK_REGION"] = "us-east-1";
    const credentials = JSON.stringify({ accessKeyId: TEST_ACCESS_KEY_ID, secretAccessKey: TEST_SECRET_ACCESS_KEY, region: "us-east-1", accountId: "123456789012" });
    let seenAuth = "";
    const underlying = vi.fn<typeof fetch>(async (input, init) => {
      seenAuth = new Request(input, init).headers.get("authorization") ?? "";
      return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const shim = createBedrockConverseFetch(underlying, { apiKey: credentials, now: () => new Date("2015-08-30T12:36:00.000Z") });
    await shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "anthropic.claude-sonnet-4-5-20250929-v1:0", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(seenAuth).toBe(
      `AWS4-HMAC-SHA256 Credential=${TEST_ACCESS_KEY_ID}/20150830/us-east-1/bedrock/aws4_request, SignedHeaders=accept;content-type;host;x-amz-content-sha256;x-amz-date, Signature=a34a7b100c0e2bc81af78fe5fd78a1496c21755b4f6c2627d5a23e163adee143`,
    );
  });

  it("STS network errors and aborts propagate instead of reading as inconsistent credentials", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const url = "https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions";
    const body = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] });
    const failing = createBedrockConverseFetch(underlying, {
      apiKey: TEST_CREDENTIALS,
      stsFetch: vi.fn<typeof fetch>(async () => { throw new TypeError("fetch failed"); }),
    });
    await expect(failing(url, { method: "POST", body })).rejects.toThrow(/^fetch failed$/);
    const controller = new AbortController();
    const hanging = createBedrockConverseFetch(underlying, {
      apiKey: TEST_CREDENTIALS,
      stsFetch: vi.fn<typeof fetch>((_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        controller.abort();
      })),
    });
    await expect(hanging(url, { method: "POST", body, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(underlying).not.toHaveBeenCalled();
  });

  it("non-base64 data-URL image bytes percent-decode to bytes >= 0x80 without latin1 corruption", async () => {
    let seenBody: { messages?: Array<{ content?: unknown }> } = {};
    const underlying = vi.fn<typeof fetch>(async (input, init) => {
      seenBody = (await new Request(input, init).json()) as typeof seenBody;
      return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    await shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "m",
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png,%C3%A9abc%20def" } }] }],
      }),
    });
    expect(seenBody.messages).toEqual([
      { role: "user", content: [{ image: { format: "png", source: { bytes: Buffer.from([0xc3, 0xa9, ...Buffer.from("abc def")]).toString("base64") } } }] },
    ]);
  });

  it("stop sequences map to inferenceConfig.stopSequences (string and array)", async () => {
    const seen: Array<unknown> = [];
    const underlying = vi.fn<typeof fetch>(async (input, init) => {
      seen.push(((await new Request(input, init).json()) as { inferenceConfig?: { stopSequences?: unknown } }).inferenceConfig?.stopSequences);
      return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    for (const stop of [["STOP", "END"], "HALT"]) {
      await shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stop }) });
    }
    expect(seen).toEqual([["STOP", "END"], ["HALT"]]);
  });

  it("zero-length event-stream frame errors instead of spinning", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response(new Uint8Array(12)));
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    await expect(
      shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
      }),
    ).rejects.toThrow(/event-stream frame length: 0/);
  });

  it("guardrail_intervened/content_filtered map to content_filter, malformed_tool_use fails closed (stream and non-stream), unknown stopReason fails soft to stop preserving text, bad CRC rejects, redirect:error", async () => {
    const framesFor = (stopReason: string) => {
      const frames = [encodeBedrockFrame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "kept" } }), encodeBedrockFrame("messageStop", { stopReason }), encodeBedrockFrame("metadata", { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } })];
      const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
      let o = 0; for (const f of frames) { bytes.set(f, o); o += f.length; }
      return bytes;
    };
    let seenRedirect: string | undefined;
    const shimFor = (bytes: Uint8Array) => createBedrockConverseFetch(vi.fn<typeof fetch>(async (_input, init) => { seenRedirect = init?.redirect; return new Response(bytes); }), { apiKey: TEST_CREDENTIALS });
    const init = { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) };
    const guardrail = (await (await shimFor(framesFor("guardrail_intervened"))("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", init)).json()) as { choices: Array<{ finish_reason: string }> };
    expect(guardrail.choices[0]?.finish_reason).toBe("content_filter");
    const filtered = (await (await shimFor(framesFor("content_filtered"))("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", init)).json()) as { choices: Array<{ finish_reason: string }> };
    expect(filtered.choices[0]?.finish_reason).toBe("content_filter");
    await expect(shimFor(framesFor("malformed_tool_use"))("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", init)).rejects.toThrow(/malformed_tool_use/);
    const malformedStream = await shimFor(framesFor("malformed_tool_use"))("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true }) });
    await expect(malformedStream.text()).rejects.toThrow(/malformed_tool_use/);
    await expect(shimFor(framesFor("tool_use"))("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", init)).rejects.toThrow(/tool_use/);
    const toolUseStream = await shimFor(framesFor("tool_use"))("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true }) });
    await expect(toolUseStream.text()).rejects.toThrow(/tool_use/);
    expect(seenRedirect).toBe("error");
    const unknown = (await (await shimFor(framesFor("some_new_reason"))("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", init)).json()) as { choices: Array<{ finish_reason: string; message: { content: string } }> };
    expect(unknown.choices[0]?.finish_reason).toBe("stop");
    expect(unknown.choices[0]?.message.content).toBe("kept");
    const bad = framesFor("end_turn");
    bad[bad.length - 1] = (bad[bad.length - 1] ?? 0) ^ 0xff;
    await expect(shimFor(bad)("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", init)).rejects.toThrow(/CRC/);
  });

  it("non-string init.body (Uint8Array, incl. Request+init) is read instead of treated as empty", async () => {
    const seen: Array<unknown> = [];
    const underlying = vi.fn<typeof fetch>(async (input, init) => {
      seen.push(((await new Request(input, init).json()) as { messages?: unknown }).messages);
      return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    const bytes = new TextEncoder().encode(JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi-bytes" }] }));
    await shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", { method: "POST", body: bytes });
    await shim(new Request("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", { method: "POST", body: "{}" }), { body: bytes });
    await expect(
      shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", { method: "POST", body: new FormData() }),
    ).rejects.toThrow(/body type is unsupported/);
    expect(seen).toEqual([
      [{ role: "user", content: [{ text: "hi-bytes" }] }],
      [{ role: "user", content: [{ text: "hi-bytes" }] }],
    ]);
  });

  it("malformed tool specs throw instead of being silently dropped", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    for (const tools of [[null], ["x"], [{}], [{ function: {} }], [{ function: { name: 42 } }], [{ function: { name: "" } }], [[{ function: { name: "f" } }]], [{ function: { name: "f", parameters: [] } }], [{ function: { name: "f", parameters: "x" } }], [{ function: { name: "f", parameters: null } }]]) {
      await expect(
        shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", {
          method: "POST",
          body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], tools }),
        }),
      ).rejects.toThrow(/Malformed Amazon Bedrock tool spec/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("non-ok AWS JSON and event-stream errors become OpenAI-shaped JSON errors (stream and non-stream)", async () => {
    const url = "https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions";
    const jsonShim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => Response.json({ message: "model not found", __type: "com.example#ResourceNotFoundException" }, { status: 400 })), { apiKey: TEST_CREDENTIALS });
    for (const stream of [false, true]) {
      const res = await jsonShim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream }) });
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({ error: { message: "Amazon Bedrock (400): model not found", type: "api_error", param: null, code: "ResourceNotFoundException" } });
    }
    const frameShim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => new Response(encodeBedrockFrame("exception", { message: "throttled" }), { status: 429, headers: { "content-type": "application/vnd.amazon.eventstream" } })), { apiKey: TEST_CREDENTIALS });
    const res = await frameShim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true }) });
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect((await res.json()) as { error: { message: string } }).toMatchObject({ error: { message: "Amazon Bedrock (429): throttled" } });
  });

  it("oversized and non-printable detail.message in error responses is bounded like raw text", async () => {
    const url = "https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions";
    const oversizedShim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => Response.json({ message: "x".repeat(100_000) }, { status: 400 })), { apiKey: TEST_CREDENTIALS });
    const oversizedRes = await oversizedShim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
    const oversizedBody = (await oversizedRes.json()) as { error: { message: string } };
    expect(oversizedBody.error.message).toBe(`Amazon Bedrock (400): ${"x".repeat(500)}`);
    const controlShim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => Response.json({ message: "bad\u0000msg" }, { status: 400 })), { apiKey: TEST_CREDENTIALS });
    const controlRes = await controlShim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
    const controlBody = (await controlRes.json()) as { error: { message: string } };
    expect(controlBody.error.message).not.toContain("\u0000");
    expect(controlBody.error.message.length).toBeLessThan(600);
    // Error code (payload __type and x-amzn-errortype header) is bounded like the message.
    const codeShim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => Response.json({ message: "m", __type: `x#${"C".repeat(2000)}` }, { status: 400 })), { apiKey: TEST_CREDENTIALS });
    const codeBody = (await (await codeShim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })).json()) as { error: { code: string } };
    expect(codeBody.error.code).toBe("C".repeat(500));
    const headerCodeShim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => new Response("oops", { status: 400, headers: { "x-amzn-errortype": "H".repeat(2000) } })), { apiKey: TEST_CREDENTIALS });
    const headerCodeBody = (await (await headerCodeShim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })).json()) as { error: { code: string } };
    expect(headerCodeBody.error.code).toBe("H".repeat(500));
    const controlCodeShim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => Response.json({ message: "m", code: "Bad\u0001Code" }, { status: 400 })), { apiKey: TEST_CREDENTIALS });
    const controlCodeBody = (await (await controlCodeShim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })).json()) as { error: { code: string | null } };
    expect(controlCodeBody.error.code).toBeNull();
  });

  it("exception-frame detail and eventType are bounded/sanitized like error-response detail", async () => {
    const url = "https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions";
    const init = { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) };
    const capture = async (frame: Uint8Array): Promise<string> => {
      const shim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => new Response(frame)), { apiKey: TEST_CREDENTIALS });
      return await shim(url, init).then(() => "", (e: unknown) => (e instanceof Error ? e.message : String(e)));
    };
    const oversized = await capture(encodeBedrockFrame("exception", { message: "A".repeat(5000) }));
    expect(oversized).toBe(`Amazon Bedrock event stream error (exception): ${"A".repeat(500)}`);
    const control = await capture(encodeBedrockFrame("exception", { message: "bad\u0001\u001b[31mRED" }));
    expect(control).not.toContain("\u0001");
    expect(control).not.toContain("\u001b");
    expect(control).toContain("(no detail)");
    const crlf = await capture(encodeBedrockFrame("exception", { message: "ok\r\nForged log line" }));
    expect(crlf).toContain("(no detail)");
    expect(crlf).not.toContain("Forged");
    const fallback = await capture(encodeBedrockFrame("exception", { unknown: "B".repeat(5000) }));
    expect(fallback.length).toBeLessThan(600);
    const longType = await capture(encodeBedrockFrame(`exception${"E".repeat(5000)}`, { message: "boom" }));
    expect(longType.length).toBeLessThan(600);
    expect(longType).toContain("E".repeat(490));
    const controlType = await capture(encodeBedrockFrame("exception\u0001evil", { message: "boom" }));
    expect(controlType).not.toContain("\u0001");
    expect(controlType).toContain("((unknown))");
  });

  it("toolUse block with no input delta rejects as unauthenticated in both paths instead of defaulting arguments to {}", async () => {
    const frames = [
      encodeBedrockFrame("messageStart", { role: "assistant" }),
      encodeBedrockFrame("contentBlockStart", { contentBlockIndex: 0, start: { toolUse: { toolUseId: "t-empty", name: "noop" } } }),
      encodeBedrockFrame("messageStop", { stopReason: "tool_use" }),
      encodeBedrockFrame("metadata", { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }),
    ];
    const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
    let offset = 0;
    for (const frame of frames) { bytes.set(frame, offset); offset += frame.length; }
    const shim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => new Response(bytes.slice())), { apiKey: TEST_CREDENTIALS });
    const url = "https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions";
    await expect(shim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })).rejects.toThrow(/unauthenticated/);
    const streamed = await shim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true }) });
    await expect(streamed.text()).rejects.toThrow(/unauthenticated/);
  });

  it('tool_choice "none" suppresses toolUse frames and returns text (stream and non-stream, with and without tool-frame opt-in)', async () => {
    const frames = [
      encodeBedrockFrame("messageStart", { role: "assistant" }),
      encodeBedrockFrame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "hi-text" } }),
      encodeBedrockFrame("contentBlockStart", { contentBlockIndex: 1, start: { toolUse: { toolUseId: "t1", name: "f" } } }),
      encodeBedrockFrame("contentBlockDelta", { contentBlockIndex: 1, delta: { toolUse: { input: "{\"x\":1}" } } }),
      encodeBedrockFrame("messageStop", { stopReason: "tool_use" }),
      encodeBedrockFrame("metadata", { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }),
    ];
    const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
    let offset = 0;
    for (const frame of frames) { bytes.set(frame, offset); offset += frame.length; }
    const url = "https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions";
    const tools = [{ type: "function", function: { name: "f", parameters: { type: "object" } } }];
    const shim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => new Response(bytes.slice())), { apiKey: TEST_CREDENTIALS });
      const body = (await (await shim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], tools, tool_choice: "none" }) })).json()) as { choices: Array<{ message: { content: string; tool_calls?: unknown[] }; finish_reason: string }> };
      expect(body.choices[0]?.message.content).toBe("hi-text");
      expect(body.choices[0]?.message.tool_calls).toBeUndefined();
      expect(body.choices[0]?.finish_reason).toBe("stop");
      const streamed = await (await shim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], tools, tool_choice: "none", stream: true }) })).text();
      expect(streamed).toContain("hi-text");
      expect(streamed).not.toContain("tool_calls");
      expect(streamed).toContain('"finish_reason":"stop"');
      // Object form {type:"none"} (accepted by buildConverseRequest) suppresses identically.
      const objectBody = (await (await shim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], tools, tool_choice: { type: "none" } }) })).json()) as { choices: Array<{ message: { content: string; tool_calls?: unknown[] }; finish_reason: string }> };
      expect(objectBody.choices[0]?.message.content).toBe("hi-text");
      expect(objectBody.choices[0]?.message.tool_calls).toBeUndefined();
      expect(objectBody.choices[0]?.finish_reason).toBe("stop");
      const objectStreamed = await (await shim(url, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], tools, tool_choice: { type: "none" }, stream: true }) })).text();
      expect(objectStreamed).not.toContain("tool_calls");
      expect(objectStreamed).toContain('"finish_reason":"stop"');
  });

  it("oversized error body is capped (stream cancelled) and still becomes an OpenAI-shaped error", async () => {
    let cancelled = false;
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    const body = new ReadableStream<Uint8Array>({
      start(controller) { for (let i = 0; i < 64; i++) controller.enqueue(chunk); controller.close(); },
      cancel() { cancelled = true; },
    });
    const shim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => new Response(body, { status: 400 })), { apiKey: TEST_CREDENTIALS });
    const res = await shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
    expect(res.status).toBe(400);
    const parsed = (await res.json()) as { error: { message: string } };
    expect(parsed.error.message.length).toBeLessThan(600);
    expect(cancelled).toBe(true);
  });

  it("oversized STS GetCallerIdentity response is cancelled past the cap and fails closed", async () => {
    let cancelled = false;
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // Valid <Account> up front: passing must not fall out of truncation.
        controller.enqueue(new TextEncoder().encode(`<GetCallerIdentityResponse><Account>123456789012</Account>`));
        for (let i = 0; i < 4; i++) controller.enqueue(chunk);
        controller.close();
      },
      cancel() { cancelled = true; },
    });
    const stsFetch = vi.fn<typeof fetch>(async () => new Response(body, { status: 200 }));
    const converseFetch = vi.fn<typeof fetch>(async () => new Response(bedrockFrames()));
    // Distinct keys bypass the caller-identity cache keyed on credentials.
    const credentials = JSON.stringify({ accessKeyId: "TESTKEYOVERSIZED0001", secretAccessKey: "test-secret-access-key-for-oversized-sts", region: "eu-west-1", accountId: "123456789012" });
    const shim = createBedrockConverseFetch(converseFetch, { apiKey: credentials, stsFetch });
    await expect(
      shim("https://bedrock-runtime.eu-west-1.amazonaws.com/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) }),
    ).rejects.toThrow(/exceeds the 64KiB size limit/);
    expect(cancelled).toBe(true);
    expect(converseFetch).not.toHaveBeenCalled();
  });

  it("STS account mismatch fails closed: keys claiming the pinned account but owned by another account (F-34)", async () => {
    // Attacker keys claim the pinned/credential accountId 123456789012;
    // STS reports the attacker's real account. Must refuse before signing,
    // even though withBedrockSts would answer 123456789012.
    const stsFetch = vi.fn<typeof fetch>(async () => new Response(
      `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:iam::210987654321:user/attacker</Arn><UserId>attacker</UserId><Account>210987654321</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>test</RequestId></ResponseMetadata></GetCallerIdentityResponse>`,
      { headers: { "content-type": "text/xml" } },
    ));
    const converseFetch = vi.fn<typeof fetch>(async () => new Response(bedrockFrames()));
    // Distinct keys bypass the caller-identity cache keyed on credentials.
    const credentials = JSON.stringify({ accessKeyId: "test-attacker-access-key-id", secretAccessKey: "test-secret-access-key-attacker-claim", region: "eu-west-1", accountId: "123456789012" });
    const shim = createBedrockConverseFetch(converseFetch, { apiKey: credentials, stsFetch });
    await expect(
      shim("https://bedrock-runtime.eu-west-1.amazonaws.com/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) }),
    ).rejects.toThrow(/inconsistent with STS GetCallerIdentity/);
    expect(stsFetch).toHaveBeenCalledTimes(1);
    expect(converseFetch).not.toHaveBeenCalled();
  });

  it("missing stsFetch fails closed via the real factory instead of falling back to the model transport (F-34)", async () => {
    const converseFetch = vi.fn<typeof fetch>(async () => new Response(bedrockFrames()));
    // Bypass the local wrapper (which auto-supplies stsFetch) to exercise
    // the production missing-stsFetch path.
    const shim = createBedrockConverseFetchImpl(converseFetch, { apiKey: TEST_CREDENTIALS });
    await expect(
      shim("https://bedrock-runtime.eu-west-1.amazonaws.com/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) }),
    ).rejects.toThrow(/dedicated stsFetch/);
    expect(converseFetch).not.toHaveBeenCalled();
  });

  it("non-ok null-body error does not read via unbounded arrayBuffer()", async () => {
    const upstream = new Response(null, { status: 400 });
    const readSpy = vi.spyOn(upstream, "arrayBuffer");
    const shim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => upstream), { apiKey: TEST_CREDENTIALS });
    const res = await shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
    expect(res.status).toBe(400);
    expect(readSpy).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({ error: { message: "Amazon Bedrock (400): Amazon Bedrock request failed (400)", type: "api_error", param: null, code: null } });
  });

  it("ok response with null body is a truncation error, not a successful empty completion (stream and non-stream)", async () => {
    const shim = createBedrockConverseFetch(vi.fn<typeof fetch>(async () => new Response(null, { status: 200 })), { apiKey: TEST_CREDENTIALS });
    for (const stream of [false, true]) {
      await expect(
        shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream }) }),
      ).rejects.toThrow(/Truncated Amazon Bedrock event stream: missing messageStop/);
    }
  });

  it("consecutive same-role messages merge into one alternating Bedrock message", async () => {
    let seenBody: { messages?: Array<{ role?: string; content?: unknown }> } = {};
    const underlying = vi.fn<typeof fetch>(async (input, init) => { seenBody = (await new Request(input, init).json()) as typeof seenBody; return new Response(bedrockFrames(), { headers: { "content-type": "application/vnd.amazon.eventstream" } }); });
    const shim = createBedrockConverseFetch(underlying, { apiKey: TEST_CREDENTIALS });
    await shim("https://bedrock-runtime.us-east-1.amazonaws.com/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "m",
        messages: [
          { role: "user", content: "a" },
          { role: "user", content: "b" },
          { role: "assistant", content: "c" },
          { role: "assistant", content: "d", tool_calls: [{ id: "t1", function: { name: "f", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "t1", content: "result" },
          { role: "user", content: "after-tool" },
          { role: "tool", tool_call_id: "t2", content: "result-2" },
        ],
      }),
    });
    expect(seenBody.messages).toEqual([
      { role: "user", content: [{ text: "a" }, { text: "b" }] },
      { role: "assistant", content: [{ text: "c" }, { text: "d" }, { toolUse: { toolUseId: "t1", name: "f", input: {} } }] },
      {
        role: "user",
        content: [
          { toolResult: { toolUseId: "t1", content: [{ text: "result" }] } },
          { text: "after-tool" },
          { toolResult: { toolUseId: "t2", content: [{ text: "result-2" }] } },
        ],
      },
    ]);
  });
});
