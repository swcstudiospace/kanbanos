import { createConnectorAdapter } from "../src/adapter.js";
import type { AdapterDeps } from "../src/adapter.js";
import type { ConnectorId, ConnectorManifest } from "../src/contract.js";
import type { Exec } from "../src/prerequisites.js";

export const SHA = "a".repeat(40);

export function manifest(id: ConnectorId, overrides: Partial<ConnectorManifest> = {}): ConnectorManifest {
  return {
    id,
    displayName: id,
    submodulePath: `connectors/${id}`,
    url: `https://example.invalid/${id}.git`,
    pinnedSha: SHA,
    license: "AGPL-3.0-only",
    runtimes: ["node"],
    runtimeMinimums: {},
    builtin: true,
    removable: false,
    defaultEnabled: true,
    userToggleable: true,
    checkoutMarker: "marker.txt",
    requiredPaths: [],
    codeCommands: [],
    commandDirs: [],
    ...overrides,
  };
}

export interface FakeFs {
  readonly files: Map<string, string>;
}

/** Fake deps: files live in a map, `exec` answers from a table keyed by `command arg0`. */
export function fakeDeps(
  fs: FakeFs,
  answers: Record<string, { code: number | null; stdout?: string }> = {},
  now = new Date("2026-01-01T00:00:00Z"),
): AdapterDeps {
  const exec: Exec = async (command, args) => {
    const key = `${command} ${args.find((a) => a === "--version" || a === "rev-parse") ?? args[0] ?? ""}`;
    const answer = answers[key] ?? { code: null };
    return { code: answer.code, stdout: answer.stdout ?? "", stderr: "" };
  };
  return {
    exec,
    now: () => now,
    exists: async (path) => fs.files.has(path) || [...fs.files.keys()].some((f) => f.startsWith(`${path}/`)),
    listDir: async (path) =>
      [...fs.files.keys()].filter((f) => f.startsWith(`${path}/`) && !f.slice(path.length + 1).includes("/")).map((f) => f.slice(path.length + 1)),
    readText: async (path) => {
      const text = fs.files.get(path);
      if (text === undefined) throw new Error(`ENOENT ${path}`);
      return text;
    },
  };
}

export function adapterFor(id: ConnectorId, deps: AdapterDeps, overrides: Partial<ConnectorManifest> = {}) {
  return createConnectorAdapter(manifest(id, overrides), deps);
}
