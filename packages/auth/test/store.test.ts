import { chmod, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveCredential } from "#auth/credential";
import type { Credential, ProfileKey } from "#auth/credential";
import { Secret } from "#auth/secret";
import {
  EncryptedFileCredentialStore,
  KeychainCredentialStore,
  MemoryCredentialStore,
  createCredentialStore,
} from "#auth/store";
import type { KeychainBackend } from "#auth/store";
import { capture, cleanupTempDirs, makeTempDir, oauthCredential } from "./helpers.js";

afterEach(cleanupTempDirs);

const FAST_KDF = { N: 1024, r: 8, p: 1 };
const keyA: ProfileKey = { providerId: "anthropic", profileId: "work" };
const keyB: ProfileKey = { providerId: "openai", profileId: "work" };
const apiKey = (value: string): Credential => ({ kind: "api_key", key: new Secret(value) });

function memoryKeychain(): KeychainBackend & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: async (service, account) => data.get(`${service}/${account}`) ?? null,
    set: async (service, account, value) => {
      data.set(`${service}/${account}`, value);
    },
    delete: async (service, account) => data.delete(`${service}/${account}`),
  };
}

describe("MemoryCredentialStore", () => {
  it("stores, lists per provider, and deletes", async () => {
    const store = new MemoryCredentialStore();
    await store.set(keyA, apiKey("a"));
    await store.set(keyB, apiKey("b"));
    expect((await store.get(keyA))?.kind).toBe("api_key");
    expect(await store.list("anthropic")).toEqual([keyA]);
    expect(await store.list()).toHaveLength(2);
    expect(await store.delete(keyA)).toBe(true);
    expect(await store.delete(keyA)).toBe(false);
    expect(await store.get(keyA)).toBeUndefined();
  });

  it("rejects malformed profile keys", async () => {
    const store = new MemoryCredentialStore();
    await expect(store.get({ providerId: "", profileId: "x" })).rejects.toMatchObject({
      code: "invalid_credential",
    });
  });
});

describe("resolveCredential", () => {
  it("never falls back implicitly", async () => {
    const store = new MemoryCredentialStore();
    await store.set(keyA, apiKey("a"));
    expect(await resolveCredential(store, undefined)).toEqual({
      ok: false,
      reason: "no_profile_selected",
    });
    expect(await resolveCredential(store, keyB)).toMatchObject({ ok: false, reason: "not_found" });
    expect(await resolveCredential(store, keyA, { providerId: "openai" })).toMatchObject({
      ok: false,
      reason: "provider_mismatch",
    });
    const ok = await resolveCredential(store, keyA, { providerId: "anthropic" });
    expect(ok.ok).toBe(true);
  });
});

describe("EncryptedFileCredentialStore", () => {
  async function newStore(passphrase = "correct horse battery") {
    const dir = await makeTempDir();
    const filePath = join(dir, "nested", "creds.enc");
    const make = (pass = passphrase) =>
      new EncryptedFileCredentialStore({
        filePath,
        passphrase: new Secret(pass),
        kdf: FAST_KDF,
        lock: { pollMs: 5, maxWaitMs: 20_000 },
      });
    return { filePath, make, store: make() };
  }

  it("round-trips every credential kind and never writes plaintext", async () => {
    const { filePath, store, make } = await newStore();
    await store.set(keyA, apiKey("sk-plaintext-canary-value"));
    await store.set(
      keyB,
      oauthCredential({
        accessToken: new Secret("access-plain-xyz"),
        refreshToken: new Secret("refresh-plain-xyz"),
      }),
    );
    await store.set(
      { providerId: "aws", profileId: "prod" },
      { kind: "cloud", fields: { accessKeyId: new Secret("AKIA-plain-id") } },
    );

    const raw = await readFile(filePath, "utf8");
    for (const leaked of [
      "sk-plaintext-canary-value",
      "access-plain-xyz",
      "refresh-plain-xyz",
      "AKIA-plain-id",
      "api_key",
    ]) {
      expect(raw).not.toContain(leaked);
    }

    const reopened = make();
    const a = await reopened.get(keyA);
    expect(a?.kind === "api_key" && a.key.reveal()).toBe("sk-plaintext-canary-value");
    const b = await reopened.get(keyB);
    expect(b?.kind === "oauth" && b.refreshToken?.reveal()).toBe("refresh-plain-xyz");
    const c = await reopened.get({ providerId: "aws", profileId: "prod" });
    expect(c?.kind === "cloud" && c.fields["accessKeyId"]?.reveal()).toBe("AKIA-plain-id");
    expect(await reopened.list()).toHaveLength(3);
    expect(await reopened.delete(keyA)).toBe(true);
    expect(await make().get(keyA)).toBeUndefined();
  });

  it("uses a fresh IV per write, keeps the salt, and leaves no temp or lock files", async () => {
    const { filePath, store } = await newStore();
    await store.set(keyA, apiKey("one"));
    const first = JSON.parse(await readFile(filePath, "utf8")) as {
      iv: string;
      salt: string;
      ct: string;
    };
    await store.set(keyA, apiKey("one"));
    const second = JSON.parse(await readFile(filePath, "utf8")) as {
      iv: string;
      salt: string;
      ct: string;
    };
    expect(second.iv).not.toBe(first.iv);
    expect(second.ct).not.toBe(first.ct);
    expect(second.salt).toBe(first.salt);
    expect(await readdir(dirname(filePath))).toEqual(["creds.enc"]);
  });

  it.skipIf(process.platform === "win32")(
    "creates the file 0600 and the directory 0700",
    async () => {
      const { filePath, store } = await newStore();
      await store.set(keyA, apiKey("x"));
      expect((await stat(filePath)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(filePath))).mode & 0o077).toBe(0);
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses to read a group/world-readable file",
    async () => {
      const { filePath, store } = await newStore();
      await store.set(keyA, apiKey("x"));
      await chmod(filePath, 0o640);
      expect(await capture(store.get(keyA))).toMatchObject({ code: "store_insecure_permissions" });
      await chmod(filePath, 0o604);
      expect(await capture(store.list())).toMatchObject({ code: "store_insecure_permissions" });
    },
  );

  it("detects tampering with ciphertext, tag and IV", async () => {
    for (const field of ["ct", "tag", "iv"] as const) {
      const { filePath, store, make } = await newStore();
      await store.set(keyA, apiKey("secret-value"));
      const envelope = JSON.parse(await readFile(filePath, "utf8")) as Record<string, string>;
      const bytes = Buffer.from(envelope[field] ?? "", "base64");
      bytes[0] = (bytes[0] ?? 0) ^ 0xff;
      envelope[field] = bytes.toString("base64");
      await writeFile(filePath, JSON.stringify(envelope), { mode: 0o600 });
      expect(await capture(make().get(keyA))).toMatchObject({ code: "store_corrupt" });
    }
  });

  it("fails with store_corrupt for a wrong passphrase and for garbage", async () => {
    const { filePath, store, make } = await newStore();
    await store.set(keyA, apiKey("v"));
    expect(await capture(make("wrong").get(keyA))).toMatchObject({ code: "store_corrupt" });
    await writeFile(filePath, "not json", { mode: 0o600 });
    expect(await capture(make().get(keyA))).toMatchObject({ code: "store_corrupt" });
  });

  it("serialises concurrent writers from separate instances without losing updates", async () => {
    const { make } = await newStore();
    const a = make();
    const b = make();
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        (i % 2 === 0 ? a : b).set({ providerId: "p", profileId: `n${i}` }, apiKey(`k${i}`)),
      ),
    );
    expect(await a.list("p")).toHaveLength(10);
  });

  it("rejects an empty passphrase", () => {
    expect(
      () =>
        new EncryptedFileCredentialStore({
          filePath: "/tmp/never-created",
          passphrase: new Secret(""),
          kdf: FAST_KDF,
        }),
    ).toThrow();
  });
});

describe("KeychainCredentialStore", () => {
  it("round-trips through the injected backend and maintains an index", async () => {
    const backend = memoryKeychain();
    const store = new KeychainCredentialStore(backend, "svc");
    await store.set(keyA, apiKey("kc-secret"));
    await store.set(keyB, apiKey("kc-secret-2"));
    const got = await store.get(keyA);
    expect(got?.kind === "api_key" && got.key.reveal()).toBe("kc-secret");
    expect(await store.list("openai")).toEqual([keyB]);
    expect(await store.delete(keyA)).toBe(true);
    expect(await store.list()).toEqual([keyB]);
    expect(await store.get(keyA)).toBeUndefined();
  });

  it("maps backend failures to store_unavailable", async () => {
    const failing: KeychainBackend = {
      get: async () => {
        throw new Error("locked");
      },
      set: async () => {
        throw new Error("locked");
      },
      delete: async () => {
        throw new Error("locked");
      },
    };
    const store = new KeychainCredentialStore(failing);
    expect(await capture(store.get(keyA))).toMatchObject({ code: "store_unavailable" });
    expect((await store.probe()).ok).toBe(false);
  });
});

describe("createCredentialStore", () => {
  it("prefers a working keychain without warnings", async () => {
    const dir = await makeTempDir();
    const created = await createCredentialStore({
      keychain: memoryKeychain(),
      filePath: join(dir, "c.enc"),
    });
    expect(created.backend).toBe("keychain");
    expect(created.warnings).toEqual([]);
  });

  it("falls back to the encrypted file with an explanation when the keychain fails", async () => {
    const dir = await makeTempDir();
    const broken: KeychainBackend = {
      get: async () => {
        throw new Error("no dbus");
      },
      set: async () => {
        throw new Error("no dbus");
      },
      delete: async () => {
        throw new Error("no dbus");
      },
    };
    const created = await createCredentialStore({
      keychain: broken,
      filePath: join(dir, "c.enc"),
      passphrase: new Secret("pass-phrase"),
      kdf: FAST_KDF,
    });
    expect(created.backend).toBe("encrypted_file");
    expect(created.warnings).toHaveLength(1);
    expect(created.warnings[0]).toContain("keychain");
    await created.store.set(keyA, apiKey("v"));
    expect((await created.store.get(keyA))?.kind).toBe("api_key");
  });

  it("refuses plaintext when there is neither keychain nor passphrase", async () => {
    const dir = await makeTempDir();
    expect(await capture(createCredentialStore({ filePath: join(dir, "c.enc") }))).toMatchObject({
      code: "store_unavailable",
    });
  });
});
