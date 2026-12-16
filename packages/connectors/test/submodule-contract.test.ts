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

describe("slash commands from the real pins", async () => {
  const manifests = await loadConnectorManifests(join(ROOT, "connectors/connectors.lock.json"));
  const present = manifests.every((m) => existsSync(join(ROOT, m.submodulePath, m.checkoutMarker)));

  it.skipIf(!present)("/realm resolves to exactly one bare owner and every connector keeps a qualified copy", async () => {
    const { createConnectorAdapter } = await import("../src/adapter.js");
    const { aggregateSlashCommands } = await import("../src/collisions.js");
    const ctx = { repoRoot: ROOT, signal: new AbortController().signal };
    const entries = await Promise.all(
      manifests.map(async (manifest) => {
        const surface = await createConnectorAdapter(manifest).surface(ctx);
        const status = { state: "ready" as const, reasons: [], checkedAt: "t" };
        return [manifest.id, { manifest, status, surface }] as const;
      }),
    );
    const snapshot = Object.fromEntries(entries) as unknown as Parameters<typeof aggregateSlashCommands>[0];
    const { commands, collisions } = aggregateSlashCommands(snapshot, { builtinNames: new Set(["help", "mcp"]) });
    expect(commands.filter((c) => c.bare === "realm").map((c) => c.connector)).toEqual(["swarm"]);
    expect(collisions.find((c) => c.name === "realm")).toMatchObject({ winner: "swarm", reason: "ownership" });
    expect(commands.some((c) => c.bare === "gsd-poteto" && c.connector === "core")).toBe(true);
  });
});
