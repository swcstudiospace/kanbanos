import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCredentialService } from "@kanbanos/services/node";

// 根因回归：凭据库按 trim 后的键读写；按原始键名拦截时，前导空白即可读出 substrate:token。
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "kanbanos-substrate-credential-"));
  vi.stubEnv("KANBANOS_CREDENTIALS_FILE", join(directory, "credentials.json"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

const cipherProvider = {
  encrypt: async (value: string) => `test:${value}`,
  decrypt: async (value: string) => value.slice("test:".length),
};

it("only the owning instance reads or changes substrate:* keys, however the key is padded", async () => {
  const owner = createCredentialService({ cipherProvider, ownsSubstrateKeys: true });
  const shared = createCredentialService({ cipherProvider });
  await owner.save("substrate:token", "secret-token");

  for (const key of [
    "substrate:token",
    " substrate:token",
    "\t\nsubstrate:token\u00a0",
    "\ufeffsubstrate:token",
  ]) {
    await expect(shared.load(key)).rejects.toThrow("reserved");
    await expect(shared.save(key, "other")).rejects.toThrow("reserved");
    await expect(shared.delete(key)).rejects.toThrow("reserved");
    await expect(shared.loadMany([key])).rejects.toThrow("reserved");
    await expect(shared.updateMany({ [key]: null })).rejects.toThrow("reserved");
    await expect(shared.saveIfAbsent(key, "other")).rejects.toThrow("reserved");
  }
  await expect(owner.load("substrate:token")).resolves.toBe("secret-token");

  await shared.save("other:key", "value");
  await expect(shared.load(" other:key")).resolves.toBe("value");
});
