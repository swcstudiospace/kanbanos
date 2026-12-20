import { request } from "node:http";
import { describe, expect, it } from "vitest";
import { ProviderLoginEngine } from "#auth/provider-login";
import type { ProviderDeviceCodeFlow, ProviderOAuthCodeFlow } from "#auth/provider-login";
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
    await expect(engine.poll({ loginId: begin.loginId })).rejects.toMatchObject({
      code: "protocol_error",
    });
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
    await expect(engine.poll({ loginId: cancelled.loginId })).rejects.toMatchObject({
      code: "protocol_error",
    });

    const denied = await engine.begin(deviceFlow);
    await expect(engine.poll({ loginId: denied.loginId })).resolves.toEqual({ status: "denied" });

    tokenReply = { error: "authorization_pending" };
    const expiring = await engine.begin({ ...deviceFlow, timeoutMs: 1000 });
    clock.advance(2000);
    await expect(engine.poll({ loginId: expiring.loginId })).resolves.toEqual({
      status: "expired",
    });
    // The expired session is gone; the lazy sweep on the next begin also drops stale sessions.
    await expect(engine.poll({ loginId: expiring.loginId })).rejects.toMatchObject({
      code: "protocol_error",
    });
    const swept = await engine.begin({ ...deviceFlow, timeoutMs: 1000 });
    clock.advance(2000);
    const fresh = await engine.begin({ ...deviceFlow, timeoutMs: 60_000 });
    await expect(engine.poll({ loginId: fresh.loginId })).resolves.toEqual({ status: "pending" });
    await expect(engine.poll({ loginId: swept.loginId })).rejects.toMatchObject({
      code: "protocol_error",
    });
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
    await expect(cancelling).resolves.toBeUndefined();
    // The completed login is not also reported as cancelled.
    await expect(engine.poll({ loginId: begin.loginId })).rejects.toMatchObject({
      code: "protocol_error",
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
    await expect(engine.cancel("login-missing")).resolves.toBeUndefined();
  });
});
