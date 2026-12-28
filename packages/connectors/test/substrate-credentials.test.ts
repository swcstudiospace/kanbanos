import { describe, expect, it } from "vitest";

import { createSubstrateCredentialStore } from "../src/index.js";

function setup(env: Record<string, string> = {}) {
  const values = new Map<string, string>();
  const broken = new Set<string>();
  const store = createSubstrateCredentialStore({
    storage: {
      load: async (key) => {
        if (broken.has(key)) throw new Error("cannot decrypt");
        return values.get(key) ?? null;
      },
      updateMany: async (changes) => {
        for (const [key, value] of Object.entries(changes)) {
          if (value === null) values.delete(key);
          else values.set(key, value);
        }
        return true;
      },
    },
    env: async () => env,
  });
  let changes = 0;
  store.onDidChange(() => {
    changes += 1;
  });
  return { store, values, broken, changes: () => changes };
}

const PIN = `sha256:${"a".repeat(64)}`;

describe("Substrate credential store", () => {
  it("prefers a saved value over the environment and falls back after clear", async () => {
    const { store, changes } = setup({ SUBSTRATE_TOKEN: "from-env" });
    expect((await store.read()).token).toBe("from-env");

    await store.save({ token: " saved " });
    expect((await store.read()).token).toBe("saved");

    await store.clear("token");
    expect((await store.read()).token).toBe("from-env");
    expect((await store.status()).token).toEqual({ source: "environment" });
    expect(changes()).toBe(2);
  });

  it("treats an unreadable saved token as missing instead of using the environment one", async () => {
    const { store, broken } = setup({ SUBSTRATE_TOKEN: "from-env" });
    broken.add("substrate:token");

    expect((await store.read()).token).toBeUndefined();
    expect((await store.status()).token).toEqual({ source: "unreadable" });
  });

  it("never reports the token and raises the generation on token changes only", async () => {
    const { store } = setup();
    const before = (await store.read()).generation;

    const pinned = await store.save({ serverKeyFingerprint: PIN });
    expect((await store.read()).generation).toBe(before);
    expect(pinned).toMatchObject({
      ok: true,
      status: { serverKeyFingerprint: { source: "stored", value: PIN } },
    });

    const saved = await store.save({ token: "s3cret-token" });
    expect((await store.read()).generation).toBeGreaterThan(before);
    expect(JSON.stringify(saved)).not.toContain("s3cret-token");
  });

  it("writes nothing for invalid input", async () => {
    const { store, values, changes } = setup();

    expect(await store.save({ token: "two words" })).toEqual({ ok: false, error: "invalid-token" });
    expect(await store.save({ serverKeyFingerprint: "pin" })).toEqual({
      ok: false,
      error: "invalid-fingerprint",
    });
    expect(values.size).toBe(0);
    expect(changes()).toBe(0);
  });
});
