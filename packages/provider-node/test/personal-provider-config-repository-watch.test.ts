import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ModelConfigRules, ProviderConfigMap } from "@kanbanos/provider";
import { afterEach, describe, expect, it } from "vitest";

import { encodeProviderConfigFile } from "../src/provider-config-file-codec.js";
import { NodePersonalProviderConfigRepository } from "../src/personal-provider-config-repository.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const encodeFile = (providerOrder?: string[]): string =>
  JSON.stringify(
    encodeProviderConfigFile({
      providers: ProviderConfigMap.empty(),
      models: ModelConfigRules.empty(),
      ...(providerOrder === undefined ? {} : { providerOrder }),
    }),
    null,
    2,
  );

describe("W3 proof: personal provider config repository fs.watch", () => {
  it("surfaces an external atomic-rename write via the watcher, far inside the poll cadence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "w3-proof-provider-"));
    dirs.push(dir);
    const filePath = join(dir, "personal-provider-config.json");
    writeFileSync(filePath, encodeFile());
    // 60s 轮询：若 watch 没接管，变更要等最多 60s；watch 路径应在亚秒级到达。
    const repository = new NodePersonalProviderConfigRepository({
      filePath,
      pollingIntervalMs: 60_000,
    });
    try {
      await repository.read();
      const changed = new Promise<string>((resolve) => {
        const unsubscribe = repository.onDidChange((reason) => {
          unsubscribe();
          resolve(reason);
        });
      });
      const startedAt = Date.now();
      const staging = join(dir, ".tmp-write");
      writeFileSync(staging, encodeFile([]));
      const { renameSync } = await import("node:fs");
      renameSync(staging, filePath);
      await expect(changed).resolves.toBe("poll-changed");
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    } finally {
      repository.dispose();
    }
  });
});
