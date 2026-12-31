import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { CONNECTOR_IDS } from "../src/contract.js";
import { parseConnectorLock } from "../src/manifest.js";

const LOCK = fileURLToPath(new URL("../../../connectors/connectors.lock.json", import.meta.url));

function lock(connectors: unknown[]): string {
  return JSON.stringify({ version: 1, connectors });
}

function entry(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    displayName: id,
    submodulePath: `connectors/${id}`,
    url: "https://example.invalid/x.git",
    pinnedSha: "b".repeat(40),
    license: "AGPL-3.0-only",
    runtimes: ["node"],
    checkoutMarker: "m",
    codeCommands: [],
    commandDirs: [],
    ...overrides,
  };
}

const allConnectors = (): Record<string, unknown>[] => CONNECTOR_IDS.map((id) => entry(id));

describe("connectors.lock.json", () => {
  it("the committed lock parses and covers exactly the six connectors, builtin and non-removable", async () => {
    const manifests = parseConnectorLock(await readFile(LOCK, "utf8"));
    expect(manifests.map((m) => m.id).sort()).toEqual([...CONNECTOR_IDS].sort());
    for (const m of manifests) {
      expect(m.builtin).toBe(true);
      expect(m.removable).toBe(false);
      expect(m.defaultEnabled && m.userToggleable).toBe(true);
    }
  });

  it("rejects a missing connector, an unknown id, a duplicate and a malformed SHA", () => {
    expect(() => parseConnectorLock(lock(allConnectors().slice(1)))).toThrow(/missing connectors: core/);
    expect(() => parseConnectorLock(lock([...allConnectors(), entry("bogus")]))).toThrow(/unknown connector id "bogus"/);
    expect(() => parseConnectorLock(lock([...allConnectors(), entry("core")]))).toThrow(/duplicate connector id "core"/);
    expect(() => parseConnectorLock(lock([entry("core", { pinnedSha: "abc" }), ...allConnectors().slice(1)]))).toThrow(/40-char/);
  });

  it("requires at least one runtime and validates per-runtime minimums", () => {
    const rest = allConnectors().slice(1);
    expect(() => parseConnectorLock(lock([entry("core", { runtimes: [] }), ...rest]))).toThrow(/at least one runtime/);
    expect(() => parseConnectorLock(lock([entry("core", { runtimeMinimums: { bun: "1.0" } }), ...rest]))).toThrow(/not one of the connector's runtimes/);
    expect(() => parseConnectorLock(lock([entry("core", { runtimeMinimums: { node: "latest" } }), ...rest]))).toThrow(/must be a version/);
    const [core] = parseConnectorLock(lock([entry("core", { runtimeMinimums: { node: "24.0" } }), ...rest]));
    expect(core?.runtimeMinimums).toEqual({ node: "24.0" });
  });

  it("rejects paths that escape the submodule and unknown runtimes", () => {
    for (const bad of ["../x", "/abs", "C:\\x", "a\\..\\b", "a//b", "a/../b"]) {
      expect(() => parseConnectorLock(lock([entry("core", { checkoutMarker: bad }), ...allConnectors().slice(1)]))).toThrow(/relative POSIX path/);
    }
    expect(() => parseConnectorLock(lock([entry("core", { runtimes: ["ruby"] }), ...allConnectors().slice(1)]))).toThrow(/unknown runtime "ruby"/);
  });
});
