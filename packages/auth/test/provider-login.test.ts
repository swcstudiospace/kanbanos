import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { boundedFetch } from "#auth/oauth/http";
import { ProviderLoginEngine } from "#auth/provider-login";
import { normalizeSnowflakeAccountUrl } from "#auth/provider-login-snowflake";
import type {
  ProviderCredentialEntryFlow,
  ProviderDeviceCodeFlow,
  ProviderOAuthCodeFlow,
} from "#auth/provider-login";
import type { RecordedCall } from "./helpers.js";
import { fakeClock, fakeFetch, jsonResponse } from "./helpers.js";

function httpGet(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "GET", agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

function testRandom(): (size: number) => Buffer {
  let fill = 0;
  return (size: number) => {
    fill = (fill + 1) % 251;
    return Buffer.alloc(size, fill);
  };
}

const deviceFlow: ProviderDeviceCodeFlow = {
  kind: "device-code",
  providerId: "muse-code",
  clientId: "cid",
  deviceAuthorizationEndpoint: "https://idp.test/device",
  tokenEndpoint: "https://idp.test/token",
  scopes: ["read"],
};

const loopbackFlow: ProviderOAuthCodeFlow = {
  kind: "oauth-code",
  providerId: "example-oauth",
  clientId: "client-1",
  authorizationEndpoint: "https://idp.test/authorize",
  tokenEndpoint: "https://idp.test/token",
  scopes: ["api"],
  extraAuthorizeParams: { prompt: "select_account" },
};

const manualFlow: ProviderOAuthCodeFlow = {
  ...loopbackFlow,
  providerId: "gitlab-duo-agent",
  redirectUri: "vscode://gitlab.gitlab-workflow/authentication",
};

const tokenBody = {
  access_token: "at-1",
  refresh_token: "rt-1",
  token_type: "Bearer",
  expires_in: 3600,
  scope: "api",
};

describe("ProviderLoginEngine — device-code", () => {
  it("begins, reports pending and slow_down, completes and drops the session", async () => {
    const clock = fakeClock();
    const { fn, calls } = fakeFetch((call) => {
      if (call.url === "https://idp.test/device") {
        return jsonResponse(200, {
          device_code: "dc-1",
          user_code: "ABCD-EFGH",
          verification_uri: "https://idp.test/activate",
          verification_uri_complete: "https://idp.test/activate?c=ABCD-EFGH",
          expires_in: 900,
        });
      }
      if (call.url === "https://idp.test/token") {
        return jsonResponse(
          calls.filter((entry) => entry.url === "https://idp.test/token").length === 1
            ? 400
            : calls.filter((entry) => entry.url === "https://idp.test/token").length === 2
              ? 400
              : 200,
          calls.filter((entry) => entry.url === "https://idp.test/token").length === 1
            ? { error: "authorization_pending" }
            : calls.filter((entry) => entry.url === "https://idp.test/token").length === 2
              ? { error: "slow_down" }
              : tokenBody,
        );
      }
      throw new Error(`unexpected url ${call.url}`);
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin(deviceFlow);
    expect(begin.loginId).toMatch(/^login-/);
    expect(begin.verificationUri).toBe("https://idp.test/activate?c=ABCD-EFGH");
    expect(begin.userCode).toBe("ABCD-EFGH");
    expect(begin.intervalSeconds).toBe(5);
    expect(Date.parse(begin.expiresAt)).toBe(clock.now() + 600_000);

    await expect(engine.poll({ loginId: begin.loginId })).resolves.toEqual({ status: "pending" });
    await expect(engine.poll({ loginId: begin.loginId })).resolves.toEqual({
      status: "slow_down",
      intervalSeconds: 10,
    });
    const done = await engine.poll({ loginId: begin.loginId });
    expect(done.status).toBe("complete");
    expect(done.credential?.accessToken.reveal()).toBe("at-1");
    // Repeated polls are idempotent while the terminal result is retained.
    await expect(engine.poll({ loginId: begin.loginId })).resolves.toMatchObject({
      status: "complete",
    });
  });

  it("sends rule headers and mints the Muse Code API key after the device exchange", async () => {
    const clock = fakeClock();
    const { fn, calls } = fakeFetch((call) => {
      if (call.url === "https://auth.meta.com/oidc/device/authorization/") {
        return jsonResponse(200, {
          device_code: "dc",
          user_code: "UC-1",
          verification_uri: "https://auth.meta.com/activate",
          expires_in: 900,
        });
      }
      if (call.url === "https://auth.meta.com/oidc/device/token/") {
        return jsonResponse(200, tokenBody);
      }
      if (call.url === "https://api.meta.ai/muse-code/key") {
        return jsonResponse(200, { api_key: "muse-key-1", is_subs_active: true });
      }
      throw new Error(`unexpected url ${call.url}`);
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const flow: ProviderDeviceCodeFlow = {
      kind: "device-code",
      providerId: "muse-code",
      clientId: "1031625952748946",
      deviceAuthorizationEndpoint: "https://auth.meta.com/oidc/device/authorization/",
      tokenEndpoint: "https://auth.meta.com/oidc/device/token/",
      scopes: [],
      headers: { Accept: "application/json", "x-api-version": "1.0.0" },
      afterExchange: "muse-code-key",
    };
    const begin = await engine.begin(flow);
    const done = await engine.poll({ loginId: begin.loginId });
    expect(done.status).toBe("complete");
    expect(done.credential?.accessToken.reveal()).toBe("at-1");
    expect(done.apiKey?.reveal()).toBe("muse-key-1");
    expect(calls[0]?.headers["x-api-version"]).toBe("1.0.0");
    expect(calls[1]?.headers["x-api-version"]).toBe("1.0.0");
    const keyCall = calls[2];
    expect(keyCall?.url).toBe("https://api.meta.ai/muse-code/key");
    expect(keyCall?.headers["authorization"]).toBe("Bearer at-1");
    expect(keyCall?.headers["x-api-version"]).toBe("1.0.0");
    expect(JSON.parse(keyCall?.rawBody ?? "{}")).toEqual({ onboard: true });
    // Repeated poll is idempotent and keeps the minted key without another key request.
    const repeated = await engine.poll({ loginId: begin.loginId });
    expect(repeated.apiKey?.reveal()).toBe("muse-key-1");
    expect(calls).toHaveLength(3);
  });

  it("reports denied when the Muse Code subscription is inactive", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch((call) => {
      if (call.url === "https://auth.meta.com/oidc/device/authorization/") {
        return jsonResponse(200, {
          device_code: "dc",
          user_code: "UC",
          verification_uri: "https://auth.meta.com/activate",
          expires_in: 900,
        });
      }
      if (call.url === "https://auth.meta.com/oidc/device/token/") {
        return jsonResponse(200, tokenBody);
      }
      if (call.url === "https://api.meta.ai/muse-code/key") {
        return jsonResponse(200, { is_subs_active: false });
      }
      throw new Error(`unexpected url ${call.url}`);
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin({
      kind: "device-code",
      providerId: "muse-code",
      clientId: "cid",
      deviceAuthorizationEndpoint: "https://auth.meta.com/oidc/device/authorization/",
      tokenEndpoint: "https://auth.meta.com/oidc/device/token/",
      scopes: [],
      afterExchange: "muse-code-key",
    });
    await expect(engine.poll({ loginId: begin.loginId })).resolves.toEqual({ status: "denied" });
  });

  it("discovers the xAI token endpoint before running the device flow", async () => {
    const clock = fakeClock();
    const { fn, calls } = fakeFetch((call) => {
      if (call.url === "https://auth.x.ai/.well-known/openid-configuration") {
        return jsonResponse(200, { token_endpoint: "https://auth.x.ai/oauth2/token" });
      }
      if (call.url === "https://auth.x.ai/oauth2/device/code") {
        return jsonResponse(200, {
          device_code: "dc-x",
          user_code: "XAI-CODE",
          verification_uri: "https://auth.x.ai/activate",
          expires_in: 900,
        });
      }
      if (call.url === "https://auth.x.ai/oauth2/token") {
        return jsonResponse(200, tokenBody);
      }
      throw new Error(`unexpected url ${call.url}`);
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin({
      kind: "device-code",
      providerId: "xai-oauth",
      clientId: "b1a00492-073a-47ea-816f-4c329264a828",
      deviceAuthorizationEndpoint: "https://auth.x.ai/oauth2/device/code",
      tokenEndpointHook: "xai-token-endpoint",
      scopes: ["openid", "offline_access"],
      headers: { Accept: "application/json" },
    });
    expect(begin.userCode).toBe("XAI-CODE");
    expect(calls[0]?.url).toBe("https://auth.x.ai/.well-known/openid-configuration");
    expect(calls[0]?.method).toBe("GET");
    expect(calls[1]?.url).toBe("https://auth.x.ai/oauth2/device/code");
    const done = await engine.poll({ loginId: begin.loginId });
    expect(done.status).toBe("complete");
    expect(calls[2]?.url).toBe("https://auth.x.ai/oauth2/token");
    expect(calls[2]?.body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
  });

  it("rejects a discovered xAI token endpoint outside x.ai", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch((call) => {
      if (call.url === "https://auth.x.ai/.well-known/openid-configuration") {
        return jsonResponse(200, { token_endpoint: "https://evil.example/token" });
      }
      throw new Error(`unexpected url ${call.url}`);
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    await expect(
      engine.begin({
        kind: "device-code",
        providerId: "xai-oauth",
        clientId: "cid",
        deviceAuthorizationEndpoint: "https://auth.x.ai/oauth2/device/code",
        tokenEndpointHook: "xai-token-endpoint",
        scopes: [],
      }),
    ).rejects.toMatchObject({ code: "protocol_error" });
  });

  it("surfaces cancelled, denied and expired outcomes", async () => {
    const clock = fakeClock();
    let tokenReply: unknown = { error: "access_denied" };
    const { fn } = fakeFetch((call) => {
      if (call.url === "https://idp.test/device") {
        return jsonResponse(200, {
          device_code: "dc",
          user_code: "U",
          verification_uri: "https://idp.test/activate",
          expires_in: 900,
        });
      }
      return jsonResponse(400, tokenReply);
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });

    const cancelled = await engine.begin(deviceFlow);
    await engine.cancel(cancelled.loginId);
    await expect(engine.poll({ loginId: cancelled.loginId })).resolves.toEqual({
      status: "cancelled",
    });
    await expect(engine.poll({ loginId: cancelled.loginId })).resolves.toEqual({
      status: "cancelled",
    });

    const denied = await engine.begin(deviceFlow);
    await expect(engine.poll({ loginId: denied.loginId })).resolves.toEqual({ status: "denied" });

    tokenReply = { error: "authorization_pending" };
    const expiring = await engine.begin({ ...deviceFlow, timeoutMs: 1000 });
    clock.advance(2000);
    await expect(engine.poll({ loginId: expiring.loginId })).resolves.toEqual({
      status: "expired",
    });
    await expect(engine.poll({ loginId: expiring.loginId })).resolves.toEqual({
      status: "expired",
    });
    const swept = await engine.begin({ ...deviceFlow, timeoutMs: 1000 });
    clock.advance(2000);
    const fresh = await engine.begin({ ...deviceFlow, timeoutMs: 60_000 });
    await expect(engine.poll({ loginId: fresh.loginId })).resolves.toEqual({ status: "pending" });
    await expect(engine.poll({ loginId: swept.loginId })).resolves.toEqual({ status: "expired" });
  });
});

describe("ProviderLoginEngine — oauth-code", () => {
  it("completes through the loopback receiver with PKCE", async () => {
    const clock = fakeClock();
    const { fn, calls } = fakeFetch((call) => {
      if (call.url === "https://idp.test/token") return jsonResponse(200, tokenBody);
      throw new Error(`unexpected url ${call.url}`);
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin(loopbackFlow);
    const authorize = new URL(begin.verificationUri);
    expect(authorize.searchParams.get("response_type")).toBe("code");
    expect(authorize.searchParams.get("client_id")).toBe("client-1");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("prompt")).toBe("select_account");
    const state = authorize.searchParams.get("state");
    const redirectUri = authorize.searchParams.get("redirect_uri");
    if (state === null || redirectUri === null) throw new Error("authorize URL missing params");
    expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

    await expect(engine.poll({ loginId: begin.loginId })).resolves.toEqual({ status: "pending" });
    // A forged callback is ignored by the receiver and must not end the live login.
    const forged = await httpGet(`${redirectUri}?code=forged&state=wrong`);
    expect(forged.status).toBe(400);
    await expect(engine.poll({ loginId: begin.loginId })).resolves.toEqual({ status: "pending" });
    const callback = await httpGet(`${redirectUri}?code=abc-123&state=${state}`);
    expect(callback.status).toBe(200);

    let result = await engine.poll({ loginId: begin.loginId });
    for (let attempt = 0; result.status === "pending" && attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      result = await engine.poll({ loginId: begin.loginId });
    }
    expect(result.status).toBe("complete");
    expect(result.credential?.refreshToken?.reveal()).toBe("rt-1");
    const tokenCall = calls.find((call) => call.url === "https://idp.test/token");
    expect(tokenCall?.body.get("code")).toBe("abc-123");
    expect(tokenCall?.body.get("redirect_uri")).toBe(redirectUri);
    expect((tokenCall?.body.get("code_verifier") ?? "").length).toBeGreaterThanOrEqual(43);
  });

  it("completes a manual-paste callback URL and rejects a mismatched state", async () => {
    const clock = fakeClock();
    const { fn, calls } = fakeFetch((call) => {
      if (call.url === "https://idp.test/token") return jsonResponse(200, tokenBody);
      throw new Error(`unexpected url ${call.url}`);
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin(manualFlow);
    const authorize = new URL(begin.verificationUri);
    expect(authorize.searchParams.get("redirect_uri")).toBe(
      "vscode://gitlab.gitlab-workflow/authentication",
    );
    const state = authorize.searchParams.get("state");
    if (state === null) throw new Error("authorize URL missing state");

    await expect(
      engine.poll({
        loginId: begin.loginId,
        callbackUrl: "vscode://gitlab.gitlab-workflow/authentication?code=forged&state=wrong",
      }),
    ).rejects.toMatchObject({ code: "state_mismatch" });

    const result = await engine.poll({
      loginId: begin.loginId,
      callbackUrl: `vscode://gitlab.gitlab-workflow/authentication?code=good-code&state=${state}`,
    });
    expect(result.status).toBe("complete");
    expect(calls.at(-1)?.body.get("code")).toBe("good-code");
    expect(calls.at(-1)?.body.get("redirect_uri")).toBe(
      "vscode://gitlab.gitlab-workflow/authentication",
    );
  });

  it("coalesces concurrent polls so an authorization code is exchanged only once", async () => {
    const clock = fakeClock();
    let release: (response: Response) => void = () => undefined;
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let tokenCalls = 0;
    const fn = async (url: string): Promise<Response> => {
      if (url !== "https://idp.test/token") throw new Error(`unexpected url ${url}`);
      tokenCalls += 1;
      return gate;
    };
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin(manualFlow);
    const state = new URL(begin.verificationUri).searchParams.get("state");
    if (state === null) throw new Error("authorize URL missing state");
    const callbackUrl = `vscode://gitlab.gitlab-workflow/authentication?code=once&state=${state}`;

    const first = engine.poll({ loginId: begin.loginId, callbackUrl });
    await expect(engine.poll({ loginId: begin.loginId, callbackUrl })).resolves.toEqual({
      status: "pending",
    });
    release(jsonResponse(200, tokenBody));
    await expect(first).resolves.toMatchObject({ status: "complete" });
    expect(tokenCalls).toBe(1);
  });

  it("cancelling an expired session still reports cancelled on the next poll", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch((call) =>
      call.url === "https://idp.test/device"
        ? jsonResponse(200, {
            device_code: "dc",
            user_code: "U",
            verification_uri: "https://idp.test/activate",
            expires_in: 900,
          })
        : jsonResponse(400, { error: "authorization_pending" }),
    );
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin({ ...deviceFlow, timeoutMs: 1000 });
    clock.advance(2000);
    await engine.cancel(begin.loginId);
    await expect(engine.poll({ loginId: begin.loginId })).resolves.toEqual({
      status: "cancelled",
    });
  });

  it("ends an oauth session when the code exchange fails instead of replaying the code", async () => {
    const clock = fakeClock();
    let tokenCalls = 0;
    const { fn } = fakeFetch((call) => {
      if (call.url !== "https://idp.test/token") throw new Error(`unexpected url ${call.url}`);
      tokenCalls += 1;
      return jsonResponse(400, { error: "invalid_grant" });
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin(manualFlow);
    const state = new URL(begin.verificationUri).searchParams.get("state");
    if (state === null) throw new Error("authorize URL missing state");
    const callbackUrl = `vscode://gitlab.gitlab-workflow/authentication?code=used&state=${state}`;
    await expect(engine.poll({ loginId: begin.loginId, callbackUrl })).rejects.toBeInstanceOf(
      Error,
    );
    expect(tokenCalls).toBe(1);
    await expect(engine.poll({ loginId: begin.loginId, callbackUrl })).rejects.toMatchObject({
      code: "protocol_error",
    });
    expect(tokenCalls).toBe(1);
  });

  it("cancel waits for an in-flight poll and does not override its completed outcome", async () => {
    const clock = fakeClock();
    let release: (response: Response) => void = () => undefined;
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const fn = async (url: string): Promise<Response> => {
      if (url !== "https://idp.test/token") throw new Error(`unexpected url ${url}`);
      return gate;
    };
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin(manualFlow);
    const state = new URL(begin.verificationUri).searchParams.get("state");
    if (state === null) throw new Error("authorize URL missing state");
    const callbackUrl = `vscode://gitlab.gitlab-workflow/authentication?code=winner&state=${state}`;

    const polling = engine.poll({ loginId: begin.loginId, callbackUrl });
    const cancelling = engine.cancel(begin.loginId);
    release(jsonResponse(200, tokenBody));
    await expect(polling).resolves.toMatchObject({ status: "complete" });
    await expect(cancelling).resolves.toBe(false);
    // The completed login is not also reported as cancelled.
    await expect(engine.poll({ loginId: begin.loginId })).resolves.toMatchObject({
      status: "complete",
    });
  });

  it("rejects a callbackUrl on a device-code session", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch((call) =>
      call.url === "https://idp.test/device"
        ? jsonResponse(200, {
            device_code: "dc",
            user_code: "U",
            verification_uri: "https://idp.test/activate",
            expires_in: 900,
          })
        : jsonResponse(400, { error: "authorization_pending" }),
    );
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin(deviceFlow);
    await expect(
      engine.poll({
        loginId: begin.loginId,
        callbackUrl: "https://example.test/cb?code=x&state=y",
      }),
    ).rejects.toMatchObject({ code: "protocol_error" });
  });

  it("validates state on error callbacks, reports denied, and rejects unknown sessions", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch(() => {
      throw new Error("no fetch expected");
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin(manualFlow);
    const authorize = new URL(begin.verificationUri);
    const state = authorize.searchParams.get("state");
    if (state === null) throw new Error("authorize URL missing state");

    // An error callback without a matching state must not end the live login.
    await expect(
      engine.poll({
        loginId: begin.loginId,
        callbackUrl:
          "vscode://gitlab.gitlab-workflow/authentication?error=access_denied&state=forged",
      }),
    ).rejects.toMatchObject({ code: "state_mismatch" });
    await expect(
      engine.poll({
        loginId: begin.loginId,
        callbackUrl: "vscode://gitlab.gitlab-workflow/authentication?error=access_denied",
      }),
    ).rejects.toMatchObject({ code: "protocol_error" });

    await expect(
      engine.poll({
        loginId: begin.loginId,
        callbackUrl: `vscode://gitlab.gitlab-workflow/authentication?error=access_denied&state=${state}`,
      }),
    ).resolves.toEqual({ status: "denied" });
    await expect(engine.poll({ loginId: "login-missing" })).rejects.toMatchObject({
      code: "protocol_error",
    });
    await expect(engine.cancel("login-missing")).resolves.toBe(false);
  });
});

describe("ProviderLoginEngine — kilo-device-auth", () => {
  it("starts a Kilo device authorization, polls until approved and stores the token", async () => {
    const clock = fakeClock();
    let pollCount = 0;
    const { fn, calls } = fakeFetch((call) => {
      if (call.url === "https://api.kilo.ai/api/device-auth/codes") {
        return jsonResponse(200, {
          code: "KILO-CODE",
          verificationUrl: "https://kilo.ai/device",
          expiresIn: 900,
        });
      }
      if (call.url === "https://api.kilo.ai/api/device-auth/codes/KILO-CODE") {
        pollCount += 1;
        return pollCount === 1
          ? new Response(null, { status: 202 })
          : jsonResponse(200, { status: "approved", token: "kilo-tok" });
      }
      throw new Error(`unexpected url ${call.url}`);
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin({ kind: "kilo-device-auth", providerId: "kilo" });
    expect(begin.userCode).toBe("KILO-CODE");
    expect(begin.verificationUri).toBe("https://kilo.ai/device");
    expect(begin.intervalSeconds).toBe(5);
    expect(Date.parse(begin.expiresAt)).toBe(clock.now() + 600_000);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe("https://api.kilo.ai/api/device-auth/codes");

    await expect(engine.poll({ loginId: begin.loginId })).resolves.toEqual({ status: "pending" });
    const done = await engine.poll({ loginId: begin.loginId });
    expect(done.status).toBe("complete");
    expect(done.credential?.accessToken.reveal()).toBe("kilo-tok");
    expect(done.credential?.tokenType).toBe("Bearer");
    expect(done.credential?.expiresAt).toBe(clock.now() + 365 * 24 * 60 * 60 * 1000);
    expect(calls[1]?.method).toBe("GET");
    expect(calls[1]?.url).toBe("https://api.kilo.ai/api/device-auth/codes/KILO-CODE");
  });

  it("maps Kilo denied (403) and expired (410) responses", async () => {
    const clock = fakeClock();
    const build = (status: number) => {
      const { fn } = fakeFetch((call) => {
        if (call.url === "https://api.kilo.ai/api/device-auth/codes") {
          return jsonResponse(200, {
            code: "K",
            verificationUrl: "https://kilo.ai/device",
            expiresIn: 900,
          });
        }
        return new Response(null, { status });
      });
      return new ProviderLoginEngine({ fetch: fn, now: clock.now, randomBytes: testRandom() });
    };
    const denied = build(403);
    const deniedBegin = await denied.begin({ kind: "kilo-device-auth", providerId: "kilo" });
    await expect(denied.poll({ loginId: deniedBegin.loginId })).resolves.toEqual({
      status: "denied",
    });
    const expired = build(410);
    const expiredBegin = await expired.begin({ kind: "kilo-device-auth", providerId: "kilo" });
    await expect(expired.poll({ loginId: expiredBegin.loginId })).resolves.toEqual({
      status: "expired",
    });
  });
});

describe("ProviderLoginEngine — mistral-sign-in", () => {
  const startBody = {
    process_id: "proc-1",
    sign_in_url: "https://console.mistral.ai/vibe/sign-in",
    poll_url: "https://console.mistral.ai/api/vibe/sign-in/proc-1/poll",
    expires_at: "2999-01-01T00:00:00.000Z",
  };
  const startUrl = "https://console.mistral.ai/api/vibe/sign-in";
  const exchangeUrl = "https://console.mistral.ai/api/vibe/sign-in/proc-1/exchange";
  const buildEngine = (
    poll: (call: RecordedCall) => Response,
    exchange: () => Response = () => jsonResponse(200, { api_key: "m-key" }),
    start: () => Response = () => jsonResponse(200, startBody),
  ) => {
    const clock = fakeClock();
    const { fn, calls } = fakeFetch((call) => {
      if (call.url === startUrl) return start();
      if (call.url === startBody.poll_url) return poll(call);
      if (call.url === exchangeUrl) return exchange();
      throw new Error(`unexpected url ${call.url}`);
    });
    return {
      clock,
      calls,
      engine: new ProviderLoginEngine({ fetch: fn, now: clock.now, randomBytes: testRandom() }),
    };
  };

  it("starts the sign-in, polls until completed and exchanges for the API key", async () => {
    let pollCount = 0;
    const { engine, calls } = buildEngine(() => {
      pollCount += 1;
      return pollCount === 1
        ? jsonResponse(200, { status: "pending" })
        : jsonResponse(200, { status: "completed", exchange_token: "ex-tok" });
    });
    const begin = await engine.begin({ kind: "mistral-sign-in", providerId: "mistral" });
    expect(begin.verificationUri).toBe(startBody.sign_in_url);
    expect(begin.userCode).toBeUndefined();
    expect(begin.intervalSeconds).toBe(3);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.rawBody).toContain('"code_challenge_method":"S256"');

    await expect(engine.poll({ loginId: begin.loginId })).resolves.toEqual({ status: "pending" });
    const done = await engine.poll({ loginId: begin.loginId });
    expect(done.status).toBe("complete");
    expect(done.apiKey?.reveal()).toBe("m-key");
    expect(done.credential?.accessToken.reveal()).toBe("m-key");
    expect(calls[3]?.url).toBe(exchangeUrl);
    expect(calls[3]?.rawBody).toContain('"exchange_token":"ex-tok"');
    expect(calls[3]?.rawBody).toContain('"code_verifier":"');
  });

  it("maps denied/expired payloads and HTTP 410", async () => {
    const denied = buildEngine(() => jsonResponse(200, { status: "denied" }));
    const deniedBegin = await denied.engine.begin({
      kind: "mistral-sign-in",
      providerId: "mistral",
    });
    await expect(denied.engine.poll({ loginId: deniedBegin.loginId })).resolves.toEqual({
      status: "denied",
    });
    const expired = buildEngine(() => new Response(null, { status: 410 }));
    const expiredBegin = await expired.engine.begin({
      kind: "mistral-sign-in",
      providerId: "mistral",
    });
    await expect(expired.engine.poll({ loginId: expiredBegin.loginId })).resolves.toEqual({
      status: "expired",
    });
  });

  it("maps a workspace-denied exchange (403/9004) to denied", async () => {
    const { engine } = buildEngine(
      () => jsonResponse(200, { status: "completed", exchange_token: "ex-tok" }),
      () => jsonResponse(403, { error_code: 9004 }),
    );
    const begin = await engine.begin({ kind: "mistral-sign-in", providerId: "mistral" });
    await expect(engine.poll({ loginId: begin.loginId })).resolves.toEqual({ status: "denied" });
  });

  it("rejects a poll URL outside the console /api path", async () => {
    const { engine } = buildEngine(
      () => jsonResponse(200, { status: "pending" }),
      undefined,
      () =>
        jsonResponse(200, {
          ...startBody,
          poll_url: "https://evil.example/api/vibe/sign-in/proc-1/poll",
        }),
    );
    await expect(
      engine.begin({ kind: "mistral-sign-in", providerId: "mistral" }),
    ).rejects.toMatchObject({ code: "protocol_error" });
  });

  it("honors Retry-After on HTTP 429 by widening the poll interval", async () => {
    const { engine } = buildEngine(
      () =>
        new Response(null, {
          status: 429,
          headers: { "retry-after": "7" },
        }),
    );
    const begin = await engine.begin({ kind: "mistral-sign-in", providerId: "mistral" });
    await expect(engine.poll({ loginId: begin.loginId })).resolves.toEqual({
      status: "pending",
      intervalSeconds: 7,
    });
  });
});

describe("normalizeSnowflakeAccountUrl", () => {
  it("accepts identifiers, bare hosts and full URLs", () => {
    expect(normalizeSnowflakeAccountUrl("myorg-myaccount")).toBe(
      "https://myorg-myaccount.snowflakecomputing.com",
    );
    expect(normalizeSnowflakeAccountUrl("MyOrg_MyAccount")).toBe(
      "https://myorg-myaccount.snowflakecomputing.com",
    );
    expect(normalizeSnowflakeAccountUrl("https://acct.snowflakecomputing.com")).toBe(
      "https://acct.snowflakecomputing.com",
    );
    expect(normalizeSnowflakeAccountUrl("https://app.snowflake.com/myorg/myaccount")).toBe(
      "https://myorg-myaccount.snowflakecomputing.com",
    );
  });

  it("rejects non-https, arbitrary hosts and the .cn suffix", () => {
    for (const bad of [
      "",
      "http://acct.snowflakecomputing.com",
      "https://evil.example.com",
      "https://acct.snowflakecomputing.cn",
      "acct.snowflakecomputing.cn",
      "bad/account",
    ]) {
      expect(() => normalizeSnowflakeAccountUrl(bad)).toThrowError(
        expect.objectContaining({ code: "invalid_credential" }),
      );
    }
  });
});

describe("ProviderLoginEngine — snowflake-oauth", () => {
  it("builds the account-scoped authorize URL and stores the account endpoint on completion", async () => {
    const clock = fakeClock();
    const { fn, calls } = fakeFetch((call) => {
      if (call.url === "https://myorg-myaccount.snowflakecomputing.com/oauth/token-request") {
        return jsonResponse(200, {
          access_token: "sf-tok",
          refresh_token: "sf-ref",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      throw new Error(`unexpected url ${call.url}`);
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin({
      kind: "snowflake-oauth",
      providerId: "snowflake",
      account: "myorg-myaccount",
    });
    const authorize = new URL(begin.verificationUri);
    expect(authorize.origin + authorize.pathname).toBe(
      "https://myorg-myaccount.snowflakecomputing.com/oauth/authorize",
    );
    expect(authorize.searchParams.get("client_id")).toBe("LOCAL_APPLICATION");
    expect(authorize.searchParams.get("scope")).toBe("refresh_token");
    expect(authorize.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:54551/");
    const state = authorize.searchParams.get("state");
    expect(state).toBeTruthy();

    const done = await engine.poll({
      loginId: begin.loginId,
      callbackUrl: `http://127.0.0.1:54551/?code=sf-code&state=${state}`,
    });
    expect(done.status).toBe("complete");
    expect(done.credential?.accessToken.reveal()).toBe("sf-tok");
    expect(done.credential?.refreshToken?.reveal()).toBe("sf-ref");
    expect(done.credential?.endpoint).toBe("https://myorg-myaccount.snowflakecomputing.com");
    expect(calls[0]?.url).toBe(
      "https://myorg-myaccount.snowflakecomputing.com/oauth/token-request",
    );
    expect(calls[0]?.body.get("grant_type")).toBe("authorization_code");
    expect(calls[0]?.body.get("client_id")).toBe("LOCAL_APPLICATION");
  });

  it("rejects an invalid account before opening the login session", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch(() => {
      throw new Error("must not fetch");
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    await expect(
      engine.begin({ kind: "snowflake-oauth", providerId: "snowflake", account: "http://x.test" }),
    ).rejects.toMatchObject({ code: "invalid_credential" });
  });
});

describe("ProviderLoginEngine — openai-codex-profile", () => {
  const jwt = (payload: Record<string, unknown>): string => {
    const seg = (value: unknown) =>
      Buffer.from(JSON.stringify(value), "utf-8").toString("base64url");
    return `${seg({ alg: "none" })}.${seg(payload)}.sig`;
  };
  const codexFlow: ProviderOAuthCodeFlow = {
    kind: "oauth-code",
    providerId: "openai-codex",
    clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    authorizationEndpoint: "https://auth.openai.com/oauth/authorize",
    tokenEndpoint: "https://auth.openai.com/oauth/token",
    scopes: ["openid", "offline_access"],
    redirectUri: "http://localhost:1455/auth/callback",
    portFallback: true,
    afterExchange: "openai-codex-profile",
  };
  const build = (accessToken: string) => {
    const clock = fakeClock();
    const { fn } = fakeFetch((call) => {
      if (call.url === "https://auth.openai.com/oauth/token") {
        return jsonResponse(200, {
          access_token: accessToken,
          refresh_token: "cx-ref",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      throw new Error(`unexpected url ${call.url}`);
    });
    return new ProviderLoginEngine({ fetch: fn, now: clock.now, randomBytes: testRandom() });
  };

  it("extracts the ChatGPT account id from the access token on completion", async () => {
    const token = jwt({
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct-123",
        chatgpt_plan_type: "plus",
      },
      "https://api.openai.com/profile": { email: "user@example.com" },
    });
    const engine = build(token);
    const begin = await engine.begin(codexFlow);
    const state = new URL(begin.verificationUri).searchParams.get("state");
    const done = await engine.poll({
      loginId: begin.loginId,
      callbackUrl: `http://localhost:1455/auth/callback?code=cx-code&state=${state}`,
    });
    expect(done.status).toBe("complete");
    expect(done.credential?.accountId).toBe("acct-123");
    expect(done.credential?.refreshToken?.reveal()).toBe("cx-ref");
  });

  it("rejects a token without account identity", async () => {
    const engine = build(jwt({ sub: "nobody" }));
    const begin = await engine.begin(codexFlow);
    const state = new URL(begin.verificationUri).searchParams.get("state");
    await expect(
      engine.poll({
        loginId: begin.loginId,
        callbackUrl: `http://localhost:1455/auth/callback?code=cx-code&state=${state}`,
      }),
    ).rejects.toMatchObject({ code: "invalid_credential" });
  });
});

describe("ProviderLoginEngine — github-copilot-token", () => {
  it("runs the GitHub device flow and stamps the non-expiring token with a 10y expiry", async () => {
    const clock = fakeClock();
    let tokenCalls = 0;
    const { fn, calls } = fakeFetch((call) => {
      if (call.url === "https://github.com/login/device/code") {
        return jsonResponse(200, {
          device_code: "dev-1",
          user_code: "WDJB-MXPB",
          verification_uri: "https://github.com/login/device",
          interval: 5,
          expires_in: 900,
        });
      }
      if (call.url === "https://github.com/login/oauth/access_token") {
        tokenCalls += 1;
        return tokenCalls === 1
          ? jsonResponse(200, { error: "authorization_pending" })
          : jsonResponse(200, {
              access_token: "ghu_tok",
              token_type: "bearer",
              scope: "read:user",
            });
      }
      throw new Error(`unexpected url ${call.url}`);
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin({
      kind: "device-code",
      providerId: "github-copilot",
      clientId: "Ov23li8tweQw6odWQebz",
      deviceAuthorizationEndpoint: "https://github.com/login/device/code",
      tokenEndpoint: "https://github.com/login/oauth/access_token",
      scopes: ["read:user"],
      headers: { Accept: "application/json", "User-Agent": "copilot-developer-action/0.0.1" },
      afterExchange: "github-copilot-token",
    });
    expect(begin.userCode).toBe("WDJB-MXPB");
    expect(begin.verificationUri).toBe("https://github.com/login/device");
    expect(calls[0]?.body.get("client_id")).toBe("Ov23li8tweQw6odWQebz");
    expect(calls[0]?.body.get("scope")).toBe("read:user");

    await expect(engine.poll({ loginId: begin.loginId })).resolves.toEqual({ status: "pending" });
    const done = await engine.poll({ loginId: begin.loginId });
    expect(done.status).toBe("complete");
    expect(done.credential?.accessToken.reveal()).toBe("ghu_tok");
    const tenYearsMs = 3650 * 24 * 60 * 60 * 1000;
    expect(done.credential?.expiresAt).toBe(clock.now() + tenYearsMs);
  });
});

describe("ProviderLoginEngine — cursor-login", () => {
  const jwt = (payload: Record<string, unknown>): string => {
    const seg = (value: unknown) =>
      Buffer.from(JSON.stringify(value), "utf-8").toString("base64url");
    return `${seg({ alg: "none" })}.${seg(payload)}.sig`;
  };

  it("builds the deep-control login URL and completes on the poll token pair", async () => {
    const clock = fakeClock();
    const accessToken = jwt({ sub: "user-1", exp: 4_102_444_800 });
    let polls = 0;
    const { fn, calls } = fakeFetch((call) => {
      expect(call.url.startsWith("https://api2.cursor.sh/auth/poll?")).toBe(true);
      polls += 1;
      return polls < 3
        ? new Response(null, { status: 404 })
        : jsonResponse(200, { accessToken, refreshToken: "cur-ref" });
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin({ kind: "cursor-login", providerId: "cursor" });
    const loginUrl = new URL(begin.verificationUri);
    expect(loginUrl.origin + loginUrl.pathname).toBe("https://cursor.com/loginDeepControl");
    expect(loginUrl.searchParams.get("mode")).toBe("login");
    expect(loginUrl.searchParams.get("redirectTarget")).toBe("cli");
    expect(loginUrl.searchParams.get("uuid")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(loginUrl.searchParams.get("challenge")).toBeTruthy();
    expect(begin.intervalSeconds).toBe(2);

    await expect(engine.poll({ loginId: begin.loginId })).resolves.toMatchObject({
      status: "pending",
    });
    await expect(engine.poll({ loginId: begin.loginId })).resolves.toMatchObject({
      status: "pending",
    });
    const done = await engine.poll({ loginId: begin.loginId });
    expect(done.status).toBe("complete");
    expect(done.credential?.accessToken.reveal()).toBe(accessToken);
    expect(done.credential?.refreshToken?.reveal()).toBe("cur-ref");
    expect(done.credential?.expiresAt).toBe(4_102_444_800 * 1000 - 5 * 60 * 1000);
    expect(calls[0]?.url).toContain("verifier=");
  });

  it("clamps an already-past JWT exp to now instead of fabricating a TTL", async () => {
    const clock = fakeClock();
    const expired = jwt({ sub: "user-1", exp: 1 });
    const { fn } = fakeFetch(() =>
      jsonResponse(200, { accessToken: expired, refreshToken: "cur-ref" }),
    );
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin({ kind: "cursor-login", providerId: "cursor" });
    const done = await engine.poll({ loginId: begin.loginId });
    expect(done.status).toBe("complete");
    expect(done.credential?.expiresAt).toBe(clock.now());
  });

  it("fails after three consecutive poll errors", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch(() => new Response(null, { status: 500 }));
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin({ kind: "cursor-login", providerId: "cursor" });
    await expect(engine.poll({ loginId: begin.loginId })).resolves.toEqual({ status: "pending" });
    await expect(engine.poll({ loginId: begin.loginId })).resolves.toEqual({ status: "pending" });
    await expect(engine.poll({ loginId: begin.loginId })).rejects.toMatchObject({
      code: "server_error",
    });
  });
});

describe("ProviderLoginEngine — devin-cli token exchange", () => {
  const jwt = (payload: Record<string, unknown>): string => {
    const seg = (value: unknown) =>
      Buffer.from(JSON.stringify(value), "utf-8").toString("base64url");
    return `${seg({ alg: "none" })}.${seg(payload)}.sig`;
  };
  const devinFlow: ProviderOAuthCodeFlow = {
    kind: "oauth-code",
    providerId: "devin",
    authorizationEndpoint: "https://app.devin.ai/auth/cli/continue",
    tokenEndpoint: "https://api.devin.ai/auth/cli/token",
    scopes: [],
    extraAuthorizeParams: { prompt: "select_account" },
    callbackPort: 59653,
    callbackPath: "/callback",
    afterExchange: "devin-identity",
    tokenRequestBody: "json-code-verifier",
    tokenResponse: "devin-cli-token",
  };
  const build = (token: string) => {
    const clock = fakeClock();
    const { fn, calls } = fakeFetch((call) => {
      if (call.url === "https://api.devin.ai/auth/cli/token") {
        return jsonResponse(200, { token });
      }
      throw new Error(`unexpected url ${call.url}`);
    });
    return {
      clock,
      calls,
      engine: new ProviderLoginEngine({ fetch: fn, now: clock.now, randomBytes: testRandom() }),
    };
  };

  it("authorizes without client_id and exchanges {code, code_verifier} as JSON", async () => {
    const token = jwt({ sub: "user-1", exp: 4_102_444_800 });
    const { engine, calls } = build(token);
    const begin = await engine.begin(devinFlow);
    const authorize = new URL(begin.verificationUri);
    expect(authorize.origin + authorize.pathname).toBe("https://app.devin.ai/auth/cli/continue");
    expect(authorize.searchParams.has("client_id")).toBe(false);
    expect(authorize.searchParams.has("scope")).toBe(false);
    expect(authorize.searchParams.get("prompt")).toBe("select_account");
    expect(authorize.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:59653/callback");

    const state = authorize.searchParams.get("state");
    const done = await engine.poll({
      loginId: begin.loginId,
      callbackUrl: `http://127.0.0.1:59653/callback?code=dv-code&state=${state}`,
    });
    expect(done.status).toBe("complete");
    expect(done.credential?.accessToken.reveal()).toBe(token);
    expect(done.credential?.refreshToken?.reveal()).toBe(token);
    expect(done.credential?.expiresAt).toBe(4_102_444_800 * 1000 - 300_000);
    expect(calls).toHaveLength(1);
    const body = JSON.parse(calls[0]?.rawBody ?? "{}") as Record<string, string>;
    expect(Object.keys(body).sort()).toEqual(["code", "code_verifier"]);
    expect(body["code"]).toBe("dv-code");
    expect(typeof body["code_verifier"]).toBe("string");
    expect(body["code_verifier"]!.length).toBeGreaterThan(20);
  });

  it("falls back to the one-year rule TTL for a non-JWT token", async () => {
    const { engine, clock } = build("opaque-token");
    const begin = await engine.begin(devinFlow);
    const state = new URL(begin.verificationUri).searchParams.get("state");
    const done = await engine.poll({
      loginId: begin.loginId,
      callbackUrl: `http://127.0.0.1:59653/callback?code=dv-code&state=${state}`,
    });
    expect(done.status).toBe("complete");
    expect(done.credential?.expiresAt).toBe(clock.now() + 31_536_000_000);
  });
});

describe("ProviderLoginEngine — credential-entry (cloudflare-ai-gateway)", () => {
  const gatewayFlow: ProviderCredentialEntryFlow = {
    kind: "credential-entry",
    providerId: "cloudflare-ai-gateway",
    fields: { token: "cf-tok", accountId: "acct-1", gatewayId: "gw-1" },
  };

  it("completes on first poll with serialized credential, raw-token apiKey and endpoint metadata", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch(() => {
      throw new Error("credential-entry must not fetch");
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin(gatewayFlow);
    expect(begin.verificationUri).toBe("https://dash.cloudflare.com");
    const done = await engine.poll({ loginId: begin.loginId });
    expect(done.status).toBe("complete");
    expect(JSON.parse(done.credential?.accessToken.reveal() ?? "{}")).toEqual({
      token: "cf-tok",
      accountId: "acct-1",
      gatewayId: "gw-1",
    });
    expect(done.apiKey?.reveal()).toBe("cf-tok");
    expect(JSON.parse(done.credential?.endpoint ?? "{}")).toEqual({
      accountId: "acct-1",
      gatewayId: "gw-1",
    });
  });

  it("serializes workers-ai credentials without a gatewayId key", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch(() => {
      throw new Error("credential-entry must not fetch");
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin({
      kind: "credential-entry",
      providerId: "cloudflare-workers-ai",
      fields: { token: "wk-tok", accountId: "acct-9" },
    });
    const done = await engine.poll({ loginId: begin.loginId });
    expect(done.status).toBe("complete");
    expect(JSON.parse(done.credential?.accessToken.reveal() ?? "{}")).toEqual({
      token: "wk-tok",
      accountId: "acct-9",
    });
    expect(done.apiKey?.reveal()).toBe("wk-tok");
    expect(JSON.parse(done.credential?.endpoint ?? "{}")).toEqual({ accountId: "acct-9" });
  });

  it("serializes bedrock-mantle credentials as {token} with region only in endpoint metadata", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch(() => {
      throw new Error("credential-entry must not fetch");
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    const begin = await engine.begin({
      kind: "credential-entry",
      providerId: "bedrock-mantle",
      fields: { token: "mk-tok", region: "us-east-1" },
    });
    const done = await engine.poll({ loginId: begin.loginId });
    expect(done.status).toBe("complete");
    expect(JSON.parse(done.credential?.accessToken.reveal() ?? "{}")).toEqual({
      token: "mk-tok",
    });
    expect(done.apiKey?.reveal()).toBe("mk-tok");
    expect(JSON.parse(done.credential?.endpoint ?? "{}")).toEqual({ region: "us-east-1" });
  });

  it("rejects account/gateway ids with URL-unsafe characters", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch(() => {
      throw new Error("must not fetch");
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    await expect(
      engine.begin({ ...gatewayFlow, fields: { ...gatewayFlow.fields, accountId: "bad/id" } }),
    ).rejects.toMatchObject({
      code: "invalid_credential",
    });
    await expect(
      engine.begin({ ...gatewayFlow, fields: { ...gatewayFlow.fields, gatewayId: ".." } }),
    ).rejects.toMatchObject({
      code: "invalid_credential",
    });
  });

  it("rejects empty fields at begin", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch(() => {
      throw new Error("must not fetch");
    });
    const engine = new ProviderLoginEngine({
      fetch: fn,
      now: clock.now,
      randomBytes: testRandom(),
    });
    await expect(
      engine.begin({ ...gatewayFlow, fields: { ...gatewayFlow.fields, gatewayId: "  " } }),
    ).rejects.toMatchObject({
      code: "invalid_credential",
    });
  });
});

describe("boundedFetch", () => {
  it("applies the deadline to a response body that never arrives", async () => {
    const stalled = async () => new Response(new ReadableStream<Uint8Array>({}), { status: 200 });
    await expect(
      boundedFetch(stalled, "https://idp.test/poll", { method: "GET" }, { timeoutMs: 20 }),
    ).rejects.toMatchObject({ code: "offline" });
  });
});

async function occupyPort(): Promise<{ port: number; release: () => Promise<unknown> }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    release: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe("ProviderLoginEngine — loopback redirect", () => {
  const engineWithToken = () => {
    const { fn } = fakeFetch(() => jsonResponse(200, tokenBody));
    return new ProviderLoginEngine({ fetch: fn, now: Date.now });
  };

  it("binds the rule's localhost redirectUri so a GET completes the login", async () => {
    const free = await occupyPort();
    await free.release();
    const engine = engineWithToken();
    const redirectUri = `http://localhost:${free.port}/auth/callback`;
    const begin = await engine.begin({ ...loopbackFlow, redirectUri });
    const authorize = new URL(begin.verificationUri);
    expect(authorize.searchParams.get("redirect_uri")).toBe(redirectUri);
    const state = authorize.searchParams.get("state");
    const reply = await httpGet(
      `http://127.0.0.1:${free.port}/auth/callback?code=c-1&state=${state}`,
    );
    expect(reply.status).toBe(200);
    await expect(engine.poll({ loginId: begin.loginId })).resolves.toMatchObject({
      status: "complete",
    });
  });

  it("uses the registered fallback port, then an ephemeral one, when the fixed port is busy", async () => {
    const busy = await occupyPort();
    const spare = await occupyPort();
    await spare.release();
    const engine = engineWithToken();
    try {
      const redirectOf = async (extra: Partial<ProviderOAuthCodeFlow>) => {
        const begin = await engine.begin({
          ...loopbackFlow,
          callbackHost: "localhost",
          callbackPort: busy.port,
          ...extra,
        });
        const redirect = new URL(begin.verificationUri).searchParams.get("redirect_uri")!;
        await engine.cancel(begin.loginId);
        return new URL(redirect);
      };
      expect((await redirectOf({ fallbackPort: spare.port })).port).toBe(String(spare.port));
      const ephemeral = await redirectOf({ portFallback: true });
      expect(ephemeral.hostname).toBe("localhost");
      expect(ephemeral.port).not.toBe(String(busy.port));
      await expect(redirectOf({})).rejects.toMatchObject({ code: "protocol_error" });
    } finally {
      await busy.release();
    }
  });
});
