import { describe, expect, it } from "vitest";
import { pollDeviceToken, requestDeviceAuthorization } from "#auth/oauth/device";
import type { DeviceAuthorization, DeviceFlowConfig } from "#auth/oauth/device";
import { Secret } from "#auth/secret";
import { fakeClock, fakeFetch, jsonResponse } from "./helpers.js";

const config: DeviceFlowConfig = {
  deviceAuthorizationEndpoint: "https://idp.test/device",
  tokenEndpoint: "https://idp.test/token",
  clientId: "cid",
  scopes: ["read"],
};

function authorization(overrides: Partial<DeviceAuthorization> = {}): DeviceAuthorization {
  return {
    deviceCode: new Secret("dev-code"),
    userCode: "ABCD-EFGH",
    verificationUri: "https://idp.test/activate",
    expiresInSec: 600,
    intervalSec: 5,
    ...overrides,
  };
}

describe("requestDeviceAuthorization", () => {
  it("parses the RFC 8628 response", async () => {
    const clock = fakeClock();
    const { fn, calls } = fakeFetch(() =>
      jsonResponse(200, {
        device_code: "dc",
        user_code: "WDJB-MJHT",
        verification_uri: "https://idp.test/activate",
        verification_uri_complete: "https://idp.test/activate?c=WDJB-MJHT",
        expires_in: 900,
      }),
    );
    const result = await requestDeviceAuthorization(config, { fetch: fn, now: clock.now });
    expect(result.userCode).toBe("WDJB-MJHT");
    expect(result.deviceCode.reveal()).toBe("dc");
    expect(result.intervalSec).toBe(5);
    expect(result.verificationUriComplete).toContain("WDJB-MJHT");
    expect(calls[0]?.body.get("client_id")).toBe("cid");
    expect(calls[0]?.body.get("scope")).toBe("read");
  });

  it("rejects incomplete responses", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch(() => jsonResponse(200, { user_code: "x" }));
    await expect(
      requestDeviceAuthorization(config, { fetch: fn, now: clock.now }),
    ).rejects.toMatchObject({
      code: "protocol_error",
    });
  });
});

describe("pollDeviceToken", () => {
  it("handles pending and slow_down (+5s) then succeeds", async () => {
    const clock = fakeClock();
    const responses = [
      jsonResponse(400, { error: "authorization_pending" }),
      jsonResponse(400, { error: "slow_down" }),
      jsonResponse(200, { error: "authorization_pending" }), // GitHub style: HTTP 200 with error
      jsonResponse(200, {
        access_token: "at",
        refresh_token: "rt",
        expires_in: 3600,
        token_type: "bearer",
      }),
    ];
    const { fn, calls } = fakeFetch((_call, index) => responses[index] ?? jsonResponse(500, {}));
    const credential = await pollDeviceToken(config, authorization(), {
      fetch: fn,
      now: clock.now,
      sleep: clock.sleep,
    });
    expect(clock.sleeps).toEqual([5000, 5000, 10000, 10000]);
    expect(calls).toHaveLength(4);
    expect(calls[0]?.body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
    expect(calls[0]?.body.get("device_code")).toBe("dev-code");
    expect(credential.accessToken.reveal()).toBe("at");
    expect(credential.refreshToken?.reveal()).toBe("rt");
    expect(credential.scopes).toEqual(["read"]);
  });

  it("honours the server-advertised interval over the default cadence", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch((_call, index) =>
      index === 0
        ? jsonResponse(400, { error: "authorization_pending" })
        : jsonResponse(200, { access_token: "at", expires_in: 3600, token_type: "bearer" }),
    );
    await pollDeviceToken(config, authorization({ intervalSec: 2 }), {
      fetch: fn,
      now: clock.now,
      sleep: clock.sleep,
    });
    expect(clock.sleeps).toEqual([2000, 2000]);
  });

  it("maps access_denied", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch(() => jsonResponse(400, { error: "access_denied" }));
    await expect(
      pollDeviceToken(config, authorization(), { fetch: fn, now: clock.now, sleep: clock.sleep }),
    ).rejects.toMatchObject({ code: "access_denied" });
  });

  it("maps expired_token from the server", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch(() => jsonResponse(400, { error: "expired_token" }));
    await expect(
      pollDeviceToken(config, authorization(), { fetch: fn, now: clock.now, sleep: clock.sleep }),
    ).rejects.toMatchObject({ code: "device_expired" });
  });

  it("stops locally once the device code lifetime elapsed", async () => {
    const clock = fakeClock();
    const { fn, calls } = fakeFetch(() => jsonResponse(400, { error: "authorization_pending" }));
    await expect(
      pollDeviceToken(config, authorization({ expiresInSec: 12 }), {
        fetch: fn,
        now: clock.now,
        sleep: clock.sleep,
      }),
    ).rejects.toMatchObject({ code: "device_expired" });
    expect(calls).toHaveLength(2);
    expect(clock.sleeps).toEqual([5000, 5000, 5000]);
  });

  it("honours abort signals", async () => {
    const clock = fakeClock();
    const controller = new AbortController();
    controller.abort();
    const { fn } = fakeFetch(() => jsonResponse(400, { error: "authorization_pending" }));
    await expect(
      pollDeviceToken(config, authorization(), {
        fetch: fn,
        now: clock.now,
        sleep: clock.sleep,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "aborted" });
  });

  it("maps 429 to rate_limited with retryAfterMs", async () => {
    const clock = fakeClock();
    const { fn } = fakeFetch(() => jsonResponse(429, {}, { "retry-after": "9" }));
    await expect(
      pollDeviceToken(config, authorization(), { fetch: fn, now: clock.now, sleep: clock.sleep }),
    ).rejects.toMatchObject({ code: "rate_limited", retryAfterMs: 9000 });
  });
});
