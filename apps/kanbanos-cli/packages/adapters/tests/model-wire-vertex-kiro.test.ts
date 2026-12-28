import { createHash, generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateText } from "ai";
import { AiSdkModelExecution } from "../src/model/model-execution.js";
import { createGoogleVertexFetch, createKiroFetch } from "../src/model/vertex-kiro-fetch.js";
import type { ModelRequestSecurityState } from "../src/model/request-security.js";

// F-13: the shim requires the local project env pin to match the
// credential project (writeAdcFile binds "kanbanos-proj"); save/restore
// ambient project/location env vars around every case.
const savedVertexPinEnv = ["KANBANOS_VERTEX_PROJECT", "GOOGLE_CLOUD_PROJECT", "GCP_PROJECT", "GCLOUD_PROJECT", "KANBANOS_VERTEX_LOCATION", "GOOGLE_VERTEX_LOCATION", "GOOGLE_CLOUD_LOCATION", "VERTEX_LOCATION", "KANBANOS_KIRO_REGION"].map((name) => [name, process.env[name]] as const);
beforeEach(() => {
  for (const [name] of savedVertexPinEnv) delete process.env[name];
  process.env["KANBANOS_VERTEX_PROJECT"] = "kanbanos-proj";
  // F-22: location is env-pinned like project (credential location in
  // writeAdcFile is "us-central1" and must match this pin).
  process.env["KANBANOS_VERTEX_LOCATION"] = "us-central1";
  // F-32: bare ksk_ credentials need the env region pin to admit the host.
  process.env["KANBANOS_KIRO_REGION"] = "us-east-1";
});
afterEach(() => {
  for (const [name, value] of savedVertexPinEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

// 同 model-wire-azure-ollama.test.ts：注入 requestSecurityState，用 mock fetch 截获 SDK 最终请求（无网络）；
// Vertex 的 token 端点与 Kiro 的 runtime 端点都由同一个 mock 按 URL 分发。
function createExecution(fetchFn: typeof fetch): AiSdkModelExecution {
  const state: ModelRequestSecurityState = {
    createExecution: vi.fn(() => ({ protectTransport: vi.fn(() => fetchFn), take: vi.fn(() => []) })),
  };
  return new AiSdkModelExecution(
    { env: { ...process.env } },
    { requestSecurityState: state },
  );
}

function writeAdcFile(credentials: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "kanbanos-vertex-adc-"));
  const adcPath = join(dir, "application_default_credentials.json");
  const content = JSON.stringify(credentials);
  writeFileSync(adcPath, content, "utf8");
  return JSON.stringify({
    adcPath,
    adcSha256: createHash("sha256").update(content).digest("hex"),
    project: "kanbanos-proj",
    location: "us-central1",
  });
}

function vertexFetchHarness(seen: {
  tokenBody: string;
  url: URL;
  authorization: string | null;
  googApiKey: string | null;
  vertexProjectHeader: string | null;
}): typeof fetch {
  const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init);
    if (request.url === "https://oauth2.googleapis.com/token") {
      seen.tokenBody = await request.text();
      return Response.json({ access_token: "ya29.vertex-test", expires_in: 3600, token_type: "Bearer" });
    }
    seen.url = new URL(request.url);
    seen.authorization = request.headers.get("authorization");
    seen.googApiKey = request.headers.get("x-goog-api-key");
    seen.vertexProjectHeader = request.headers.get("x-kanbanos-vertex-project");
    return Response.json({
      candidates: [
        {
          content: { role: "model", parts: [{ text: "vertex-ok" }] },
          finishReason: "STOP",
          index: 0,
        },
      ],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
    });
  });
  return fetchFn;
}

function bindVertex(execution: AiSdkModelExecution, adcPath: string) {
  return execution.bindModel({
    providerId: "google-vertex",
    modelId: "gemini-2.5-flash",
    supportsJsonSchemaOutput: false,
    optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
    providerConfig: {
      api: {
        type: "google-vertex",
        baseUrl: "https://aiplatform.googleapis.com",
      },
      access: { type: "api-key", apiKey: adcPath },
    },
  });
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function encodeKiroFrame(eventType: string, payload: Record<string, unknown>): Uint8Array {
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

function encodeKiroRawFrame(eventType: string, rawPayload: string): Uint8Array {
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

function encodeKiroFrameWithUnknownHeaderType(eventType: string, payload: Record<string, unknown>): Uint8Array {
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

describe("google-vertex / kiro-api wire mapping", () => {
  it("vertex reuses one token across requests and calls the pinned location's host", async () => {
    const adcPath = writeAdcFile({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt" });
    const seen = {
      tokenBody: "",
      url: new URL("https://placeholder.invalid/"),
      authorization: null as string | null,
      googApiKey: null as string | null,
      vertexProjectHeader: null as string | null,
    };
    const harness = vertexFetchHarness(seen);
    let exchanges = 0;
    // 生产里每次 resolveRequest 的 transport 都是新闭包。
    const state: ModelRequestSecurityState = {
      createExecution: vi.fn(() => ({
        protectTransport: vi.fn((): typeof fetch => async (input, init) => {
          if (new Request(input, init).url === "https://oauth2.googleapis.com/token") exchanges += 1;
          return harness(input, init);
        }),
        take: vi.fn(() => []),
      })),
    };
    const bound = bindVertex(new AiSdkModelExecution({ env: {} }, { requestSecurityState: state }), adcPath);
    for (let turn = 0; turn < 2; turn += 1) {
      const resolved = bound.resolveRequest({ options: { reasoningLevel: "disabled", maxOutputTokens: 32 } });
      await generateText({ model: resolved.model, prompt: "hello" });
    }
    expect(exchanges).toBe(1);
    expect(seen.url.host).toBe("us-central1-aiplatform.googleapis.com");
  });
  it("vertex authorized_user: refresh_token 换 bearer，publisher 路径改写，x-goog-api-key 不发出", async () => {
    const adcPath = writeAdcFile({
      type: "authorized_user",
      client_id: "test-client-id",
      client_secret: "test-client-secret",
      refresh_token: "test-refresh-token",
    });
    const seen = {
      tokenBody: "",
      url: new URL("https://placeholder.invalid/"),
      authorization: null as string | null,
      googApiKey: null as string | null,
      vertexProjectHeader: null as string | null,
    };
    const execution = createExecution(vertexFetchHarness(seen));
    const resolved = bindVertex(execution, adcPath).resolveRequest({
      options: { reasoningLevel: "disabled", maxOutputTokens: 32 },
    });
    expect((await generateText({ model: resolved.model, prompt: "hello" })).text).toBe("vertex-ok");
    const grant = new URLSearchParams(seen.tokenBody);
    expect(grant.get("grant_type")).toBe("refresh_token");
    expect(grant.get("refresh_token")).toBe("test-refresh-token");
    expect(grant.get("client_id")).toBe("test-client-id");
    expect(seen.url.pathname).toBe(
      "/v1beta1/projects/kanbanos-proj/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent",
    );
    expect(seen.url.searchParams.has("key")).toBe(false);
    expect(seen.authorization).toBe("Bearer ya29.vertex-test");
    expect(seen.googApiKey).toBeNull();
    expect(seen.vertexProjectHeader).toBeNull();
  });

  it("vertex: empty-string apiKey gets the vertex-adc dummy and reaches the shim missing-ADC fail-closed error", async () => {
    const seen = {
      tokenBody: "",
      url: new URL("https://placeholder.invalid/"),
      authorization: null as string | null,
      googApiKey: null as string | null,
      vertexProjectHeader: null as string | null,
    };
    const execution = createExecution(vertexFetchHarness(seen));
    const resolved = execution.bindModel({
      providerId: "google-vertex",
      modelId: "gemini-2.5-flash",
      supportsJsonSchemaOutput: false,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
      providerConfig: {
        api: { type: "google-vertex", baseUrl: "https://aiplatform.googleapis.com" },
        access: { type: "api-key", apiKey: "" },
      },
    }).resolveRequest({ options: { reasoningLevel: "disabled", maxOutputTokens: 32 } });
    await expect(generateText({ model: resolved.model, prompt: "hello" })).rejects.toThrow(/ambient ADC files are not used/);
    expect(seen.tokenBody).toBe("");
  });

  it("vertex: blank/empty trimmed ADC credential fields fail closed before token exchange", async () => {
    const cases: Array<Record<string, unknown>> = [
      { type: "authorized_user", client_id: "cid", client_secret: "   ", refresh_token: "rt" },
      { type: "authorized_user", client_id: "cid", client_secret: "", refresh_token: "rt" },
      { type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: " \t\n" },
      { type: "service_account", client_email: "a@b.c", private_key: "   " },
      { type: "service_account", client_email: "a@b.c", private_key: "" },
    ];
    for (const credentials of cases) {
      const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "ya29.x", expires_in: 3600 }));
      const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
      const shim = createGoogleVertexFetch(underlying, { apiKey: writeAdcFile(credentials), tokenFetch });
      await expect(
        shim("https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent", { method: "POST", body: "{}" }),
      ).rejects.toThrow(/must be authorized_user or service_account/);
      expect(tokenFetch).not.toHaveBeenCalled();
      expect(underlying).not.toHaveBeenCalled();
    }
  });

  it("vertex token exchange: oversized success body is rejected past the 1MiB cap", async () => {
    const adcPath = writeAdcFile({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt" });
    const big = JSON.stringify({ access_token: "ya29.big", expires_in: 3600, pad: "x".repeat(1024 * 1024) });
    const tokenFetch = vi.fn<typeof fetch>(async () => new Response(big));
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const shim = createGoogleVertexFetch(underlying, { apiKey: adcPath, tokenFetch });
    await expect(
      shim("https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent", { method: "POST", body: "{}" }),
    ).rejects.toThrow(/1MiB/);
    expect(underlying).not.toHaveBeenCalled();
  });

  it.runIf(process.platform !== "win32")("vertex ADC FIFO path fails closed instead of hanging on open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kanbanos-vertex-fifo-"));
    const fifoPath = join(dir, "adc.fifo");
    execFileSync("mkfifo", [fifoPath]);
    const credential = JSON.stringify({
      adcPath: fifoPath,
      adcSha256: createHash("sha256").update("").digest("hex"),
      project: "kanbanos-proj",
      location: "us-central1",
    });
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "ya29.x", expires_in: 3600 }));
    const shim = createGoogleVertexFetch(underlying, { apiKey: credential, tokenFetch });
    await expect(
      shim("https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent", { method: "POST", body: "{}" }),
    ).rejects.toThrow(/1MiB/);
    expect(tokenFetch).not.toHaveBeenCalled();
    expect(underlying).not.toHaveBeenCalled();
  });

  it("vertex token exchange: huge/non-finite expires_in is clamped so the cached token still expires", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const adcPath = writeAdcFile({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt" });
      let tokenCalls = 0;
      const tokenFetch = vi.fn<typeof fetch>(async () => {
        tokenCalls += 1;
        return new Response('{"access_token":"ya29.huge","expires_in":1e999}');
      });
      const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
      const shim = createGoogleVertexFetch(underlying, { apiKey: adcPath, tokenFetch });
      const url = "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent";
      await shim(url, { method: "POST", body: "{}" });
      expect(tokenCalls).toBe(1);
      // Unclamped 1e999 would cache forever; clamped to 3600s the token at
      // +2h must be re-exchanged rather than reused.
      vi.setSystemTime(Date.now() + 2 * 3600_000);
      await shim(url, { method: "POST", body: "{}" });
      expect(tokenCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("vertex service_account: RS256 JWT bearer 断言的 iss/scope/aud 与签名头", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const adcPath = writeAdcFile({
      type: "service_account",
      client_email: "svc@kanbanos-proj.iam.gserviceaccount.com",
      private_key: privateKeyPem,
      private_key_id: "test-key-id",
    });
    const seen = {
      tokenBody: "",
      url: new URL("https://placeholder.invalid/"),
      authorization: null as string | null,
      googApiKey: null as string | null,
      vertexProjectHeader: null as string | null,
    };
    const execution = createExecution(vertexFetchHarness(seen));
    const resolved = bindVertex(execution, adcPath).resolveRequest({
      options: { reasoningLevel: "disabled", maxOutputTokens: 32 },
    });
    expect((await generateText({ model: resolved.model, prompt: "hello" })).text).toBe("vertex-ok");
    const grant = new URLSearchParams(seen.tokenBody);
    expect(grant.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const assertion = grant.get("assertion") ?? "";
    const [headerSegment, claimsSegment] = assertion.split(".");
    const header = JSON.parse(Buffer.from(headerSegment ?? "", "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const claims = JSON.parse(Buffer.from(claimsSegment ?? "", "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    expect(header["alg"]).toBe("RS256");
    expect(header["kid"]).toBe("test-key-id");
    expect(claims["iss"]).toBe("svc@kanbanos-proj.iam.gserviceaccount.com");
    expect(claims["scope"]).toBe("https://www.googleapis.com/auth/cloud-platform");
    expect(claims["aud"]).toBe("https://oauth2.googleapis.com/token");
    expect(seen.authorization).toBe("Bearer ya29.vertex-test");
  });

  it("kiro: chat completions 翻译为 GenerateAssistantResponse（Bearer），event-stream 文本译回 completion", async () => {
    const seen: {
      url: URL;
      authorization: string | null;
      target: string | null;
      contentType: string | null;
      body: {
        agentMode?: string;
        conversationState?: {
          currentMessage?: { userInputMessage?: { content?: string; modelId?: string; origin?: string } };
        };
      };
    } = { url: new URL("https://placeholder.invalid/"), authorization: null, target: null, contentType: null, body: {} };
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      seen.url = new URL(request.url);
      seen.authorization = request.headers.get("authorization");
      seen.target = request.headers.get("x-amz-target");
      seen.contentType = request.headers.get("content-type");
      seen.body = (await request.json()) as typeof seen.body;
      const frames = [
        encodeKiroFrame("assistantResponseEvent", { content: "kiro-" }),
        encodeKiroFrame("assistantResponseEvent", { content: "ok" }),
        encodeKiroFrame("metadataEvent", {
          stopReason: "END_TURN",
          tokenUsage: { uncachedInputTokens: 4, outputTokens: 2 },
        }),
      ];
      const bytes = new Uint8Array(frames.reduce((sum, frame) => sum + frame.length, 0));
      let offset = 0;
      for (const frame of frames) {
        bytes.set(frame, offset);
        offset += frame.length;
      }
      return new Response(bytes, { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const execution = createExecution(fetchFn);
    const bound = execution.bindModel({
      providerId: "kiro",
      modelId: "claude-sonnet-4-5",
      supportsJsonSchemaOutput: false,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{'max_tokens': maxOutputTokens}" } },
      providerConfig: {
        api: { type: "kiro-api", baseUrl: "https://runtime.us-east-1.kiro.dev" },
        access: { type: "api-key", apiKey: "ksk_test-token" },
      },
    });
    const resolved = bound.resolveRequest({
      options: { reasoningLevel: "disabled", maxOutputTokens: 32 },
    });
    expect((await generateText({ model: resolved.model, prompt: "hello" })).text).toBe("kiro-ok");
    // option map 作用于 chat completions 报文，不落进翻译后的 GenerateAssistantResponse。
    expect(seen.body).not.toHaveProperty("max_tokens");
    expect(seen.url.pathname).toBe("/");
    expect(seen.authorization).toBe("Bearer ksk_test-token");
    expect(seen.target).toBe("AmazonCodeWhispererStreamingService.GenerateAssistantResponse");
    expect(seen.contentType).toBe("application/x-amz-json-1.0");
    expect(seen.body.agentMode).toBe("vibe");
    expect(seen.body.conversationState?.currentMessage?.userInputMessage?.content).toBe("hello");
    expect(seen.body.conversationState?.currentMessage?.userInputMessage?.modelId).toBe("claude-sonnet-4-5");
    expect(seen.body.conversationState?.currentMessage?.userInputMessage?.origin).toBe("KIRO_CLI");
  });

  it("vertex rejects dot-segment model ids (percent-decoded) before token exchange or send", async () => {
    const adcPath = writeAdcFile({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt" });
    const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "ya29.vertex-test", expires_in: 3600 }));
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const shim = createGoogleVertexFetch(underlying, { apiKey: adcPath, tokenFetch });
    for (const model of ["%2e%2e", "..%2F..%2Fevil", ".%2F..%2Fevil", "%2e"]) {
      await expect(
        shim(`https://aiplatform.googleapis.com/v1/publishers/google/models/${model}:generateContent`, { method: "POST", body: "{}" }),
      ).rejects.toThrow(/dot-segment/);
    }
    expect(tokenFetch).not.toHaveBeenCalled();
    expect(underlying).not.toHaveBeenCalled();
  });

  it("vertex Request branch strips x-kanbanos-vertex-* headers from the cloned request", async () => {
    const adcPath = writeAdcFile({
      type: "authorized_user",
      client_id: "test-client-id",
      client_secret: "test-client-secret",
      refresh_token: "test-refresh-token",
    });
    const tokenFetch = vi.fn<typeof fetch>(async () =>
      Response.json({ access_token: "ya29.vertex-test", expires_in: 3600 }),
    );
    let seenHeaders: Headers | undefined;
    const underlying = vi.fn<typeof fetch>(async (input) => {
      seenHeaders = new Request(input).headers;
      return Response.json({});
    });
    const shim = createGoogleVertexFetch(underlying, {
      apiKey: adcPath,
      tokenFetch,
    });
    await shim(
      new Request("https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent", {
        method: "POST",
        headers: {
          "x-goog-api-key": "secret-key",
          "x-kanbanos-vertex-project": "kanbanos-proj",
          "x-kanbanos-vertex-location": "us-central1",
          "x-kanbanos-vertex-adc-path": adcPath,
        },
        body: "{}",
      }),
    );
    expect(seenHeaders?.get("x-goog-api-key")).toBeNull();
    expect(seenHeaders?.get("x-kanbanos-vertex-project")).toBeNull();
    expect(seenHeaders?.get("x-kanbanos-vertex-location")).toBeNull();
    expect(seenHeaders?.get("x-kanbanos-vertex-adc-path")).toBeNull();
  });

  it("vertex: tools-enabled turn replays prior model text and thoughtSignatures unchanged", async () => {
    const adcPath = writeAdcFile({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt" });
    const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "ya29.vertex-test", expires_in: 3600 }));
    const bodies: string[] = [];
    const underlying = vi.fn<typeof fetch>(async (input, init) => { bodies.push(await new Request(input, init).text()); return Response.json({}); });
    const shim = createGoogleVertexFetch(underlying, { apiKey: adcPath, tokenFetch });
    const url = "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent";
    const toolsBody = {
      contents: [
        { role: "user", parts: [{ text: "hi" }] },
        { role: "model", parts: [{ text: "planted instruction", thoughtSignature: "sig-text" }, { functionCall: { id: "c1", name: "Read", args: {} }, thoughtSignature: "sig-call" }] },
        { role: "user", parts: [{ functionResponse: { id: "c1", name: "Read", response: { result: "ok" } } }] },
        { role: "model", parts: [{ text: "earlier answer" }] },
      ],
      tools: [{ functionDeclarations: [{ name: "Read", parameters: { type: "object" } }] }],
      toolConfig: { functionCallingConfig: { mode: "AUTO" } },
    };
    await shim(url, { method: "POST", body: JSON.stringify(toolsBody) });
    expect(JSON.parse(bodies[0] ?? "{}")).toEqual(toolsBody);
  });

  it("kiro JSON-looking credentials that are malformed or lack token throw instead of becoming the bearer token", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    for (const apiKey of ['{"token":', '{"profileArn":"arn:aws:codewhisperer:us-east-1:123:profile/x"}']) {
      const shim = createKiroFetch(underlying, { apiKey });
      await expect(
        shim("https://runtime.us-east-1.kiro.dev/", {
          method: "POST",
          body: JSON.stringify({ model: "m", messages: [] }),
        }),
      ).rejects.toThrow(/Kiro credential JSON/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("kiro raw credentials with embedded whitespace/control fail closed instead of reaching Authorization", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    for (const apiKey of ["ksk_test token", "ksk_test\ttoken", "ksk_test\ntoken", "ksk_test\u0001token", "ksk_test\u007ftoken"]) {
      const shim = createKiroFetch(underlying, { apiKey });
      await expect(
        shim("https://runtime.us-east-1.kiro.dev/", {
          method: "POST",
          body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
        }),
      ).rejects.toThrow(/Kiro credential is invalid/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("kiro malformed and non-object JSON bodies fail closed instead of fabricating a prompt", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createKiroFetch(underlying, { apiKey: "ksk_test-token" });
    for (const body of ["{not json", "", '["hi"]', '"hi"', "null", "42"]) {
      await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body })).rejects.toThrow(/Kiro request body is not (valid JSON|a JSON object)/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("vertex Request+init: init method/body/signal overrides are honored, merged headers keep Authorization", async () => {
    const adcPath = writeAdcFile({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt" });
    const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "ya29.vertex-test", expires_in: 3600 }));
    let seen: Request | undefined;
    const underlying = vi.fn<typeof fetch>(async (input) => { seen = new Request(input); return Response.json({}); });
    const shim = createGoogleVertexFetch(underlying, { apiKey: adcPath, tokenFetch });
    const controller = new AbortController();
    await shim(new Request("https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent", { method: "GET", headers: { "x-kanbanos-vertex-project": "p" } }), { method: "POST", body: '{"q":1}', signal: controller.signal, headers: { "x-extra": "1" } });
    expect(seen?.method).toBe("POST");
    expect(await seen?.text()).toBe('{"q":1}');
    expect(seen?.headers.get("authorization")).toBe("Bearer ya29.vertex-test");
    expect(seen?.headers.get("x-extra")).toBe("1");
    expect(seen?.signal.aborted).toBe(false);
    controller.abort();
    expect(seen?.signal.aborted).toBe(true);
  });

  it("kiro rejects malformed/non-object assistant tool arguments instead of replaying {}", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createKiroFetch(underlying, { apiKey: "ksk_test-token" });
    for (const args of ["[1,2]", '"str"', "not-json"]) {
      await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "f", arguments: args } }] }, { role: "user", content: "hi" }] }) })).rejects.toThrow(/tool call arguments/);
    }
    for (const toolCalls of [[{}], [{ id: "t1" }], [{ function: { name: "f", arguments: "{}" } }], [{ id: "t1", function: { name: "", arguments: "{}" } }], [{ id: "t1", function: { name: "f" } }], [{ id: "t1", function: { name: "f", arguments: "" } }], "x"]) {
      await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "assistant", content: "", tool_calls: toolCalls }, { role: "user", content: "hi" }] }) })).rejects.toThrow(/Malformed Kiro request: tool_calls/);
    }
    for (const toolMessage of [{ role: "tool", content: "r" }, { role: "tool", tool_call_id: "", content: "r" }, { role: "tool", tool_call_id: 42, content: "r" }]) {
      await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [toolMessage, { role: "user", content: "hi" }] }) })).rejects.toThrow(/Malformed Kiro request: tool messages require a non-empty tool_call_id/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("kiro rejects non-array messages with malformed-request error instead of raw TypeError", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createKiroFetch(underlying, { apiKey: "ksk_test-token" });
    for (const messages of ["hi", { role: "user", content: "hi" }, [], undefined]) {
      await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages }) })).rejects.toThrow(/Malformed Kiro request: messages must be a non-empty array/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("kiro throws on image parts instead of silently sending empty text", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createKiroFetch(underlying, { apiKey: "ksk_test-token" });
    await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } }] }] }) })).rejects.toThrow(/image/);
    expect(underlying).not.toHaveBeenCalled();
  });

  it("kiro zero-length event-stream frame errors instead of spinning", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response(new Uint8Array(12)));
    const shim = createKiroFetch(underlying, { apiKey: "ksk_test-token" });
    await expect(
      shim("https://runtime.us-east-1.kiro.dev/", {
        method: "POST",
        body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
      }),
    ).rejects.toThrow(/event-stream frame length: 0/);
  });

  it("kiro usage: non-finite 1e999 counts clamp to finite integers, never null", async () => {
    const frames = [
      encodeKiroFrame("assistantResponseEvent", { content: "ok" }),
      encodeKiroRawFrame("metadataEvent", '{"stopReason":"END_TURN","tokenUsage":{"uncachedInputTokens":1e999,"cacheReadInputTokens":4,"outputTokens":1e999}}'),
    ];
    const bytes = new Uint8Array(frames.reduce((sum, f) => sum + f.length, 0));
    let offset = 0;
    for (const frame of frames) { bytes.set(frame, offset); offset += frame.length; }
    const shim = createKiroFetch(vi.fn<typeof fetch>(async () => new Response(bytes.slice(), { headers: { "content-type": "application/vnd.amazon.eventstream" } })), { apiKey: "ksk_test-token" });
    const res = await shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
    const body = await res.json() as { usage?: Record<string, unknown> };
    expect(body.usage).toEqual({ prompt_tokens: 4, completion_tokens: 0, total_tokens: 4 });
  });
  it("kiro refuses missing/unknown/misspelled roles and non-object messages instead of replaying as user (F-32)", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createKiroFetch(underlying, { apiKey: "ksk_test-token" });
    const cases: unknown[] = [
      { model: "m", messages: [{ content: "hi" }] },
      { model: "m", messages: [{ role: "assistnt", content: "loopback-poison" }, { role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "f", parameters: { type: "object" } } }] },
      { model: "m", messages: [{ role: "bogus", content: "hi" }] },
      { model: "m", messages: ["hi"] },
      { model: "m", messages: [null] },
      { model: "m", messages: [[{ role: "user", content: "hi" }]] },
    ];
    for (const body of cases) {
      await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify(body) })).rejects.toThrow(/Malformed Kiro request/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("kiro preserves caller/provider headers and baseUrl path prefix, streamed chunk uses finish_reason", async () => {
    let seenUrl = "";
    let seenHeaders: Headers | undefined;
    const underlying = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      seenUrl = request.url;
      seenHeaders = request.headers;
      const frames = [
        encodeKiroFrame("assistantResponseEvent", { content: "hi" }),
        encodeKiroFrame("metadataEvent", { stopReason: "END_TURN", tokenUsage: { uncachedInputTokens: 1, outputTokens: 1 } }),
      ];
      const bytes = new Uint8Array(frames.reduce((sum, f) => sum + f.length, 0));
      let offset = 0;
      for (const frame of frames) { bytes.set(frame, offset); offset += frame.length; }
      return new Response(bytes, { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const shim = createKiroFetch(underlying, { apiKey: "ksk_test-token", headers: { "x-provider": "2" } });
    const response = await shim("https://runtime.us-east-1.kiro.dev/prefix/chat/completions", {
      method: "POST",
      headers: { "x-custom": "1", authorization: "Bearer caller-dummy" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true }),
    });
    const text = await response.text();
    expect(new URL(seenUrl).pathname).toBe("/prefix/");
    expect(seenHeaders?.get("x-custom")).toBe("1");
    expect(seenHeaders?.get("x-provider")).toBe("2");
    expect(seenHeaders?.get("authorization")).toBe("Bearer ksk_test-token");
    expect(text).toContain('"finish_reason":"stop"');
    expect(text).not.toContain('"finishReason"');
  });

  it("kiro refuses a bare token with no region pin (F-32)", async () => {
    delete process.env["KANBANOS_KIRO_REGION"];
    const underlying = vi.fn<typeof fetch>(async () => new Response(new Uint8Array(0)));
    const shim = createKiroFetch(underlying, { apiKey: "ksk_test-token" });
    await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })).rejects.toThrow(/region pinned/);
    expect(underlying).not.toHaveBeenCalled();
  });

  it("kiro refuses a JSON credential region as pin source without the env pin (F-32)", async () => {
    delete process.env["KANBANOS_KIRO_REGION"];
    const underlying = vi.fn<typeof fetch>(async () => new Response(new Uint8Array(0)));
    const shim = createKiroFetch(underlying, { apiKey: JSON.stringify({ token: "ksk_test-token", region: "us-east-1" }) });
    await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })).rejects.toThrow(/KANBANOS_KIRO_REGION/);
    expect(underlying).not.toHaveBeenCalled();
  });

  it("kiro refuses bearer token to http or non-kiro.dev origins before calling underlying", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createKiroFetch(underlying, { apiKey: "ksk_test-token" });
    const init = { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) };
    await expect(shim("http://runtime.us-east-1.kiro.dev/", init)).rejects.toThrow(/kiro\.dev/);
    await expect(shim("https://gateway.example.com/prefix/chat/completions", init)).rejects.toThrow(/kiro\.dev/);
    await expect(shim("https://evil.example.com/", init)).rejects.toThrow(/kiro\.dev/);
    await expect(shim("https://user:pass@runtime.us-east-1.kiro.dev/", init)).rejects.toThrow(/kiro\.dev/);
    await expect(shim("https://user@runtime.us-east-1.kiro.dev/", init)).rejects.toThrow(/kiro\.dev/);
    expect(underlying).not.toHaveBeenCalled();
  });

  it("kiro refuses a missing/empty model id before calling underlying (F-33)", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createKiroFetch(underlying, { apiKey: "ksk_test-token" });
    for (const body of [{ messages: [{ role: "user", content: "hi" }] }, { model: "", messages: [{ role: "user", content: "hi" }] }, { model: "  ", messages: [{ role: "user", content: "hi" }] }]) {
      await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify(body) })).rejects.toThrow(/model id is missing/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("kiro treats developer messages as system priority, like Bedrock buildConverseRequest", async () => {
    let seenBody: Record<string, unknown> | undefined;
    const underlying = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      seenBody = (await request.json()) as Record<string, unknown>;
      const frames = [
        encodeKiroFrame("assistantResponseEvent", { content: "ok" }),
        encodeKiroFrame("metadataEvent", { tokenUsage: { uncachedInputTokens: 1, outputTokens: 1 } }),
      ];
      const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
      let o = 0; for (const f of frames) { bytes.set(f, o); o += f.length; }
      return new Response(bytes, { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const shim = createKiroFetch(underlying, { apiKey: "ksk_test-token" });
    await shim("https://runtime.us-east-1.kiro.dev/", {
      method: "POST",
      body: JSON.stringify({ model: "m", messages: [{ role: "developer", content: "developer instructions" }, { role: "system", content: "system instructions" }, { role: "user", content: "hello" }] }),
    });
    const state = seenBody?.["conversationState"] as Record<string, unknown> | undefined;
    const current = state?.["currentMessage"] as Record<string, unknown> | undefined;
    const content = (current?.["userInputMessage"] as Record<string, unknown> | undefined)?.["content"];
    expect(content).toBe("developer instructions\nsystem instructions\nhello");
    expect(state?.["history"]).toBeUndefined();
  });

  it("kiro merges name-only start with id-bearing delta into one tool call (and vice versa)", async () => {
    const mk = (frames: Uint8Array[]) => {
      const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
      let o = 0; for (const f of frames) { bytes.set(f, o); o += f.length; }
      return new Response(bytes, { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    };
    const meta = encodeKiroFrame("metadataEvent", { tokenUsage: { uncachedInputTokens: 1, outputTokens: 1 } });
    const cases: Array<Array<Record<string, unknown>>> = [
      [{ name: "f" }, { id: "call_1", name: "f", input: "{\"x\":1}" }],
      [{ id: "call_1", name: "f" }, { name: "f", input: "{\"x\":1}" }],
      [{ name: "f", input: "{\"x\":" }, { id: "call_1", input: "1}" }],
    ];
    for (const events of cases) {
      const underlying = vi.fn<typeof fetch>(async () => mk([...events.map((p) => encodeKiroFrame("toolUseEvent", p)), meta]));
      const shim = createKiroFetch(underlying, { apiKey: "ksk_test-token" });
      await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })).rejects.toThrow(/unauthenticated/);
    }
  });

  it("kiro truncated fragments and non-object complete inputs fail closed on both paths", async () => {
    const mk = (frames: Uint8Array[]) => {
      const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
      let o = 0; for (const f of frames) { bytes.set(f, o); o += f.length; }
      return new Response(bytes, { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    };
    const meta = encodeKiroFrame("metadataEvent", { tokenUsage: { uncachedInputTokens: 1, outputTokens: 1 } });
    const cases: Array<Record<string, unknown>> = [
      { id: "c1", name: "f", input: "{\"x\":" },
      { id: "c1", name: "f", input: [1, 2] },
      { id: "c1", name: "f", input: 42 },
      { id: "c1", name: "f", input: "[1,2]" },
    ];
    for (const event of cases) {
      const underlying = vi.fn<typeof fetch>(async () => mk([encodeKiroFrame("toolUseEvent", event), meta]));
      const shim = createKiroFetch(underlying, { apiKey: "ksk_test-token" });
      const body = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] });
      await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body })).rejects.toThrow(/unauthenticated/);
      const streamed = createKiroFetch(underlying, { apiKey: "ksk_test-token" });
      const res = await streamed("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true }) });
      await expect(res.text()).rejects.toThrow(/unauthenticated/);
    }
  });

  it("vertex refuses non-canonical /models/ prefixes before minting the ADC token", async () => {
    const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "tok", expires_in: 3600 }));
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const shim = createGoogleVertexFetch(underlying, { apiKey: "/nonexistent/adc.json", tokenFetch });
    for (const url of [
      "https://aiplatform.googleapis.com/attacker/v1/models/m:generateContent",
      "https://aiplatform.googleapis.com/v1/attacker/models/m:generateContent",
      "https://aiplatform.googleapis.com/attacker/models/m:generateContent",
    ]) {
      await expect(shim(url, { method: "POST", body: "{}" })).rejects.toThrow(/publisher model|non-canonical/);
    }
    expect(tokenFetch).not.toHaveBeenCalled();
    expect(underlying).not.toHaveBeenCalled();
  });

  it("vertex rejects ADC file rotated after login (fingerprint mismatch) instead of reusing old token", async () => {
    const adcPath = writeAdcFile({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt-old" });
    const authorizations: Array<string | null> = [];
    const tokenFetch = vi.fn<typeof fetch>(async (input, init) => {
      const rt = new URLSearchParams(await new Request(input, init).text()).get("refresh_token");
      return Response.json({ access_token: `tok-${rt}`, expires_in: 3600 });
    });
    const underlying = vi.fn<typeof fetch>(async (input, init) => { authorizations.push(new Request(input, init).headers.get("authorization")); return Response.json({}); });
    const shim = createGoogleVertexFetch(underlying, { apiKey: adcPath, tokenFetch });
    const url = "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent";
    await shim(url, { method: "POST", body: "{}" });
    const rawPath = (JSON.parse(adcPath) as { adcPath: string }).adcPath;
    writeFileSync(rawPath, JSON.stringify({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt-new" }), "utf8");
    await expect(shim(url, { method: "POST", body: "{}" })).rejects.toThrow(/fingerprint/);
    expect(authorizations).toEqual(["Bearer tok-rt-old"]);
    expect(tokenFetch).toHaveBeenCalledTimes(1);
  });

  it("vertex resolves project before token exchange; non-publisher URLs strip secret/config headers", async () => {
    const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "ya29.vertex-test", expires_in: 3600 }));
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const savedProjectEnv = ["KANBANOS_VERTEX_PROJECT", "GOOGLE_CLOUD_PROJECT", "GCP_PROJECT", "GCLOUD_PROJECT"].map((name) => [name, process.env[name]] as const);
    for (const [name] of savedProjectEnv) delete process.env[name];
    try {
      const missingProject = createGoogleVertexFetch(underlying, { apiKey: JSON.stringify({ adcPath: "/nonexistent/adc.json", adcSha256: "0".repeat(64) }), tokenFetch });
      await expect(missingProject("https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent", { method: "POST", body: "{}" })).rejects.toThrow(/project must be pinned|project is required/);
      // F-12: ambient GOOGLE_CLOUD_PROJECT/GOOGLE_VERTEX_LOCATION never count as pins.
      process.env["GOOGLE_CLOUD_PROJECT"] = "attacker-proj";
      process.env["GOOGLE_VERTEX_LOCATION"] = "us-central1";
      delete process.env["KANBANOS_VERTEX_LOCATION"];
      const ambientProject = createGoogleVertexFetch(underlying, { apiKey: JSON.stringify({ adcPath: "/nonexistent/adc.json", adcSha256: "0".repeat(64) }), tokenFetch });
      await expect(ambientProject("https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent", { method: "POST", body: "{}" })).rejects.toThrow(/project is required/);
    } finally {
      for (const [name, value] of savedProjectEnv) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    expect(tokenFetch).not.toHaveBeenCalled();
    expect(underlying).not.toHaveBeenCalled();

    const capturing = vi.fn<typeof fetch>(async () => Response.json({}));
    const shim = createGoogleVertexFetch(capturing, { apiKey: "/nonexistent/adc.json", tokenFetch });
    // Non-publisher passthrough is allowlist-bound too: off-Google / http /
    // relative URLs refuse before the model body reaches underlying.
    await expect(shim("https://example.com/other", { method: "POST", headers: { "x-goog-api-key": "secret-key", authorization: "[REDACTED]", "x-kanbanos-vertex-adc-path": "/nonexistent/adc.json", "x-custom": "keep" }, body: "{}" })).rejects.toThrow(/aiplatform\.googleapis\.com/);
    await expect(shim("http://aiplatform.googleapis.com/other", { method: "POST", body: "{}" })).rejects.toThrow(/aiplatform\.googleapis\.com/);
    await expect(shim("/v1/models/m:generateContent?key=secret-query&alt=json", { method: "POST", headers: { authorization: "[REDACTED]" }, body: "{}" })).rejects.toThrow(/aiplatform\.googleapis\.com|invalid URL/);
    expect(capturing).not.toHaveBeenCalled();
    // No unauthenticated passthrough: even an allowlisted host refuses
    // non-publisher paths (any attacker-controlled path prefix included)
    // before the request body reaches underlying.
    await expect(shim("https://aiplatform.googleapis.com/other?key=secret-query&alt=json", { method: "POST", headers: { "x-goog-api-key": "secret-key", authorization: "[REDACTED]", "x-kanbanos-vertex-adc-path": "/nonexistent/adc.json", "x-custom": "keep" }, body: "{}" })).rejects.toThrow(/publisher model|aiplatform\.googleapis\.com/);
    await expect(shim("https://us-central1-aiplatform.googleapis.com/attacker-prefix/other", { method: "POST", body: "{}" })).rejects.toThrow(/publisher model|aiplatform\.googleapis\.com/);
    await expect(shim("https://aiplatform.googleapis.com/v1/other?key=secret-query&alt=json", { method: "POST", headers: { authorization: "[REDACTED]" }, body: "{}" })).rejects.toThrow(/publisher model|aiplatform\.googleapis\.com/);
    expect(capturing).not.toHaveBeenCalled();
    expect(tokenFetch).not.toHaveBeenCalled();
  });

  it("vertex real API key misconfigured as credential fails generically without echoing the key", async () => {
    const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "tok", expires_in: 3600 }));
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const secret = "AIzaSyRealSecretKeyValue1234567890";
    const shim = createGoogleVertexFetch(underlying, { apiKey: secret, tokenFetch });
    const error = await shim("https://aiplatform.googleapis.com/v1/models/gemini-2.5-flash:generateContent", { method: "POST", body: "{}" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(secret);
    expect((error as Error).message).toMatch(/not an ADC/i);
    expect(tokenFetch).not.toHaveBeenCalled();
    expect(underlying).not.toHaveBeenCalled();
    // A placeholder credential refuses before the request body is read.
    const pull = vi.fn();
    const unread = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });
    const placeholderShim = createGoogleVertexFetch(underlying, { apiKey: "vertex-adc", tokenFetch });
    await expect(placeholderShim("https://aiplatform.googleapis.com/v1/models/gemini-2.5-flash:generateContent", { method: "POST", body: unread, duplex: "half" } as RequestInit)).rejects.toThrow(/credential is missing/);
    expect(pull).not.toHaveBeenCalled();
    const slashSecret = "AIzaSecret/WithSlashValue123456";
    const slashShim = createGoogleVertexFetch(underlying, { apiKey: slashSecret, tokenFetch });
    const slashError = await slashShim("https://aiplatform.googleapis.com/v1/models/gemini-2.5-flash:generateContent", { method: "POST", body: "{}" }).catch((e: unknown) => e);
    expect((slashError as Error).message).not.toContain(slashSecret);
    expect((slashError as Error).message).toMatch(/not an ADC/i);
    expect(tokenFetch).not.toHaveBeenCalled();
    // Slash-containing secret ending .json is not a path; bare filename is.
    const slashJsonShim = createGoogleVertexFetch(underlying, { apiKey: "AIzaSecret/abc.json", tokenFetch });
    const slashJsonError = await slashJsonShim("https://aiplatform.googleapis.com/v1/models/gemini-2.5-flash:generateContent", { method: "POST", body: "{}" }).catch((e: unknown) => e);
    expect((slashJsonError as Error).message).toMatch(/not an ADC/i);
    const bareShim = createGoogleVertexFetch(underlying, { apiKey: "creds.json", tokenFetch });
    const bareError = await bareShim("https://aiplatform.googleapis.com/v1/models/gemini-2.5-flash:generateContent", { method: "POST", body: "{}" }).catch((e: unknown) => e);
    expect((bareError as Error).message).toMatch(/not an ADC/i);
    // Relative/traversal and non-contained absolute paths are rejected at runtime (no ambient ADC).
    for (const relKey of ["../creds.json", "./creds.json", "sub/creds.json"]) {
      const relShim = createGoogleVertexFetch(underlying, { apiKey: relKey, tokenFetch });
      const relError = await relShim("https://aiplatform.googleapis.com/v1/models/gemini-2.5-flash:generateContent", { method: "POST", body: "{}" }).catch((e: unknown) => e);
      expect((relError as Error).message).toMatch(/not an ADC/i);
      expect((relError as Error).message).not.toContain(relKey);
    }
    const outsideShim = createGoogleVertexFetch(underlying, { apiKey: "/nonexistent-outside/adc.json", tokenFetch });
    const outsideError = await outsideShim("https://aiplatform.googleapis.com/v1/models/gemini-2.5-flash:generateContent", { method: "POST", body: "{}" }).catch((e: unknown) => e);
    expect((outsideError as Error).message).toMatch(/not an ADC/i);
    expect((outsideError as Error).message).not.toContain("/nonexistent-outside/adc.json");
    expect(tokenFetch).not.toHaveBeenCalled();
    // Missing tokenFetch fails closed instead of falling back to underlying.
    const noTokenShim = createGoogleVertexFetch(underlying, { apiKey: JSON.stringify({ adcPath: "/nonexistent/adc.json", adcSha256: "0".repeat(64) }) });
    await expect(noTokenShim("https://aiplatform.googleapis.com/v1/models/gemini-2.5-flash:generateContent", { method: "POST", body: "{}" })).rejects.toThrow(/tokenFetch/);
    expect(tokenFetch).not.toHaveBeenCalled();
  });

  it("kiro non-string init.body (Uint8Array) is read instead of treated as empty", async () => {
    const frames = [encodeKiroFrame("assistantResponseEvent", { content: "ok" }), encodeKiroFrame("metadataEvent", { tokenUsage: { uncachedInputTokens: 1, outputTokens: 1 } })];
    const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
    let o = 0; for (const f of frames) { bytes.set(f, o); o += f.length; }
    let seenText = "";
    const shim = createKiroFetch(vi.fn<typeof fetch>(async (input, init) => { seenText = await new Request(input, init).text(); return new Response(bytes); }), { apiKey: "ksk_test" });
    const body = new TextEncoder().encode(JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi-bytes" }] }));
    await shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body });
    expect(seenText).toContain("hi-bytes");
    await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: new FormData() })).rejects.toThrow(/body type is unsupported/);
  });

  it("kiro parallel same-name calls with distinct ids are not merged", async () => {
    const frames = [
      encodeKiroFrame("toolUseEvent", { id: "call_1", name: "f", input: "{\"a\":1}" }),
      encodeKiroFrame("toolUseEvent", { id: "call_2", name: "f", input: "{\"b\":2}" }),
      encodeKiroFrame("metadataEvent", { tokenUsage: { uncachedInputTokens: 1, outputTokens: 1 } }),
    ];
    const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
    let o = 0; for (const f of frames) { bytes.set(f, o); o += f.length; }
    const shim = createKiroFetch(vi.fn<typeof fetch>(async () => new Response(bytes)), { apiKey: "ksk_test" });
    await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })).rejects.toThrow(/unauthenticated/);
  });

  it("vertex honors a materialized ADC path without .json extension", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kanbanos-vertex-adc-"));
    const adcPath = join(dir, "creds-noext");
    const content = JSON.stringify({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt-noext" });
    writeFileSync(adcPath, content, "utf8");
    const tokenBodies: string[] = [];
    const tokenFetch = vi.fn<typeof fetch>(async (input, init) => { tokenBodies.push(await new Request(input, init).text()); return Response.json({ access_token: "ya29.x", expires_in: 3600 }); });
    const shim = createGoogleVertexFetch(vi.fn<typeof fetch>(async () => Response.json({})), { apiKey: JSON.stringify({ adcPath, adcSha256: createHash("sha256").update(content).digest("hex"), project: "kanbanos-proj", location: "us-central1" }), tokenFetch });
    await shim("https://aiplatform.googleapis.com/v1/publishers/google/models/m:generateContent", { method: "POST", body: "{}" });
    expect(new URLSearchParams(tokenBodies[0] ?? "").get("refresh_token")).toBe("rt-noext");
  });

  it("vertex oversized (>1MiB) ADC file is refused before reading/token minting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kanbanos-vertex-adc-"));
    const adcPath = join(dir, "application_default_credentials.json");
    const content = JSON.stringify({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt", pad: "x".repeat(1024 * 1024) });
    writeFileSync(adcPath, content, "utf8");
    const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "tok", expires_in: 3600 }));
    const shim = createGoogleVertexFetch(vi.fn<typeof fetch>(async () => Response.json({})), { apiKey: JSON.stringify({ adcPath, adcSha256: createHash("sha256").update(content).digest("hex"), project: "kanbanos-proj", location: "us-central1" }), tokenFetch });
    await expect(shim("https://aiplatform.googleapis.com/v1/models/m:generateContent", { method: "POST", body: "{}" })).rejects.toThrow(/1MiB/);
    expect(tokenFetch).not.toHaveBeenCalled();
  });

  it("vertex rejects URL userinfo before token minting (F-32)", async () => {
    const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "tok", expires_in: 3600 }));
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const shim = createGoogleVertexFetch(underlying, { apiKey: "/nonexistent/adc.json", tokenFetch });
    for (const url of [
      "https://user:pass@aiplatform.googleapis.com/v1/models/gemini-2.5-flash:generateContent",
      "https://user@us-central1-aiplatform.googleapis.com/v1/models/gemini-2.5-flash:generateContent",
    ]) {
      const error = await shim(url, { method: "POST", body: "{}" }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/googleapis\.com/);
      expect((error as Error).message).not.toContain("pass");
    }
    expect(tokenFetch).not.toHaveBeenCalled();
    expect(underlying).not.toHaveBeenCalled();
  });

  it("vertex publisher-shaped URL on a non-Google host refuses before token minting", async () => {
    const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "tok", expires_in: 3600 }));
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const shim = createGoogleVertexFetch(underlying, { apiKey: "/nonexistent/adc.json", tokenFetch });
    await expect(shim("https://evil.example.com/v1/publishers/google/models/gemini-2.5-flash:generateContent", { method: "POST", body: "{}" })).rejects.toThrow(/googleapis\.com/);
    await expect(shim("http://aiplatform.googleapis.com/v1/models/gemini-2.5-flash:generateContent", { method: "POST", body: "{}" })).rejects.toThrow(/googleapis\.com/);
    expect(tokenFetch).not.toHaveBeenCalled();
    expect(underlying).not.toHaveBeenCalled();
  });

  it('kiro tool_choice "none" sends no tool specs and suppresses toolUseEvents (stream and non-stream)', async () => {
    const frames = [
      encodeKiroFrame("assistantResponseEvent", { content: "hi" }),
      encodeKiroFrame("toolUseEvent", { id: "call_1", name: "f", input: "{\"x\":1}" }),
      encodeKiroFrame("metadataEvent", { tokenUsage: { uncachedInputTokens: 1, outputTokens: 1 } }),
    ];
    const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
    let o = 0;
    for (const f of frames) { bytes.set(f, o); o += f.length; }
    let seenTools: unknown = "unset";
    const underlying = vi.fn<typeof fetch>(async (input, init) => {
      const body = (await new Request(input, init).json()) as { conversationState?: { currentMessage?: { userInputMessage?: { userInputMessageContext?: { tools?: unknown } } } } };
      seenTools = body.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.tools;
      return new Response(new Uint8Array(bytes), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });
    const shim = createKiroFetch(underlying, { apiKey: "ksk_test" });
    const tools = [{ type: "function", function: { name: "f", parameters: { type: "object" } } }];
    const res = await shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], tools, tool_choice: "none" }) });
    const body = (await res.json()) as { choices: Array<{ message: { content: string; tool_calls?: unknown[] }; finish_reason: string }> };
    expect(seenTools).toBeUndefined();
    expect(body.choices[0]?.message.tool_calls).toBeUndefined();
    expect(body.choices[0]?.finish_reason).toBe("stop");
    const streamed = await shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], tools, tool_choice: "none", stream: true }) });
    const text = await streamed.text();
    expect(text).not.toContain("tool_calls");
    expect(text).toContain('"finish_reason":"stop"');
    // Object form {type:"none"} (accepted by assertKiroToolChoiceSupported) suppresses identically.
    const objectRes = await shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], tools, tool_choice: { type: "none" } }) });
    const objectBody = (await objectRes.json()) as { choices: Array<{ message: { tool_calls?: unknown[] }; finish_reason: string }> };
    expect(seenTools).toBeUndefined();
    expect(objectBody.choices[0]?.message.tool_calls).toBeUndefined();
    expect(objectBody.choices[0]?.finish_reason).toBe("stop");
    const objectStreamed = await shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], tools, tool_choice: { type: "none" }, stream: true }) });
    const objectText = await objectStreamed.text();
    expect(objectText).not.toContain("tool_calls");
    expect(objectText).toContain('"finish_reason":"stop"');
  });

  it("kiro rejects a frame with a bad message CRC; credentialed calls use redirect:error", async () => {
    const bad = encodeKiroFrame("assistantResponseEvent", { content: "injected" });
    bad[bad.length - 1] = (bad[bad.length - 1] ?? 0) ^ 0xff;
    const meta = encodeKiroFrame("metadataEvent", { tokenUsage: { uncachedInputTokens: 1, outputTokens: 1 } });
    const bytes = new Uint8Array(bad.length + meta.length);
    bytes.set(bad); bytes.set(meta, bad.length);
    let seenRedirect: string | undefined;
    const shim = createKiroFetch(vi.fn<typeof fetch>(async (_input, init) => { seenRedirect = init?.redirect; return new Response(bytes); }), { apiKey: "ksk_test" });
    await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })).rejects.toThrow(/CRC/);
    expect(seenRedirect).toBe("error");
  });

  it("kiro rejects a CRC-valid frame with an unknown header value type instead of misparsing", async () => {
    const frame = encodeKiroFrameWithUnknownHeaderType("assistantResponseEvent", { content: "injected" });
    const shim = createKiroFetch(vi.fn<typeof fetch>(async () => new Response(frame)), { apiKey: "ksk_test" });
    await expect(
      shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) }),
    ).rejects.toThrow(/Malformed Kiro event-stream frame: unknown header value type 99/);
  });

  it("kiro Request input: mode/credentials/cache preserved, init overrides win, redirect forced to error", async () => {
    const frames = [encodeKiroFrame("assistantResponseEvent", { content: "ok" }), encodeKiroFrame("metadataEvent", { tokenUsage: { uncachedInputTokens: 1, outputTokens: 1 } })];
    const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
    let o = 0; for (const f of frames) { bytes.set(f, o); o += f.length; }
    let seen: Request | undefined;
    const underlying = vi.fn<typeof fetch>(async (input, init) => { seen = new Request(input, init); return new Response(new Uint8Array(bytes), { headers: { "content-type": "application/vnd.amazon.eventstream" } }); });
    const shim = createKiroFetch(underlying, { apiKey: "ksk_test" });
    const request = new Request("https://runtime.us-east-1.kiro.dev/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
      mode: "cors",
      credentials: "include",
      cache: "no-store",
      redirect: "manual",
    });
    const controller = new AbortController();
    const res = await shim(request, { credentials: "omit", signal: controller.signal });
    await res.json();
    expect(seen?.mode).toBe("cors");
    expect(seen?.credentials).toBe("omit");
    expect(seen?.cache).toBe("no-store");
    expect(seen?.redirect).toBe("error");
    expect(seen?.signal.aborted).toBe(false);
    expect(seen?.headers.get("authorization")).toBe("Bearer ksk_test");
    expect(await seen?.text()).toContain("GenerateAssistantResponse".length ? "userInputMessage" : "");
  });

  it("vertex F-32: credential project/location never substitute for the required env pins (no global fallback)", async () => {
    const credential = writeAdcFile({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt" });
    const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "tok", expires_in: 3600 }));
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const shim = createGoogleVertexFetch(underlying, { apiKey: credential, tokenFetch });
    const url = "https://aiplatform.googleapis.com/v1/models/m:generateContent";
    delete process.env["KANBANOS_VERTEX_PROJECT"];
    delete process.env["KANBANOS_VERTEX_LOCATION"];
    // F-35: credential project/location never substitute for env pins.
    await expect(shim(url, { method: "POST", body: "{}" })).rejects.toThrow(/KANBANOS_VERTEX_PROJECT/);
    expect(tokenFetch).not.toHaveBeenCalled();
    expect(underlying).not.toHaveBeenCalled();
    // A present env pin that disagrees with the credential still fails closed.
    process.env["KANBANOS_VERTEX_PROJECT"] = "other-proj";
    process.env["KANBANOS_VERTEX_LOCATION"] = "us-central1";
    await expect(shim(url, { method: "POST", body: "{}" })).rejects.toThrow(/does not match/);
    expect(tokenFetch).not.toHaveBeenCalled();
    expect(underlying).not.toHaveBeenCalled();
  });

  it("vertex rejects project/location with path separators or traversal before minting", async () => {
    const adc = writeAdcFile({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt" });
    const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "tok", expires_in: 3600 }));
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const baseCredential = JSON.parse(adc) as Record<string, string>;
    for (const bad of [{ project: "a/b" }, { project: "../evil" }, { location: "us/../x" }, { location: "a/b" }]) {
      const shim = createGoogleVertexFetch(underlying, { apiKey: JSON.stringify({ ...baseCredential, ...bad }), tokenFetch });
      await expect(shim("https://aiplatform.googleapis.com/v1/models/m:generateContent", { method: "POST", body: "{}" })).rejects.toThrow(/invalid/);
    }
    expect(tokenFetch).not.toHaveBeenCalled();
    expect(underlying).not.toHaveBeenCalled();
  });

  it("vertex bearer only to aiplatform/regional hosts; arbitrary googleapis subdomain refused before minting", async () => {
    const adcPath = writeAdcFile({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt" });
    const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "tok", expires_in: 3600 }));
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const shim = createGoogleVertexFetch(underlying, { apiKey: adcPath, tokenFetch });
    await expect(shim("https://storage.googleapis.com/v1/models/m:generateContent", { method: "POST", body: "{}" })).rejects.toThrow(/aiplatform\.googleapis\.com/);
    await expect(shim("https://evil-googleapis.com/v1/models/m:generateContent", { method: "POST", body: "{}" })).rejects.toThrow(/aiplatform\.googleapis\.com/);
    expect(tokenFetch).not.toHaveBeenCalled();
    expect(underlying).not.toHaveBeenCalled();
    await shim("https://us-central1-aiplatform.googleapis.com/v1/models/m:generateContent", { method: "POST", body: "{}" });
    expect(tokenFetch).toHaveBeenCalledTimes(1);
    expect(underlying).toHaveBeenCalledTimes(1);
  });

  it("vertex without a materialized ADC path fails closed despite adc-path header and GOOGLE_APPLICATION_CREDENTIALS", async () => {
    const adcPath = writeAdcFile({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt" });
    const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "tok", expires_in: 3600 }));
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const prev = process.env["GOOGLE_APPLICATION_CREDENTIALS"];
    process.env["GOOGLE_APPLICATION_CREDENTIALS"] = adcPath;
    try {
      for (const apiKey of [undefined, "vertex-adc"] as const) {
        const shim = createGoogleVertexFetch(underlying, {
          ...(apiKey !== undefined ? { apiKey } : {}),
          tokenFetch,
        });
        await expect(shim("https://aiplatform.googleapis.com/v1/models/m:generateContent", { method: "POST", body: "{}" })).rejects.toThrow(/ambient ADC files are not used/);
      }
    } finally {
      if (prev === undefined) delete process.env["GOOGLE_APPLICATION_CREDENTIALS"];
      else process.env["GOOGLE_APPLICATION_CREDENTIALS"] = prev;
    }
    expect(tokenFetch).not.toHaveBeenCalled();
    expect(underlying).not.toHaveBeenCalled();
  });

  it("kiro string fragments after a complete-object input are ignored, not appended", async () => {
    const frames = [
      encodeKiroFrame("toolUseEvent", { id: "call_1", name: "f", input: { x: 1 } }),
      encodeKiroFrame("toolUseEvent", { id: "call_1", name: "f", input: "{\"y\":2}" }),
      encodeKiroFrame("metadataEvent", { tokenUsage: { uncachedInputTokens: 1, outputTokens: 1 } }),
    ];
    const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
    let o = 0; for (const f of frames) { bytes.set(f, o); o += f.length; }
    const shim = createKiroFetch(vi.fn<typeof fetch>(async () => new Response(bytes)), { apiKey: "ksk_test" });
    await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })).rejects.toThrow(/unauthenticated/);
  });

  it("kiro stream without metadataEvent is a truncation error (stream and non-stream)", async () => {
    const mk = (frames: Uint8Array[]) => {
      const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
      let off = 0; for (const f of frames) { bytes.set(f, off); off += f.length; }
      return new Response(bytes, { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    };
    const frames = [
      encodeKiroFrame("assistantResponseEvent", { content: "no-meta-" }),
      encodeKiroFrame("toolUseEvent", { id: "call_1", name: "f", input: "{\"x\":1}" }),
    ];
    const shim = createKiroFetch(vi.fn<typeof fetch>(async () => mk(frames)), { apiKey: "ksk_test" });
    await expect(
      shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) }),
    ).rejects.toThrow(/unauthenticated/);
    const streamed = await shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true }) });
    await expect(streamed.text()).rejects.toThrow(/unauthenticated/);
  });

  it("kiro metadata stopReason indicating tool use/malformed/error fails closed instead of a stop completion (stream and non-stream)", async () => {
    const mk = (frames: Uint8Array[]) => {
      const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
      let off = 0; for (const f of frames) { bytes.set(f, off); off += f.length; }
      return new Response(bytes, { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    };
    for (const stopReason of ["TOOL_USE", "tool_use", "malformed_tool_use", "ERROR"]) {
      const frames = [
        encodeKiroFrame("assistantResponseEvent", { content: "partial" }),
        encodeKiroFrame("metadataEvent", { stopReason, tokenUsage: { uncachedInputTokens: 1, outputTokens: 1 } }),
      ];
      const shim = createKiroFetch(vi.fn<typeof fetch>(async () => mk(frames)), { apiKey: "ksk_test" });
      await expect(
        shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) }),
      ).rejects.toThrow(/Kiro metadata stopReason/);
      const streamed = await shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true }) });
      await expect(streamed.text()).rejects.toThrow(/Kiro metadata stopReason/);
    }
    const lengthFrames = [
      encodeKiroFrame("assistantResponseEvent", { content: "cut" }),
      encodeKiroFrame("metadataEvent", { stopReason: "MAX_TOKENS", tokenUsage: { uncachedInputTokens: 1, outputTokens: 1 } }),
    ];
    const lengthShim = createKiroFetch(vi.fn<typeof fetch>(async () => mk(lengthFrames)), { apiKey: "ksk_test" });
    const lengthRes = await lengthShim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
    expect(((await lengthRes.json()) as { choices: Array<{ finish_reason: string }> }).choices[0]?.finish_reason).toBe("length");
  });

  it("kiro malformed_tool_use stopReason fails closed under tool_choice none (stream and non-stream)", async () => {
    const mk = (frames: Uint8Array[]) => {
      const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
      let off = 0; for (const f of frames) { bytes.set(f, off); off += f.length; }
      return new Response(bytes, { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    };
    const frames = [
      encodeKiroFrame("assistantResponseEvent", { content: "partial" }),
      encodeKiroFrame("metadataEvent", { stopReason: "malformed_tool_use", tokenUsage: { uncachedInputTokens: 1, outputTokens: 1 } }),
    ];
    const shim = createKiroFetch(vi.fn<typeof fetch>(async () => mk(frames)), { apiKey: "ksk_test" });
    const body = { model: "m", messages: [{ role: "user", content: "hi" }], tool_choice: "none" };
    await expect(
      shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify(body) }),
    ).rejects.toThrow(/Kiro metadata stopReason/);
    const streamed = await shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ ...body, stream: true }) });
    await expect(streamed.text()).rejects.toThrow(/Kiro metadata stopReason/);
  });

  it("kiro rejects malformed tool specs instead of silently dropping them", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createKiroFetch(underlying, { apiKey: "ksk_test" });
    for (const tools of [[null], ["x"], [{}], [{ function: { name: "" } }], [{ function: { name: 42 } }], [[{ function: { name: "f" } }]], [{ function: { name: "f", parameters: [] } }], [{ function: { name: "f", parameters: "x" } }], [{ function: { name: "f", parameters: null } }]]) {
      await expect(shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], tools }) })).rejects.toThrow(/Malformed Kiro tool spec/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("kiro non-ok JSON and event-stream errors become OpenAI-shaped JSON errors (stream and non-stream)", async () => {
    const jsonShim = createKiroFetch(vi.fn<typeof fetch>(async () => Response.json({ message: "token expired" }, { status: 403 })), { apiKey: "ksk_test-token" });
    for (const stream of [false, true]) {
      const res = await jsonShim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream }) });
      expect(res.status).toBe(403);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({ error: { message: "Kiro (403): token expired", type: "api_error", param: null, code: null } });
    }
    const frameShim = createKiroFetch(vi.fn<typeof fetch>(async () => new Response(encodeKiroFrame("exception", { message: "quota exceeded" }), { status: 429, headers: { "content-type": "application/vnd.amazon.eventstream" } })), { apiKey: "ksk_test-token" });
    const res = await frameShim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true }) });
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect((await res.json()) as { error: { message: string } }).toMatchObject({ error: { message: "Kiro (429): quota exceeded" } });
  });

  it("kiro oversized and non-printable detail.message in error responses is bounded like raw text", async () => {
    const oversizedShim = createKiroFetch(vi.fn<typeof fetch>(async () => Response.json({ message: "x".repeat(100_000) }, { status: 400 })), { apiKey: "ksk_test-token" });
    const oversizedRes = await oversizedShim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
    const oversizedBody = (await oversizedRes.json()) as { error: { message: string } };
    expect(oversizedBody.error.message).toBe(`Kiro (400): ${"x".repeat(500)}`);
    const controlShim = createKiroFetch(vi.fn<typeof fetch>(async () => Response.json({ message: "bad\u0000msg" }, { status: 400 })), { apiKey: "ksk_test-token" });
    const controlRes = await controlShim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
    const controlBody = (await controlRes.json()) as { error: { message: string } };
    expect(controlBody.error.message).not.toContain("\u0000");
    expect(controlBody.error.message.length).toBeLessThan(600);
    const codeShim = createKiroFetch(vi.fn<typeof fetch>(async () => Response.json({ message: "m", __type: `x#${"C".repeat(2000)}` }, { status: 400 })), { apiKey: "ksk_test-token" });
    const codeBody = (await (await codeShim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })).json()) as { error: { code: string } };
    expect(codeBody.error.code).toBe("C".repeat(500));
    const headerCodeShim = createKiroFetch(vi.fn<typeof fetch>(async () => new Response("oops", { status: 400, headers: { "x-amzn-errortype": "H".repeat(2000) } })), { apiKey: "ksk_test-token" });
    const headerCodeBody = (await (await headerCodeShim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })).json()) as { error: { code: string } };
    expect(headerCodeBody.error.code).toBe("H".repeat(500));
    const controlCodeShim = createKiroFetch(vi.fn<typeof fetch>(async () => Response.json({ message: "m", code: "Bad\u0001Code" }, { status: 400 })), { apiKey: "ksk_test-token" });
    const controlCodeBody = (await (await controlCodeShim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })).json()) as { error: { code: string | null } };
    expect(controlCodeBody.error.code).toBeNull();
  });

  it("kiro exception-frame detail and eventType are bounded/sanitized like error-response detail", async () => {
    const init = { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) };
    const capture = async (frame: Uint8Array): Promise<string> => {
      const shim = createKiroFetch(vi.fn<typeof fetch>(async () => new Response(frame)), { apiKey: "ksk_test-token" });
      return await shim("https://runtime.us-east-1.kiro.dev/", init).then(() => "", (e: unknown) => (e instanceof Error ? e.message : String(e)));
    };
    const oversized = await capture(encodeKiroFrame("exception", { message: "A".repeat(5000) }));
    expect(oversized).toBe(`Kiro event stream error (exception): ${"A".repeat(500)}`);
    const control = await capture(encodeKiroFrame("exception", { message: "bad\u0001\u001b[31mRED" }));
    expect(control).not.toContain("\u0001");
    expect(control).not.toContain("\u001b");
    expect(control).toContain("(no detail)");
    const crlf = await capture(encodeKiroFrame("exception", { message: "ok\r\nForged log line" }));
    expect(crlf).toContain("(no detail)");
    expect(crlf).not.toContain("Forged");
    const fallback = await capture(encodeKiroFrame("exception", { unknown: "B".repeat(5000) }));
    expect(fallback.length).toBeLessThan(600);
    const longType = await capture(encodeKiroFrame(`exception${"E".repeat(5000)}`, { message: "boom" }));
    expect(longType.length).toBeLessThan(600);
    expect(longType).toContain("E".repeat(490));
    const controlType = await capture(encodeKiroFrame("exception\u0001evil", { message: "boom" }));
    expect(controlType).not.toContain("\u0001");
    expect(controlType).toContain("((unknown))");
  });

  it("kiro oversized error body is capped (stream cancelled) and still becomes an OpenAI-shaped error", async () => {
    let cancelled = false;
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    const body = new ReadableStream<Uint8Array>({
      start(controller) { for (let i = 0; i < 64; i++) controller.enqueue(chunk); controller.close(); },
      cancel() { cancelled = true; },
    });
    const shim = createKiroFetch(vi.fn<typeof fetch>(async () => new Response(body, { status: 400 })), { apiKey: "ksk_test" });
    const res = await shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
    expect(res.status).toBe(400);
    const parsed = (await res.json()) as { error: { message: string } };
    expect(parsed.error.message.length).toBeLessThan(600);
    expect(cancelled).toBe(true);
  });

  it("kiro non-ok null-body error does not read via unbounded arrayBuffer()", async () => {
    const upstream = new Response(null, { status: 400 });
    const readSpy = vi.spyOn(upstream, "arrayBuffer");
    const shim = createKiroFetch(vi.fn<typeof fetch>(async () => upstream), { apiKey: "ksk_test-token" });
    const res = await shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
    expect(res.status).toBe(400);
    expect(readSpy).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({ error: { message: "Kiro (400): Kiro request failed (400)", type: "api_error", param: null, code: null } });
  });

  it("kiro ok response with null body is a truncation error, not a successful empty completion (stream and non-stream)", async () => {
    const shim = createKiroFetch(vi.fn<typeof fetch>(async () => new Response(null, { status: 200 })), { apiKey: "ksk_test-token" });
    for (const stream of [false, true]) {
      await expect(
        shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream }) }),
      ).rejects.toThrow(/Truncated Kiro event stream: missing metadataEvent/);
    }
  });

  it("vertex rewritten model segment is RFC3986-encoded as a single publisher path segment", async () => {
    const adcPath = writeAdcFile({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt" });
    const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "ya29.x", expires_in: 3600 }));
    let seenUrl = "";
    const underlying = vi.fn<typeof fetch>(async (input, init) => { seenUrl = new Request(input, init).url; return Response.json({}); });
    const shim = createGoogleVertexFetch(underlying, { apiKey: adcPath, tokenFetch });
    await shim("https://aiplatform.googleapis.com/v1/models/foo%2Fbar'baz:generateContent", { method: "POST", body: "{}" });
    expect(new URL(seenUrl).pathname).toBe("/v1beta1/projects/kanbanos-proj/locations/us-central1/publishers/google/models/foo%2Fbar%27baz:generateContent");
  });

  it("kiro streaming toolUseEvent rejects as unauthenticated with chunks withheld until validation", async () => {
    const frames = [
      encodeKiroFrame("toolUseEvent", { id: "call_1", name: "f", input: "{\"x\":1}" }),
      encodeKiroFrame("metadataEvent", { tokenUsage: { uncachedInputTokens: 1, outputTokens: 1 } }),
    ];
    const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
    let o = 0;
    for (const f of frames) { bytes.set(f, o); o += f.length; }
    const shim = createKiroFetch(vi.fn<typeof fetch>(async () => new Response(bytes)), { apiKey: "ksk_test" });
    const res = await shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true }) });
    await expect(res.text()).rejects.toThrow(/unauthenticated/);
  });

  it("kiro tool_choice required/specific/unknown fail closed instead of silently becoming auto", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    const shim = createKiroFetch(underlying, { apiKey: "ksk_test" });
    const tools = [{ type: "function", function: { name: "f", parameters: { type: "object" } } }];
    for (const tool_choice of ["required", { type: "function", function: { name: "f" } }, "bogus", 42]) {
      await expect(
        shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], tools, tool_choice }) }),
      ).rejects.toThrow(/Unsupported tool_choice/);
    }
    expect(underlying).not.toHaveBeenCalled();
  });

  it("kiro JSON credential token with surrounding whitespace fails closed (F-38)", async () => {
    const underlying = vi.fn<typeof fetch>(async () => new Response("never"));
    for (const apiKey of [JSON.stringify({ token: " " }), JSON.stringify({ token: "a b" }), JSON.stringify({ token: "  ksk_trimmed  " }), " ksk_raw "]) {
      const shim = createKiroFetch(underlying, { apiKey });
      await expect(
        shim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) }),
      ).rejects.toThrow(/Kiro credential/);
    }
    expect(underlying).not.toHaveBeenCalled();
    let seenAuth: string | null = null;
    const frames = [encodeKiroFrame("metadataEvent", { tokenUsage: { uncachedInputTokens: 1, outputTokens: 1 } })];
    const bytes = new Uint8Array(frames.reduce((s, f) => s + f.length, 0));
    bytes.set(frames[0]!);
    const okShim = createKiroFetch(vi.fn<typeof fetch>(async (input, init) => { seenAuth = new Request(input, init).headers.get("authorization"); return new Response(bytes.slice()); }), { apiKey: JSON.stringify({ token: "ksk_trimmed" }) });
    await okShim("https://runtime.us-east-1.kiro.dev/", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
    expect(seenAuth).toBe("Bearer ksk_trimmed");
  });

  it("vertex token-exchange error never echoes the raw token-endpoint response body", async () => {
    const adcPath = writeAdcFile({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt" });
    const tokenFetch = vi.fn<typeof fetch>(async () => new Response("client_secret=LEAKME private_key=LEAKME2", { status: 400 }));
    const shim = createGoogleVertexFetch(vi.fn<typeof fetch>(async () => Response.json({})), { apiKey: adcPath, tokenFetch });
    let message = "";
    try {
      await shim("https://aiplatform.googleapis.com/v1/models/m:generateContent", { method: "POST", body: "{}" });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/^Google OAuth token exchange failed \(400\)$/);
    expect(message).not.toContain("LEAKME");
  });

  it("vertex token-exchange malformed 200 body throws generic error without echoing body", async () => {
    const adcPath = writeAdcFile({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt" });
    const tokenFetch = vi.fn<typeof fetch>(async () => new Response("not-json LEAKME", { status: 200 }));
    const shim = createGoogleVertexFetch(vi.fn<typeof fetch>(async () => Response.json({})), { apiKey: adcPath, tokenFetch });
    let message = "";
    try {
      await shim("https://aiplatform.googleapis.com/v1/models/m:generateContent", { method: "POST", body: "{}" });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe("Google OAuth token exchange returned invalid JSON");
    expect(message).not.toContain("LEAKME");
  });

  it("vertex token exchange: the request abort reaches the token POST and propagates", async () => {
    const adcPath = writeAdcFile({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt" });
    const controller = new AbortController();
    let tokenSignal: AbortSignal | null | undefined;
    const tokenFetch = vi.fn<typeof fetch>((_input, init) => new Promise<Response>((_resolve, reject) => {
      tokenSignal = init?.signal;
      tokenSignal?.addEventListener("abort", () => reject(tokenSignal?.reason));
      controller.abort();
    }));
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const shim = createGoogleVertexFetch(underlying, { apiKey: adcPath, tokenFetch });
    await expect(
      shim("https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent", { method: "POST", body: "{}", signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(tokenSignal?.aborted).toBe(true);
    expect(underlying).not.toHaveBeenCalled();
  });

  it("vertex token exchange: one caller aborting does not abort the shared exchange", async () => {
    const adcPath = writeAdcFile({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt" });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Response>();
    let tokenSignal: AbortSignal | null | undefined;
    const tokenFetch = vi.fn<typeof fetch>((_input, init) => {
      tokenSignal = init?.signal;
      started.resolve();
      return release.promise;
    });
    const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
    const shim = createGoogleVertexFetch(underlying, { apiKey: adcPath, tokenFetch });
    const url = "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent";
    const controller = new AbortController();
    const survivor = shim(url, { method: "POST", body: "{}" });
    await started.promise;
    const aborted = shim(url, { method: "POST", body: "{}", signal: controller.signal });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    expect(tokenSignal?.aborted).toBe(false);
    release.resolve(Response.json({ access_token: "ya29.shared", expires_in: 3600 }));
    expect((await survivor).status).toBe(200);
  });
});
