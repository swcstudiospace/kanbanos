import { join } from "node:path";

import { CONNECTOR_IDS } from "@kanbanos/connectors";
import type { AdapterDeps, Exec } from "@kanbanos/connectors";
import type { Logger } from "@kanbanos/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  collectConnectorDisableAttempts,
  CONNECTOR_ROOT_PRIORITY_BASE,
  resolveConnectorsRoot,
  startConnectorBoot,
} from "../src/connectors-boot/index.js";

const ROOT = "/repo";
const SHAS: Record<string, string> = {
  core: "a".repeat(40),
  swarm: "b".repeat(40),
  substrate: "c".repeat(40),
  ultrathink: "d".repeat(40),
  realm: "e".repeat(40),
  cosmo: "f".repeat(40),
};

function lockText(): string {
  const connector = (
    id: string,
    extra: Record<string, unknown>,
  ): Record<string, unknown> => ({
    id,
    displayName: id,
    submodulePath: `connectors/${id}`,
    url: `https://example.invalid/${id}.git`,
    license: "AGPL-3.0-only",
    pinnedSha: SHAS[id],
    checkoutMarker: "marker.txt",
    codeCommands: [],
    commandDirs: [],
    requiredPaths: [],
    ...extra,
  });
  return JSON.stringify({
    version: 1,
    connectors: [
      connector("core", {
        runtimes: ["python", "node"],
        runtimeMinimums: { python: "3.11", node: "24.0" },
        checkoutMarker: "omp-plugin/commands/gsd-poteto.md",
        commandDirs: ["gsd-core/commands/gsd", "omp-plugin/commands"],
        requiredPaths: ["gsd-core/commands/gsd/add-tests.md"],
      }),
      connector("swarm", {
        runtimes: ["python", "bun"],
        runtimeMinimums: { python: "3.12", bun: "1.1" },
        codeCommands: [
          { name: "swarm", source: "omp/src/index.ts" },
          { name: "realm", source: "omp/src/index.ts" },
        ],
      }),
      connector("substrate", {
        runtimes: ["bun"],
        runtimeMinimums: { bun: "1.4.0" },
        codeCommands: [{ name: "substrate", source: "packages/projector/omp/substrate-status.ts" }],
      }),
      connector("ultrathink", {
        runtimes: ["bun"],
        runtimeMinimums: { bun: "1.2" },
        commandDirs: ["commands"],
      }),
      connector("realm", {
        runtimes: ["node"],
        runtimeMinimums: { node: "22.13" },
        codeCommands: [{ name: "realm-up", source: "src/omp/plugin.ts" }],
      }),
      connector("cosmo", {
        runtimes: ["node"],
        runtimeMinimums: { node: "24.0" },
        checkoutMarker: "cosmo_host/lib/cosmo_host/tool_catalogue.ex",
      }),
    ],
  });
}

function fakeFiles(): Map<string, string> {
  const files = new Map<string, string>();
  const at = (relative: string, text = ""): void => {
    files.set(join(ROOT, relative), text);
  };
  // 只有自带 `.git` 的检出才按 `git rev-parse` 校验 pin（fakeExec 的 git 应答）。
  for (const id of ["core", "swarm", "substrate", "ultrathink", "realm", "cosmo"]) at(`connectors/${id}/.git`);
  at("connectors/core/omp-plugin/commands/gsd-poteto.md", "---\ndescription: Run GSD poteto\n---\n");
  at("connectors/core/gsd-core/commands/gsd/add-tests.md", "---\ndescription: Add tests\n---\n");
  at("connectors/swarm/marker.txt");
  at("connectors/substrate/marker.txt");
  at("connectors/ultrathink/marker.txt");
  at("connectors/ultrathink/commands/realm.md", "---\ndescription: Ultrathink realm copy\n---\n");
  at("connectors/ultrathink/commands/ultrathink-on.md", "---\ndescription: Ultrathink on\n---\n");
  at("connectors/realm/marker.txt");
  at("connectors/cosmo/cosmo_host/lib/cosmo_host/tool_catalogue.ex");
  return files;
}

function fakeExec(hangConnector?: string): Exec {
  return async (command, args) => {
    if (command === "git") {
      const dir = args.find((arg) => arg.startsWith(join(ROOT, "connectors")));
      const id = dir?.split("/").pop() ?? "";
      if (id === hangConnector) return new Promise(() => undefined);
      return { code: 0, stdout: `${SHAS[id] ?? ""}\n`, stderr: "" };
    }
    if (command === "python3" || command === "python")
      return { code: 0, stdout: "Python 3.12.1\n", stderr: "" };
    if (command === "node") return { code: 0, stdout: "v24.1.0\n", stderr: "" };
    if (command === "bun") return { code: 0, stdout: "1.4.0\n", stderr: "" };
    return { code: null, stdout: "", stderr: "" };
  };
}

function fakeAdapterDeps(files: Map<string, string>, hangConnector?: string): AdapterDeps {
  return {
    exec: fakeExec(hangConnector),
    now: () => new Date("2026-01-01T00:00:00Z"),
    exists: async (path) =>
      files.has(path) || [...files.keys()].some((file) => file.startsWith(`${path}/`)),
    listDir: async (path) =>
      [...files.keys()]
        .filter((file) => file.startsWith(`${path}/`) && !file.slice(path.length + 1).includes("/"))
        .map((file) => file.slice(path.length + 1)),
    readText: async (path) => {
      const text = files.get(path);
      if (text === undefined) throw new Error(`ENOENT ${path}`);
      return text;
    },
  };
}

interface LogRecord {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly message: string;
  readonly context?: Record<string, unknown>;
}

function fakeLogger(): { logger: Logger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  const logger: Logger = {
    debug: (message, context) => records.push({ level: "debug", message, context }),
    info: (message, context) => records.push({ level: "info", message, context }),
    warn: (message, context) => records.push({ level: "warn", message, context }),
    error: (message, _error, context) => records.push({ level: "error", message, context }),
    child: () => logger,
  };
  return { logger, records };
}

function boot(options: Parameters<typeof startConnectorBoot>[0]) {
  return startConnectorBoot(options);
}

function depsFor(files: Map<string, string>, hangConnector?: string) {
  return {
    adapterDeps: fakeAdapterDeps(files, hangConnector),
    readTextFile: async (path: string) => {
      if (path === join(ROOT, "connectors/connectors.lock.json")) return lockText();
      throw new Error(`ENOENT ${path}`);
    },
    pathExists: async (path: string) =>
      path === join(ROOT, "connectors/connectors.lock.json") || files.has(path),
  };
}

describe("startConnectorBoot", () => {
  it("builds the registry from the lock and discovers connector surfaces", async () => {
    const files = fakeFiles();
    const { logger, records } = fakeLogger();
    const handle = boot({ connectorsRoot: ROOT, logger, deps: depsFor(files) });
    const state = await handle.ready;
    expect(state.kind).toBe("active");
    const snapshot = handle.snapshot();
    if (snapshot === undefined) throw new Error("snapshot missing after ready");
    expect(CONNECTOR_IDS.map((id) => snapshot[id].status.state)).toEqual(Array(CONNECTOR_IDS.length).fill("ready"));
    expect(snapshot.core.surface.slashCommands.map((command) => command.name)).toContain("gsd-poteto");
    expect(records.some((record) => record.context?.event === "kanbanos.connectors.registered")).toBe(true);
    expect(
      records.filter((record) => record.context?.event === "kanbanos.connectors.state"),
    ).toHaveLength(CONNECTOR_IDS.length);
  });

  it("a single-executable build does not search for connectors", async () => {
    const getBuiltinModule = process.getBuiltinModule.bind(process);
    const sea = vi.spyOn(process, "getBuiltinModule").mockImplementation(((id: string) =>
      id === "node:sea"
        ? { isSea: () => true }
        : getBuiltinModule(id)) as typeof process.getBuiltinModule);
    try {
      const { logger } = fakeLogger();
      // ROOT 自带锁：非 SEA 时会被采信。
      const handle = boot({ env: {}, moduleDir: ROOT, logger, deps: depsFor(fakeFiles()) });
      expect((await handle.ready).kind).toBe("unavailable");
    } finally {
      sea.mockRestore();
    }
  });

  it("does not block startup while a probe hangs", async () => {
    const files = fakeFiles();
    const { logger } = fakeLogger();
    const handle = boot({
      connectorsRoot: ROOT,
      logger,
      probeTimeoutMs: 60_000,
      deps: depsFor(files, "swarm"),
    });
    // startConnectorBoot returned synchronously; let the async lock load settle
    // (microtasks/macrotasks only — the hung swarm probe can never settle).
    for (let i = 0; i < 50 && handle.snapshot() === undefined; i++) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 0));
    }
    expect(handle.state().kind).toBe("starting");
    const snapshot = handle.snapshot();
    if (snapshot === undefined) throw new Error("registry should exist once the lock is loaded");
    expect(CONNECTOR_IDS.map((id) => snapshot[id].status.state)).toEqual(Array(CONNECTOR_IDS.length).fill("starting"));
  });

  it("reports unavailable with remediation when the connectors root is absent", async () => {
    const { logger, records } = fakeLogger();
    const handle = boot({
      env: { KANBANOS_CONNECTORS_ROOT: "/packaged/without/connectors" },
      moduleDir: "/elsewhere/module",
      logger,
      deps: {
        adapterDeps: fakeAdapterDeps(new Map()),
        readTextFile: async () => {
          throw new Error("ENOENT");
        },
        pathExists: async () => false,
      },
    });
    const state = await handle.ready;
    expect(state.kind).toBe("unavailable");
    if (state.kind === "unavailable") {
      expect(state.reason).toContain("KANBANOS_CONNECTORS_ROOT");
      expect(state.remediation).toContain("KANBANOS_CONNECTORS_ROOT");
    }
    expect(handle.snapshot()).toBeUndefined();
    expect(handle.commandRoots()).toEqual([]);
    expect(records.some((record) => record.context?.event === "kanbanos.connectors.unavailable")).toBe(true);
  });

  it("applies disable requests from env and flags as user toggles; the other connector stays ready", async () => {
    const files = fakeFiles();
    const { logger, records } = fakeLogger();
    const handle = boot({
      connectorsRoot: ROOT,
      env: { KANBANOS_DISABLE_CONNECTORS: "core, swarm", KANBANOS_CONNECTOR_REALM_DISABLED: "true" },
      argv: ["--disable-connector=ultrathink"],
      logger,
      deps: depsFor(files),
    });
    const state = await handle.ready;
    expect(state.kind).toBe("active");
    const snapshot = handle.snapshot();
    if (snapshot === undefined) throw new Error("snapshot missing after ready");
    expect(CONNECTOR_IDS.map((id) => snapshot[id].status.state)).toEqual(
      CONNECTOR_IDS.map((id) => (id === "substrate" || id === "cosmo" ? "ready" : "disabled")),
    );
    const applied = records
      .filter((record) => record.context?.event === "kanbanos.connectors.toggle_applied")
      .map((record) => record.context?.connectorId);
    expect(applied).toEqual(expect.arrayContaining(["core", "swarm", "realm", "ultrathink"]));
  });

  it("re-probes a failing connector on a short backoff instead of waiting the steady interval", async () => {
    const files = fakeFiles();
    const { logger } = fakeLogger();
    const deps = depsFor(files);
    const baseExec = deps.adapterDeps.exec;
    let swarmDown = true;
    const adapterDeps: AdapterDeps = {
      ...deps.adapterDeps,
      exec: async (...args: Parameters<Exec>) => {
        const [command, commandArgs] = args;
        if (swarmDown && command === "git" && commandArgs.some((arg) => arg.endsWith("connectors/swarm"))) {
          throw new Error("daemon not up");
        }
        return baseExec(...args);
      },
    };
    // Steady cadence is a minute: only the failure backoff can recover swarm inside this test.
    const handle = boot({
      connectorsRoot: ROOT,
      logger,
      deps: { ...deps, adapterDeps },
      refreshIntervalMs: 60_000,
      failureRetryInitialMs: 20,
    });
    try {
      await handle.ready;
      expect(handle.snapshot()?.swarm.status.state).not.toBe("ready");
      swarmDown = false;
      for (let i = 0; i < 100 && handle.snapshot()?.swarm.status.state !== "ready"; i++) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      }
      expect(handle.snapshot()?.swarm.status.state).toBe("ready");
    } finally {
      handle.close();
    }
  });

  it("re-enables a disabled connector through the handle and re-probes it", async () => {
    const files = fakeFiles();
    const { logger } = fakeLogger();
    const handle = boot({ connectorsRoot: ROOT, argv: ["--disable-connector=realm"], logger, deps: depsFor(files) });
    await handle.ready;
    expect(handle.snapshot()?.realm.status.state).toBe("disabled");
    handle.setEnabled("realm", true, "slash:/realm-on");
    await handle.refresh();
    expect(handle.snapshot()?.realm.status.state).toBe("ready");
  });
});

describe("connector roots", () => {
  it("places command and skill roots ahead of configured and user roots, Core first", async () => {
    const files = fakeFiles();
    const { logger } = fakeLogger();
    const handle = boot({ connectorsRoot: ROOT, logger, deps: depsFor(files) });
    await handle.ready;
    const commandRoots = handle.commandRoots();
    expect(commandRoots.map((root) => root.path)).toEqual([
      join(ROOT, "connectors/core/gsd-core/commands/gsd"),
      join(ROOT, "connectors/core/omp-plugin/commands"),
      join(ROOT, "connectors/ultrathink/commands"),
    ]);
    // Adapters assign priority 10 to the first configured root and 30 to the first
    // user root; every connector root must sort ahead of both.
    expect(commandRoots.every((root) => root.priority < 10)).toBe(true);
    expect(commandRoots[0]?.priority).toBe(CONNECTOR_ROOT_PRIORITY_BASE);
    const skillRoots = handle.skillRoots();
    expect(skillRoots.length).toBeGreaterThan(0);
    expect(skillRoots.every((root) => root.priority < 10)).toBe(true);
    expect(skillRoots[0]?.path).toBe(join(ROOT, "connectors/core/gsd-core/skills"));
  });
});

describe("aggregate", () => {
  it("resolves the /realm collision by ownership and never shadows a KanbanOS built-in", async () => {
    const files = fakeFiles();
    const { logger } = fakeLogger();
    const handle = boot({ connectorsRoot: ROOT, logger, deps: depsFor(files) });
    await handle.ready;
    const result = handle.aggregate(new Set(["gsd-poteto"]));
    if (result === undefined) throw new Error("aggregate missing after ready");
    const realmCommands = result.commands.filter((command) => command.qualified.endsWith(":realm"));
    expect(realmCommands.find((command) => command.connector === "swarm")?.bare).toBe("realm");
    expect(realmCommands.find((command) => command.connector === "ultrathink")?.bare).toBeUndefined();
    expect(result.collisions).toContainEqual(
      expect.objectContaining({ name: "realm", winner: "swarm", reason: "ownership" }),
    );
    expect(result.shadowedBuiltins).toContain("gsd-poteto");
    expect(result.commands.find((command) => command.qualified === "core:gsd-poteto")?.bare).toBeUndefined();
  });
});

describe("collectConnectorDisableAttempts", () => {
  it("collects env, per-connector env and flag attempts with their sources", () => {
    const attempts = collectConnectorDisableAttempts({
      env: { KANBANOS_DISABLE_CONNECTORS: "core,unknownx", KANBANOS_DISABLE_SWARM: "1" },
      argv: ["--disable-connector", "realm", "--no-connectors"],
    });
    expect(attempts).toContainEqual({ id: "core", source: "env:KANBANOS_DISABLE_CONNECTORS" });
    expect(attempts).toContainEqual({ id: "unknownx", source: "env:KANBANOS_DISABLE_CONNECTORS" });
    expect(attempts).toContainEqual({ id: "swarm", source: "env:KANBANOS_DISABLE_SWARM" });
    expect(attempts).toContainEqual({ id: "realm", source: "flag:--disable-connector" });
    expect(
      attempts.filter((attempt) => attempt.source === "flag:--no-connectors").map((attempt) => attempt.id),
    ).toEqual([...CONNECTOR_IDS]);
  });
});

describe("resolveConnectorsRoot", () => {
  it("prefers the env override and otherwise walks the module tree up to the lock", async () => {
    const onlyLock = async (path: string): Promise<boolean> =>
      path === join(ROOT, "connectors/connectors.lock.json");
    await expect(
      resolveConnectorsRoot({
        env: { KANBANOS_CONNECTORS_ROOT: ROOT },
        moduleDir: "/elsewhere/module",
        pathExists: onlyLock,
      }),
    ).resolves.toEqual({ root: ROOT });
    await expect(
      resolveConnectorsRoot({
        env: {},
        moduleDir: join(ROOT, "apps/kanbanos-cli/packages/bootstrap/src/connectors-boot"),
        pathExists: onlyLock,
      }),
    ).resolves.toEqual({ root: ROOT });
    const bad = await resolveConnectorsRoot({
      env: { KANBANOS_CONNECTORS_ROOT: "/bad" },
      moduleDir: "/elsewhere/module",
      pathExists: onlyLock,
    });
    expect(bad.root).toBeUndefined();
    expect(bad.reason).toContain("KANBANOS_CONNECTORS_ROOT");
  });

  it("never adopts a lock from the working directory tree", async () => {
    // Trust rule: resolved roots become scope:"system" roots. A packaged
    // build whose module tree has no lock degrades to unavailable instead
    // of trusting a lock planted in whatever workspace the user opened.
    const cwdOnlyLock = async (path: string): Promise<boolean> =>
      path === "/cwdroot/connectors/connectors.lock.json";
    const result = await resolveConnectorsRoot({
      env: {},
      moduleDir: "/packaged/cli/bootstrap",
      pathExists: cwdOnlyLock,
    });
    expect(result.root).toBeUndefined();
    expect(result.reason).toContain("module directory");
  });
});
