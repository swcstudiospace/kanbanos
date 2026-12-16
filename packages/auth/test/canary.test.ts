import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Credential } from "#auth/credential";
import { AuthError } from "#auth/errors";
import { acquireFileLock } from "#auth/lock";
import { pollDeviceToken, requestDeviceAuthorization } from "#auth/oauth/device";
import type { DeviceFlowConfig } from "#auth/oauth/device";
import { startLoopbackServer } from "#auth/oauth/loopback";
import { exchangeAuthorizationCode } from "#auth/oauth/token";
import { RefreshManager } from "#auth/refresh";
import { Secret, redactDeep, redactString } from "#auth/secret";
import { IllegalTransitionError } from "#auth/state-machine";
import { EncryptedFileCredentialStore, MemoryCredentialStore } from "#auth/store";
import {
  CANARY,
  capture,
  cleanupTempDirs,
  fakeClock,
  fakeFetch,
  jsonResponse,
  makeTempDir,
  oauthCredential,
  renderEverything,
} from "./helpers.js";
import { request } from "node:http";

afterEach(cleanupTempDirs);

function expectClean(value: unknown): void {
  for (const rendered of renderEverything(value)) {
    expect(rendered).not.toContain(CANARY);
  }
}

const NOW = 1_700_000_000_000;
const tokenConfig = { tokenEndpoint: "https://idp.test/token", clientId: "cid" };
const FAST_KDF = { N: 1024, r: 8, p: 1 };
const key = { providerId: "p", profileId: "main" };

function get(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "GET", agent: false }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("canary secret never leaks", () => {
  it("through every credential kind", () => {
    const credentials: Credential[] = [
      { kind: "api_key", key: new Secret(CANARY) },
      oauthCredential({ accessToken: new Secret(CANARY), refreshToken: new Secret(CANARY) }),
      { kind: "cloud", fields: { accessKeyId: new Secret(CANARY), secret: new Secret(CANARY) } },
    ];
    for (const credential of credentials) {
      expectClean(credential);
      expectClean({ wrapped: [credential] });
      expectClean(redactDeep(credential));
    }
    expect(redactString(`x ${CANARY} y`, [new Secret(CANARY)])).not.toContain(CANARY);
    expect(JSON.stringify(redactDeep({ note: `value ${CANARY}`, token: CANARY }))).not.toContain(
      CANARY,
    );
  });

  it("through token endpoint errors", async () => {
    for (const response of [
      jsonResponse(400, { error: "invalid_grant", error_description: CANARY }),
      jsonResponse(500, { error: CANARY, error_description: CANARY }),
      jsonResponse(429, { error: "slow_down", error_description: CANARY }, { "retry-after": "3" }),
      jsonResponse(400, { error: "invalid_request", error_description: CANARY }),
    ]) {
      const { fn } = fakeFetch(() => response.clone());
      const error = await capture(
        exchangeAuthorizationCode(
          { ...tokenConfig, clientSecret: new Secret(CANARY) },
          {
            code: new Secret(CANARY),
            redirectUri: "http://127.0.0.1/cb",
            codeVerifier: new Secret(CANARY),
          },
          { fetch: fn, now: () => NOW },
        ),
      );
      expect(error).toBeInstanceOf(AuthError);
      expectClean(error);
    }
  });

  it("through network errors", async () => {
    const error = await capture(
      exchangeAuthorizationCode(
        tokenConfig,
        {
          code: new Secret(CANARY),
          redirectUri: "http://127.0.0.1/cb",
          codeVerifier: new Secret(CANARY),
        },
        {
          fetch: async () => {
            throw new Error(`connect failed for ${CANARY}`);
          },
          now: () => NOW,
        },
      ),
    );
    expect(error).toMatchObject({ code: "offline" });
    expectClean(error);
  });

  it("through device flow errors", async () => {
    const config: DeviceFlowConfig = {
      ...tokenConfig,
      deviceAuthorizationEndpoint: "https://idp.test/device",
    };
    const clock = fakeClock(NOW);
    const bad = fakeFetch(() =>
      jsonResponse(400, { error: "access_denied", error_description: CANARY }),
    );
    expectClean(
      await capture(requestDeviceAuthorization(config, { fetch: bad.fn, now: clock.now })),
    );
    const denied = await capture(
      pollDeviceToken(
        config,
        {
          deviceCode: new Secret(CANARY),
          userCode: "ABCD-EFGH",
          verificationUri: "https://idp.test/activate",
          expiresInSec: 600,
          intervalSec: 5,
        },
        { fetch: bad.fn, now: clock.now, sleep: clock.sleep },
      ),
    );
    expect(denied).toMatchObject({ code: "access_denied" });
    expectClean(denied);
  });

  it("through store errors (wrong passphrase, tamper, bad kdf)", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "creds.enc");
    const writer = new EncryptedFileCredentialStore({
      filePath,
      passphrase: new Secret("right-pass"),
      kdf: FAST_KDF,
    });
    await writer.set(key, { kind: "api_key", key: new Secret(CANARY) });
    const reader = new EncryptedFileCredentialStore({
      filePath,
      passphrase: new Secret(CANARY),
      kdf: FAST_KDF,
    });
    const error = await capture(reader.get(key));
    expect(error).toMatchObject({ code: "store_corrupt" });
    expectClean(error);
    expectClean(reader);
    expect(
      () =>
        new EncryptedFileCredentialStore({
          filePath,
          passphrase: new Secret(CANARY),
          kdf: { N: 3, r: 1, p: 1 },
        }),
    ).toThrow();
  });

  it("through loopback errors", async () => {
    const session = await startLoopbackServer({ expectedState: "s", timeoutMs: 5000 });
    expect(
      await get(`${session.redirectUri}?error=access_denied&error_description=${CANARY}&state=s`),
    ).toBe(400);
    const error = await capture(session.result);
    expect(error).toMatchObject({ code: "access_denied" });
    expectClean(error);
  });

  it("through refresh manager failures and lock timeouts", async () => {
    const dir = await makeTempDir();
    const store = new MemoryCredentialStore();
    await store.set(
      key,
      oauthCredential({ refreshToken: new Secret(CANARY), accessToken: new Secret(CANARY) }),
    );
    const clock = fakeClock(NOW);
    const manager = new RefreshManager({
      store,
      lockDir: dir,
      endpoint: () => tokenConfig,
      fetch: async () => {
        throw new Error(CANARY);
      },
      now: clock.now,
      sleep: clock.sleep,
    });
    const error = await capture(manager.getFreshCredential(key));
    expect(error).toMatchObject({ code: "offline" });
    expectClean(error);

    const lockPath = join(dir, "held.lock");
    const release = await acquireFileLock(lockPath, { now: clock.now, sleep: clock.sleep });
    const timeout = await capture(
      acquireFileLock(lockPath, { now: clock.now, sleep: clock.sleep, maxWaitMs: 100, pollMs: 10 }),
    );
    expect(timeout).toMatchObject({ code: "lock_timeout" });
    expectClean(timeout);
    await release();
  });

  it("through state machine errors", () => {
    const error = new IllegalTransitionError("signed_out", "refresh_succeeded");
    expectClean(error);
    expect(error.code).toBe("illegal_state");
  });
});
