import { describe, expect, it } from "vitest";
import { exchangeAuthorizationCode, refreshAccessToken } from "#auth/oauth/token";
import { Secret } from "#auth/secret";
import { fakeFetch, jsonResponse } from "./helpers.js";

const NOW = 1_700_000_000_000;
const config = { tokenEndpoint: "https://idp.test/token", clientId: "cid" };
const exchange = (fn: Parameters<typeof exchangeAuthorizationCode>[2]["fetch"]) =>
  exchangeAuthorizationCode(
    config,
    {
      code: new Secret("code-1"),
      redirectUri: "http://127.0.0.1:5/callback",
      codeVerifier: new Secret("v".repeat(43)),
    },
    { fetch: fn, now: () => NOW },
  );

describe("exchangeAuthorizationCode", () => {
  it("posts the code grant with PKCE and parses the response", async () => {
    const { fn, calls } = fakeFetch(() =>
      jsonResponse(200, {
        access_token: "at-1",
        refresh_token: "rt-1",
        expires_in: 3600,
        token_type: "Bearer",
        scope: "read write",
      }),
    );
    const credential = await exchange(fn);
    expect(calls[0]?.url).toBe(config.tokenEndpoint);
    expect(calls[0]?.body.get("grant_type")).toBe("authorization_code");
    expect(calls[0]?.body.get("code")).toBe("code-1");
    expect(calls[0]?.body.get("code_verifier")).toBe("v".repeat(43));
    expect(calls[0]?.body.get("client_id")).toBe("cid");
    expect(credential.expiresAt).toBe(NOW + 3_600_000);
    expect(credential.scopes).toEqual(["read", "write"]);
    expect(credential.tokenType).toBe("Bearer");
    expect(credential.accessToken.reveal()).toBe("at-1");
    expect(credential.refreshToken?.reveal()).toBe("rt-1");
  });

  it("maps invalid_grant to reauth_required", async () => {
    const { fn } = fakeFetch(() => jsonResponse(400, { error: "invalid_grant" }));
    await expect(exchange(fn)).rejects.toMatchObject({ code: "reauth_required" });
  });

  it("maps 429 to rate_limited with retryAfterMs", async () => {
    const { fn } = fakeFetch(() => jsonResponse(429, {}, { "retry-after": "7" }));
    await expect(exchange(fn)).rejects.toMatchObject({ code: "rate_limited", retryAfterMs: 7000 });
  });

  it("maps network errors to offline", async () => {
    await expect(
      exchange(async () => {
        throw new TypeError("fetch failed");
      }),
    ).rejects.toMatchObject({ code: "offline" });
  });

  it("maps client rejection, server errors and protocol errors", async () => {
    await expect(
      exchange(fakeFetch(() => jsonResponse(401, { error: "invalid_client" })).fn),
    ).rejects.toMatchObject({
      code: "invalid_credential",
    });
    await expect(exchange(fakeFetch(() => jsonResponse(503, {})).fn)).rejects.toMatchObject({
      code: "server_error",
    });
    await expect(
      exchange(fakeFetch(() => jsonResponse(200, { token_type: "Bearer" })).fn),
    ).rejects.toMatchObject({
      code: "protocol_error",
    });
    await expect(
      exchange(fakeFetch(() => jsonResponse(400, { error: "invalid_request" })).fn),
    ).rejects.toMatchObject({
      code: "protocol_error",
    });
  });
});

describe("refreshAccessToken", () => {
  it("keeps the previous refresh token when the server does not rotate it", async () => {
    const { fn, calls } = fakeFetch(() =>
      jsonResponse(200, { access_token: "at-2", expires_in: 60 }),
    );
    const credential = await refreshAccessToken(
      config,
      { refreshToken: new Secret("rt-old"), scopes: ["read"] },
      { fetch: fn, now: () => NOW },
    );
    expect(calls[0]?.body.get("grant_type")).toBe("refresh_token");
    expect(calls[0]?.body.get("refresh_token")).toBe("rt-old");
    expect(credential.refreshToken?.reveal()).toBe("rt-old");
    expect(credential.scopes).toEqual(["read"]);
    expect(credential.expiresAt).toBe(NOW + 60_000);
  });

  it("uses the rotated refresh token when provided", async () => {
    const { fn } = fakeFetch(() =>
      jsonResponse(200, { access_token: "at-2", refresh_token: "rt-new", expires_in: 60 }),
    );
    const credential = await refreshAccessToken(
      config,
      { refreshToken: new Secret("rt-old") },
      { fetch: fn, now: () => NOW },
    );
    expect(credential.refreshToken?.reveal()).toBe("rt-new");
  });

  it("maps invalid_grant to reauth_required", async () => {
    const { fn } = fakeFetch(() => jsonResponse(400, { error: "invalid_grant" }));
    await expect(
      refreshAccessToken(config, { refreshToken: new Secret("rt") }, { fetch: fn, now: () => NOW }),
    ).rejects.toMatchObject({ code: "reauth_required" });
  });
});
