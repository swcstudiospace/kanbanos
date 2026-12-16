import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Credential, ProfileKey } from "#auth/credential";
import { profileFileStem } from "#auth/credential";
import { acquireFileLock } from "#auth/lock";
import { RefreshManager } from "#auth/refresh";
import type { RefreshManagerOptions } from "#auth/refresh";
import { Secret } from "#auth/secret";
import type { AuthEvent } from "#auth/state-machine";
import { MemoryCredentialStore } from "#auth/store";
import type { CredentialStore } from "#auth/store";
import {
  capture,
  cleanupTempDirs,
  fakeClock,
  fakeFetch,
  jsonResponse,
  makeTempDir,
  oauthCredential,
} from "./helpers.js";
import { join } from "node:path";

afterEach(cleanupTempDirs);

const NOW = 1_700_000_000_000;
const key: ProfileKey = { providerId: "idp", profileId: "main" };
const endpoint = () => ({ tokenEndpoint: "https://idp.test/token", clientId: "cid" });
const staleCredential = () => oauthCredential({ expiresAt: NOW - 1000 });
const refreshedBody = {
  access_token: "at-new",
  refresh_token: "rt-new",
  expires_in: 3600,
  token_type: "Bearer",
};

async function setup(overrides: Partial<RefreshManagerOptions> = {}) {
  const dir = await makeTempDir();
  const store = new MemoryCredentialStore();
  await store.set(key, staleCredential());
  const clock = fakeClock(NOW);
  const fetcher = fakeFetch(() => jsonResponse(200, refreshedBody));
  const options: RefreshManagerOptions = {
    store,
    lockDir: dir,
    endpoint,
    fetch: fetcher.fn,
    now: clock.now,
    sleep: clock.sleep,
    ...overrides,
  };
  return { dir, store, clock, fetcher, options, manager: new RefreshManager(options) };
}

describe("RefreshManager", () => {
  it("returns a fresh credential without a network call or lock", async () => {
    const { store, manager, fetcher, dir } = await setup();
    await store.set(key, oauthCredential({ expiresAt: NOW + 10 * 60_000 }));
    const credential = await manager.getFreshCredential(key);
    expect(credential.accessToken.reveal()).toBe("access-1");
    expect(fetcher.calls).toHaveLength(0);
    expect(await readdir(dir)).toEqual([]);
  });

  it("treats tokens inside the skew window as stale", async () => {
    const { store, manager, fetcher } = await setup({ skewMs: 120_000 });
    await store.set(key, oauthCredential({ expiresAt: NOW + 60_000 }));
    await manager.getFreshCredential(key);
    expect(fetcher.calls).toHaveLength(1);
  });

  it("is single-flight: N concurrent callers cause exactly one fetch", async () => {
    const { manager, fetcher } = await setup();
    const results = await Promise.all(
      Array.from({ length: 10 }, () => manager.getFreshCredential(key)),
    );
    expect(fetcher.calls).toHaveLength(1);
    for (const result of results) {
      expect(result.accessToken.reveal()).toBe("at-new");
    }
  });

  it("removes the lock file after refreshing", async () => {
    const { manager, dir } = await setup();
    await manager.getFreshCredential(key);
    expect(await readdir(dir)).toEqual([]);
  });

  it("releases the lock even when the refresh fails", async () => {
    const { dir, options } = await setup({
      fetch: async () => {
        throw new TypeError("down");
      },
    });
    const manager = new RefreshManager(options);
    expect(await capture(manager.getFreshCredential(key))).toMatchObject({ code: "offline" });
    expect(await readdir(dir)).toEqual([]);
  });

  it("persists the rotated refresh token BEFORE returning the new access token", async () => {
    const inner = new MemoryCredentialStore();
    await inner.set(key, staleCredential());
    let releaseSet: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseSet = resolve;
    });
    let setStarted = false;
    const slowStore: CredentialStore = {
      get: (k) => inner.get(k),
      delete: (k) => inner.delete(k),
      list: (p) => inner.list(p),
      set: (k, credential) => inner.set(k, credential),
      update: async (k, updater) => {
        setStarted = true;
        await gate;
        return inner.update(k, updater);
      },
    };
    const { manager } = await setup({ store: slowStore });
    let resolved = false;
    const pending = manager.getFreshCredential(key).then((credential) => {
      resolved = true;
      return credential;
    });
    await vi.waitFor(() => expect(setStarted).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(resolved).toBe(false);
    releaseSet();
    const credential = await pending;
    expect(credential.accessToken.reveal()).toBe("at-new");
    const stored = await inner.get(key);
    expect(stored?.kind === "oauth" && stored.refreshToken?.reveal()).toBe("rt-new");
  });

  it("re-reads the store after taking the lock and skips the network if another process refreshed", async () => {
    const inner = new MemoryCredentialStore();
    let reads = 0;
    const racing: CredentialStore = {
      get: async (k): Promise<Credential | undefined> => {
        reads += 1;
        return reads === 1
          ? staleCredential()
          : oauthCredential({
              accessToken: new Secret("from-other-process"),
              expiresAt: NOW + 3_600_000,
            });
      },
      set: (k, c) => inner.set(k, c),
      delete: (k) => inner.delete(k),
      list: (p) => inner.list(p),
      update: (k, updater) => inner.update(k, updater),
    };
    const { manager, fetcher } = await setup({ store: racing });
    const credential = await manager.getFreshCredential(key);
    expect(credential.accessToken.reveal()).toBe("from-other-process");
    expect(fetcher.calls).toHaveLength(0);
    expect(reads).toBe(2);
  });

  it("cross-process: two managers sharing a lock dir refresh once", async () => {
    const dir = await makeTempDir();
    const store = new MemoryCredentialStore();
    await store.set(key, staleCredential());
    let openGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const fetcher = fakeFetch(async () => {
      await gate;
      return jsonResponse(200, refreshedBody);
    });
    const make = () =>
      new RefreshManager({
        store,
        lockDir: dir,
        endpoint,
        fetch: fetcher.fn,
        now: Date.now,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        lock: { pollMs: 5, maxWaitMs: 10_000 },
      });
    const first = make().getFreshCredential(key);
    await vi.waitFor(() => expect(fetcher.calls).toHaveLength(1));
    expect(existsSync(join(dir, `${profileFileStem(key)}.lock`))).toBe(true);
    const second = make().getFreshCredential(key);
    await new Promise((resolve) => setTimeout(resolve, 40));
    openGate();
    const [a, b] = await Promise.all([first, second]);
    expect(fetcher.calls).toHaveLength(1);
    expect(a.accessToken.reveal()).toBe("at-new");
    expect(b.accessToken.reveal()).toBe("at-new");
  });

  it("invalid_grant → reauth_required, clears the dead refresh token, and never loops", async () => {
    const { manager, store, fetcher } = await setup({});
    const failing = fakeFetch(() => jsonResponse(400, { error: "invalid_grant" }));
    const events: AuthEvent[] = [];
    const guarded = new RefreshManager({
      store,
      lockDir: (await setup()).dir,
      endpoint,
      fetch: failing.fn,
      now: () => NOW,
      sleep: async () => undefined,
      onEvent: (_k, event) => events.push(event),
    });
    expect(manager).toBeDefined();
    expect(fetcher.calls).toHaveLength(0);
    expect(await capture(guarded.getFreshCredential(key))).toMatchObject({
      code: "reauth_required",
    });
    expect(failing.calls).toHaveLength(1);
    const stored = await store.get(key);
    expect(stored?.kind === "oauth" && stored.refreshToken).toBeFalsy();
    expect(await capture(guarded.getFreshCredential(key))).toMatchObject({
      code: "reauth_required",
    });
    expect(failing.calls).toHaveLength(1);
    expect(events).toContain("token_expiring");
    expect(events).toContain("refresh_failed_invalid_grant");
  });

  it("keeps the credential after a transient failure and allows a later retry", async () => {
    let attempt = 0;
    const fetcher = fakeFetch(() => {
      attempt += 1;
      return attempt === 1 ? jsonResponse(503, {}) : jsonResponse(200, refreshedBody);
    });
    const { manager, store } = await setup({ fetch: fetcher.fn });
    expect(await capture(manager.getFreshCredential(key))).toMatchObject({ code: "server_error" });
    const stored = await store.get(key);
    expect(stored?.kind === "oauth" && stored.refreshToken?.reveal()).toBe("refresh-1");
    const credential = await manager.getFreshCredential(key);
    expect(credential.accessToken.reveal()).toBe("at-new");
    expect(fetcher.calls).toHaveLength(2);
  });

  it("fails fast when there is no refresh token or no credential", async () => {
    const { manager, store, fetcher } = await setup();
    await store.set(key, oauthCredential({ expiresAt: NOW - 1, refreshToken: undefined }));
    expect(await capture(manager.getFreshCredential(key))).toMatchObject({
      code: "reauth_required",
    });
    expect(
      await capture(manager.getFreshCredential({ providerId: "idp", profileId: "missing" })),
    ).toMatchObject({
      code: "invalid_credential",
    });
    expect(fetcher.calls).toHaveLength(0);
  });

  it("takes over a stale lock left by a crashed process", async () => {
    const { dir, manager, fetcher, clock } = await setup();
    const lockPath = join(dir, `${profileFileStem(key)}.lock`);
    const release = await acquireFileLock(lockPath, { now: clock.now, sleep: clock.sleep });
    clock.advance(31_000);
    const credential = await manager.getFreshCredential(key);
    expect(credential.accessToken.reveal()).toBe("at-new");
    expect(fetcher.calls).toHaveLength(1);
    await release();
  });
});

describe("acquireFileLock", () => {
  it("times out with lock_timeout while another holder is alive", async () => {
    const dir = await makeTempDir();
    const clock = fakeClock(NOW);
    const lockPath = join(dir, "x.lock");
    const release = await acquireFileLock(lockPath, { now: clock.now, sleep: clock.sleep });
    expect(
      await capture(
        acquireFileLock(lockPath, {
          now: clock.now,
          sleep: clock.sleep,
          maxWaitMs: 200,
          pollMs: 20,
          random: () => 0.5,
        }),
      ),
    ).toMatchObject({ code: "lock_timeout" });
    expect(clock.sleeps.every((ms) => ms === 20)).toBe(true);
    await release();
    const again = await acquireFileLock(lockPath, { now: clock.now, sleep: clock.sleep });
    await again();
  });

  it("does not delete a lock it no longer owns", async () => {
    const dir = await makeTempDir();
    const clock = fakeClock(NOW);
    const lockPath = join(dir, "y.lock");
    const releaseFirst = await acquireFileLock(lockPath, { now: clock.now, sleep: clock.sleep });
    clock.advance(40_000);
    const releaseSecond = await acquireFileLock(lockPath, { now: clock.now, sleep: clock.sleep });
    await releaseFirst();
    expect(existsSync(lockPath)).toBe(true);
    await releaseSecond();
    expect(existsSync(lockPath)).toBe(false);
  });
});
