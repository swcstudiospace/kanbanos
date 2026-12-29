import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSharedKanbanOSCredentialStore } from "../src/auth/shared-credentials.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const cipher = {
  encrypt: async (value: string) => `test:${value}`,
  decrypt: async (value: string) => value.slice("test:".length),
};

// 桌面 Main 把 Substrate 凭据放在同一文件里；CLI 即使按客户端给的键名也读不到、改不了。
describe("shared credential store", () => {
  it("refuses substrate:* keys, however they are padded", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kanbanos-cli-substrate-"));
    directories.push(directory);
    const path = join(directory, "credentials.json");
    await writeFile(path, JSON.stringify({ "substrate:token": "test:secret-token" }), {
      mode: 0o600,
    });
    const store = createSharedKanbanOSCredentialStore({
      env: { KANBANOS_CREDENTIALS_FILE: path },
      cipher,
    });
    for (const key of ["substrate:token", " substrate:token", "\ufeffsubstrate:token"]) {
      await expect(store.load(key)).rejects.toThrow("reserved");
      await expect(store.updateMany({ [key]: null })).rejects.toThrow("reserved");
    }
  });
});
