import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { loadConnectorManifests } from "../src/manifest.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * Drift guard: every code-registered command the lock file claims must still appear in the pinned
 * checkout's source. Runs only where submodules are checked out (CI uses recursive checkout).
 */
describe("pinned submodules match the lock file", async () => {
  const manifests = await loadConnectorManifests(join(ROOT, "connectors/connectors.lock.json"));
  for (const manifest of manifests) {
    const checkedOut = existsSync(join(ROOT, manifest.submodulePath, manifest.checkoutMarker));
    for (const command of manifest.codeCommands) {
      it.skipIf(!checkedOut)(`${manifest.id}: "${command.name}" is registered in ${command.source}`, async () => {
        const source = await readFile(join(ROOT, manifest.submodulePath, command.source), "utf8");
        expect(source).toContain(`"${command.name}"`);
      });
    }
    it.skipIf(!checkedOut)(`${manifest.id}: command directories exist`, () => {
      for (const dir of manifest.commandDirs) {
        expect(existsSync(join(ROOT, manifest.submodulePath, dir))).toBe(true);
      }
    });
  }
});
