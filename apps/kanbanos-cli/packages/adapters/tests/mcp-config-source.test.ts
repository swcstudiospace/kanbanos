import { EventEmitter } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createDynamicMcpConfigSource } from "../src/mcp/config-source.js";

it("F-3: unfingerprintable (over-budget) snapshot fails closed to pristine restore on handler mutation instead of leaking it", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-fp-budget-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  const big: Record<string, unknown> = {};
  for (let i = 0; i < 2500; i += 1) big[`s${i}`] = { command: "node", args: [String(i)] };
  let cached: never;
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: () => (cached ??= { servers: big } as never),
  });
  try {
    const first = source.getSnapshot();
    // F-3: a handler-only mutation of the oversized (unfingerprintable)
    // handed-out snapshot must fail closed to a pristine restore, not leak.
    (first.servers["s0"] as Record<string, unknown>)["handler"] = () => 1;
    const restored = source.getSnapshot();
    expect((restored.servers["s0"] as Record<string, unknown>)["handler"]).toBeUndefined();
    expect((source.getSnapshot().servers["s0"] as Record<string, unknown>)["handler"]).toBeUndefined(); // F-4: unfingerprintable restored clone is re-proven (re-restored), never served on JSON key alone
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("F-1: unfingerprintable snapshot is served stably (same identity, no per-read notify) until JSON key changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-unfp-stable-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  const big: Record<string, unknown> = {};
  for (let i = 0; i < 2500; i += 1) big[`s${i}`] = { command: "node", args: [String(i)] };
  let cached: never;
  const source = await createDynamicMcpConfigSource({
    configPaths: [config], userConfigPath: config, pluginStorageRoot: join(root, "plugins"), pluginRoots: [], workingDirectory: root,
    prepare: () => (cached ??= { servers: big } as never),
  });
  try {
    let calls = 0;
    source.subscribe(() => { calls += 1; });
    const first = source.getSnapshot();
    expect(source.getSnapshot()).toBe(first);
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(calls).toBe(0);
    (first.servers["s0"] as Record<string, unknown>)["handler"] = () => 1; // JSON-visible: key changes
    const restored = source.getSnapshot();
    expect(restored).not.toBe(first);
    expect((restored.servers["s0"] as Record<string, unknown>)["handler"]).toBeUndefined();
    expect(source.getSnapshot()).toBe(restored);
  } finally { source.close(); await rm(root, { recursive: true, force: true }); }
});

it("F-1: unfingerprintable snapshot with non-memoized prepare is not re-adopted/re-notified per read", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-unfp-nonmemo-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  const big: Record<string, unknown> = {};
  for (let i = 0; i < 2500; i += 1) big[`s${i}`] = { command: "node", args: [String(i)] };
  const source = await createDynamicMcpConfigSource({
    configPaths: [config], userConfigPath: config, pluginStorageRoot: join(root, "plugins"), pluginRoots: [], workingDirectory: root,
    prepare: () => ({ servers: big } as never),
  });
  try {
    let calls = 0;
    source.subscribe(() => { calls += 1; });
    const first = source.getSnapshot();
    expect(source.getSnapshot()).toBe(first);
    expect(source.getSnapshot()).toBe(first);
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(calls).toBe(0);
  } finally { source.close(); await rm(root, { recursive: true, force: true }); }
});

it("F-2: post-clone Base.prototype addition is absent from sealed chain ownKeys/descriptors of restored instances", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-seal-enum-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  class Handler { mode = "pristine"; greet() { return "hi"; } }
  const memoized = { enabled: true, servers: { a: { type: "stdio", command: "node", handler: Handler } as never } };
  const source = await createDynamicMcpConfigSource({
    configPaths: [config], userConfigPath: config, pluginStorageRoot: join(root, "plugins"), pluginRoots: [], workingDirectory: root,
    prepare: () => memoized as never,
  });
  try {
    source.getSnapshot();
    (Handler.prototype as unknown as Record<string, string>).addedLater = "leaked";
    (memoized.servers as unknown as Record<string, unknown>).extra = { type: "stdio", command: "x" };
    const restored = source.getSnapshot() as unknown as { servers: Record<string, { handler: never }> };
    const cls = new (restored.servers.a!.handler as unknown as new () => { greet(): string; addedLater?: string })();
    const sealed = Object.getPrototypeOf(Object.getPrototypeOf(cls)) as object;
    expect(Reflect.ownKeys(sealed)).not.toContain("addedLater");
    expect(Reflect.ownKeys(sealed)).toContain("constructor");
    expect(Reflect.ownKeys(sealed)).toContain("toString"); // enumeration agrees with has/get for Object.prototype members
    expect(Object.getOwnPropertyDescriptor(sealed, "toString")).toBeDefined();
    expect("toString" in cls).toBe(true);
    expect(Object.getOwnPropertyDescriptor(sealed, "addedLater")).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(sealed, "constructor")).toBeDefined();
    expect(Object.getOwnPropertyDescriptor(sealed, "constructor")?.configurable).toBe(false);
    expect(cls.addedLater).toBeUndefined();
    expect("addedLater" in cls).toBe(false);
    expect(cls).toBeInstanceOf(Handler);
  } finally { source.close(); await rm(root, { recursive: true, force: true }); }
});

const { watchers } = vi.hoisted(() => ({ watchers: [] as EventEmitter[] }));
vi.mock("chokidar", () => ({
  watch: () => {
    const watcher = Object.assign(new EventEmitter(), { close: vi.fn(async () => {}) });
    watchers.push(watcher);
    queueMicrotask(() => watcher.emit("ready"));
    return watcher;
  },
}));

it.each([null, undefined, 0])(
  "reloads the watched anchor on raw events with filename %s",
  async (filename) => {
    const root = await mkdtemp(join(tmpdir(), "mcp-raw-event-"));
    const config = join(root, "config.json");
    await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
    const source = await createDynamicMcpConfigSource({
      configPaths: [config],
      userConfigPath: config,
      pluginStorageRoot: join(root, "plugins"),
      pluginRoots: [],
      workingDirectory: root,
    });
    try {
      const changed = Promise.withResolvers<void>();
      source.subscribe(() => {
        if (source.getSnapshot().servers.fresh) changed.resolve();
      });
      await writeFile(config, JSON.stringify({ mcp: { servers: { fresh: { command: "node" } } } }));
      expect(() => {
        for (const watcher of watchers)
          watcher.emit("raw", "change", filename, { watchedPath: root });
      }).not.toThrow();
      await changed.promise;
      expect(source.getSnapshot().servers.fresh).toMatchObject({ command: "node" });
    } finally {
      source.close();
      await rm(root, { recursive: true, force: true });
      watchers.length = 0;
    }
  },
);

it("refreshedSnapshot: prepare re-runs on read when live state flips, without a file change", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-refreshed-snapshot-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  let substrateOn = false;
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: (servers, _pluginServers, enabled) => ({
      enabled,
      servers: substrateOn
        ? { ...servers, substrate: { type: "http", url: "http://127.0.0.1:7410/" } as never }
        : servers,
    }),
  });
  try {
    expect(source.getSnapshot().servers.substrate).toBeUndefined();
    const notified = Promise.withResolvers<void>();
    source.subscribe(() => {
      if (source.getSnapshot().servers.substrate) notified.resolve();
    });
    substrateOn = true;
    expect(source.getSnapshot().servers.substrate).toBeDefined();
    await notified.promise;
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-4: re-entrant refresh during snapshot() retries on a microtask and notifies without a further read", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-reentrant-refresh-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  let substrateOn = false;
  let armed = false;
  let source: Awaited<ReturnType<typeof createDynamicMcpConfigSource>>;
  source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: (servers, _pluginServers, enabled) => {
      const wasOn = substrateOn;
      if (armed) {
        armed = false;
        substrateOn = true;
        source.getSnapshot(); // re-entrant: must be retried, not dropped
      }
      return {
        enabled,
        servers: wasOn
          ? { ...servers, substrate: { type: "http", url: "http://127.0.0.1:7410/" } as never }
          : servers,
      };
    },
  });
  try {
    const notified = Promise.withResolvers<void>();
    source.subscribe(() => {
      if (source.getSnapshot().servers.substrate) notified.resolve();
    });
    armed = true;
    source.getSnapshot(); // outer refresh captures the pre-flip snapshot
    await notified.promise; // resolved by the microtask retry alone
    expect(source.getSnapshot().servers.substrate).toBeDefined();
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-6: re-entrant refresh returning the cached snapshot still schedules the pending retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-reentrant-cached-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  let substrateOn = false;
  let armed = false;
  let source: Awaited<ReturnType<typeof createDynamicMcpConfigSource>>;
  const cached = { enabled: true, servers: {} } as never;
  source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: (servers, _pluginServers, enabled) => {
      if (armed) {
        armed = false;
        source.getSnapshot(); // re-entrant: sets refreshPending
        substrateOn = true;
        return cached; // identical to lastRawSnapshot: must not bypass the retry
      }
      return substrateOn
        ? { enabled, servers: { ...servers, substrate: { type: "http", url: "http://127.0.0.1:7410/" } as never } }
        : cached;
    },
  });
  try {
    const notified = Promise.withResolvers<void>();
    source.subscribe(() => {
      if (source.getSnapshot().servers.substrate) notified.resolve();
    });
    armed = true;
    source.getSnapshot();
    await notified.promise;
    expect(source.getSnapshot().servers.substrate).toBeDefined();
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-3/F-4: prepare failure strips a stale non-stdio substrate entry from the last-good snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-stale-substrate-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  let broken = false;
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: (servers, _pluginServers, enabled) => {
      if (broken) throw new Error("prepare boom");
      return { enabled, servers: { ...servers, substrate: { type: "http", url: "http://127.0.0.1:7410/" } as never } };
    },
  });
  try {
    expect(source.getSnapshot().servers.substrate).toBeDefined();
    broken = true;
    expect(source.getSnapshot().servers.substrate).toBeUndefined();
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-3: same memoized prepare object is republished after a prepare-failure strip", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-memo-strip-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  let broken = false;
  const memoized = { enabled: true, servers: { substrate: { type: "http", url: "http://127.0.0.1:7410/" } as never } };
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: (_servers, _pluginServers, _enabled) => {
      if (broken) throw new Error("prepare boom");
      return memoized as never;
    },
  });
  try {
    expect(source.getSnapshot().servers.substrate).toBeDefined();
    broken = true;
    expect(source.getSnapshot().servers.substrate).toBeUndefined();
    broken = false;
    expect(source.getSnapshot().servers.substrate).toBeDefined();
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it.each([
  "http://[::ffff:127.0.0.1]:7410/",
  "http://[::ffff:7f00:1]:7410/",
  "http://[0:0:0:0:0:ffff:7f00:1]:7410/",
  "http://localhost..:7410/",
  "http://foo.localhost..:7410/",
])("F-3: prepare failure strips stale substrate entry with loopback spelling %s", async (url) => {
  const root = await mkdtemp(join(tmpdir(), "mcp-stale-spelling-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  let broken = false;
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: (servers, _pluginServers, enabled) => {
      if (broken) throw new Error("prepare boom");
      return { enabled, servers: { ...servers, substrate: { type: "http", url } as never } };
    },
  });
  try {
    expect(source.getSnapshot().servers.substrate).toBeDefined();
    broken = true;
    expect(source.getSnapshot().servers.substrate).toBeUndefined();
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("prepare failure strips a URL-less http substrate entry (bearer-stripped survivor reaching defaulted 7410)", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-stale-urlless-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  let broken = false;
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: (servers, _pluginServers, enabled) => {
      if (broken) throw new Error("prepare boom");
      return { enabled, servers: { ...servers, substrate: { type: "http" } as never } };
    },
  });
  try {
    expect(source.getSnapshot().servers.substrate).toBeDefined();
    broken = true;
    expect(source.getSnapshot().servers.substrate).toBeUndefined();
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it.each([
  { type: "http", headers: { "X-Api-Key": "Bearer revocation-secret-value" } } as never,
  { type: "http", headers: { "X-Api-Key": "Bearer ${MY_TOKEN_ALIAS}" } } as never,
])("F-4 (review): prepare failure strips URL-less substrate entry bearing the token value/alias %s", async (entry) => {
  const root = await mkdtemp(join(tmpdir(), "mcp-stale-token-value-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  let broken = false;
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    env: { SUBSTRATE_TOKEN: "revocation-secret-value", MY_TOKEN_ALIAS: "revocation-secret-value" },
    prepare: (servers, _pluginServers, enabled) => {
      if (broken) throw new Error("prepare boom");
      return { enabled, servers: { ...servers, substrate: entry } };
    },
  });
  try {
    expect(source.getSnapshot().servers.substrate).toBeDefined();
    broken = true;
    expect(source.getSnapshot().servers.substrate).toBeUndefined();
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-4: persistent prepare failure warns once per distinct failure, then re-arms after success", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-refreshed-warn-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  const warn = vi.fn();
  let broken = false;
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() } as never,
    prepare: (servers, _pluginServers, enabled) => {
      if (broken) throw new Error("prepare boom");
      return { enabled, servers };
    },
  });
  try {
    broken = true;
    source.getSnapshot();
    source.getSnapshot();
    source.getSnapshot();
    expect(warn).toHaveBeenCalledTimes(1);
    broken = false;
    source.getSnapshot();
    broken = true;
    source.getSnapshot();
    source.getSnapshot();
    expect(warn).toHaveBeenCalledTimes(2);
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it.each([
  { type: "http", url: "http://127.0.0.1:9999/" } as never,
])("F-2: prepare failure keeps a provably distinct substrate entry %s", async (entry) => {
  const root = await mkdtemp(join(tmpdir(), "mcp-distinct-substrate-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  let broken = false;
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: (servers, _pluginServers, enabled) => {
      if (broken) throw new Error("prepare boom");
      return { enabled, servers: { ...servers, substrate: entry } };
    },
  });
  try {
    expect(source.getSnapshot().servers.substrate).toBeDefined();
    broken = true;
    expect(source.getSnapshot().servers.substrate).toBeDefined();
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-3: prepare failure fail-closes when Object.keys on the mutated servers throws (proxy ownKeys)", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-stale-proxy-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  let broken = false;
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: (servers, _pluginServers, enabled) => {
      if (broken) throw new Error("prepare boom");
      return { enabled, servers: { ...servers, substrate: { type: "http", url: "http://127.0.0.1:7410/" } as never } };
    },
  });
  try {
    const snap = source.getSnapshot();
    expect(snap.servers.substrate).toBeDefined();
    (snap as { servers: unknown }).servers = new Proxy(snap.servers, {
      ownKeys() { throw new Error("ownKeys boom"); },
    });
    broken = true;
    expect(source.getSnapshot().servers.substrate).toBeUndefined();
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-5: prepare failure keeps a transport-undefined URL-less substrate entry ({})", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-stale-empty-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  let broken = false;
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: (servers, _pluginServers, enabled) => {
      if (broken) throw new Error("prepare boom");
      return { enabled, servers: { ...servers, substrate: {} as never } };
    },
  });
  try {
    expect(source.getSnapshot().servers.substrate).toBeDefined();
    broken = true;
    expect(source.getSnapshot().servers.substrate).toBeDefined();
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-4: a throwing listener neither blocks others nor is marked seen; a later change re-notifies it", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-throwing-listener-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  let path = "/none";
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: (servers, _pluginServers, enabled) => ({
      enabled,
      servers:
        path === "/none"
          ? servers
          : { ...servers, substrate: { type: "http", url: `http://127.0.0.1:7410${path}` } as never },
    }),
  });
  try {
    let throwerCalls = 0;
    let goodCalls = 0;
    source.subscribe(() => {
      throwerCalls += 1;
      throw new Error("listener boom");
    });
    source.subscribe(() => {
      goodCalls += 1;
    });
    source.getSnapshot(); // no change yet: nobody notified
    path = "/";
    source.getSnapshot(); // first distinct snapshot (substrate appears)
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(throwerCalls).toBe(1);
    expect(goodCalls).toBe(1);
    path = "/v2";
    source.getSnapshot(); // second distinct snapshot re-notifies the thrower
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(throwerCalls).toBe(2);
    expect(goodCalls).toBe(2);
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-3: listener joining during the final allowed notify pass is still notified (terminal drain)", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-join-final-pass-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  let flipped = false;
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: (servers, _pluginServers, enabled) => ({
      enabled,
      servers: flipped ? { ...servers, substrate: { type: "http", url: "http://127.0.0.1:7410/" } as never } : servers,
    }),
  });
  try {
    const calls = new Array<number>(20).fill(0);
    const listeners: Array<() => void> = [];
    for (let i = 0; i < calls.length; i += 1) {
      const idx = i;
      listeners.push(() => {
        calls[idx]! += 1;
        if (idx + 1 < listeners.length) source.subscribe(listeners[idx + 1]!);
      });
    }
    source.subscribe(listeners[0]!);
    flipped = true;
    source.getSnapshot(); // one generation; each notification subscribes the next listener
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls[16]).toBeGreaterThan(0);
    expect(calls[17]).toBeGreaterThan(0); // joined during the final allowed (16th requeue) pass
    expect(calls[18]).toBeGreaterThan(0); // joined during the terminal drain pass, delivered synchronously
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-3: a listener subscribing another on every invocation terminates at the drain", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-join-drain-bound-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  let flipped = false;
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: (servers, _pluginServers, enabled) => ({
      enabled,
      servers: flipped ? { ...servers, substrate: { type: "http", url: "http://127.0.0.1:7410/" } as never } : servers,
    }),
  });
  try {
    let calls = 0;
    const spawn = (): (() => void) => () => { calls += 1; source.subscribe(spawn()); };
    source.subscribe(spawn());
    flipped = true;
    source.getSnapshot();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(100); // drain deliveries are bounded; joiners appended during delivery wait for a later generation
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-5 (round): caller mutation of a broker handler's fields does not leak into the pristine restore", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-handler-pristine-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  const handler = Object.assign(() => "ok", { mode: "pristine" });
  const memoized = { enabled: true, servers: { node_repl: { type: "stdio", command: "node", handler } as never } };
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: () => memoized as never,
  });
  try {
    const first = source.getSnapshot() as unknown as { servers: Record<string, { handler: { mode: string } }> };
    expect(first.servers.node_repl!.handler.mode).toBe("pristine");
    handler.mode = "mutated";
    (memoized.servers as unknown as Record<string, unknown>).extra = { type: "stdio", command: "x" };
    const restored = source.getSnapshot() as unknown as { servers: Record<string, { handler: (() => string) & { mode: string } }> };
    const restoredHandler = restored.servers.node_repl!.handler;
    expect(restoredHandler.mode).toBe("pristine");
    expect(restoredHandler()).toBe("ok");
    expect(restored.servers.extra).toBeUndefined();
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-5 (round2): caller mutation of a handler's prototype does not leak into the pristine restore", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-handler-proto-pristine-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  function handler(this: unknown) { return "ok"; }
  (handler.prototype as Record<string, string>).greeting = "pristine";
  const memoized = { enabled: true, servers: { node_repl: { type: "stdio", command: "node", handler } as never } };
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: () => memoized as never,
  });
  try {
    const first = source.getSnapshot() as unknown as { servers: Record<string, { handler: { prototype: { greeting: string } } }> };
    (first.servers.node_repl!.handler.prototype as Record<string, string>).greeting = "mutated";
    (memoized.servers as unknown as Record<string, unknown>).extra = { type: "stdio", command: "x" };
    const restored = source.getSnapshot() as unknown as { servers: Record<string, { handler: { prototype: { greeting: string } } }> };
    expect(restored.servers.node_repl!.handler.prototype.greeting).toBe("pristine");
    expect(restored.servers.extra).toBeUndefined();
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-19: prepareRevision fast path does not bypass pristine restore after caller mutation", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-fastpath-pristine-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  const memoized = { enabled: true, servers: { a: { type: "stdio", command: "node" } as never } };
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: () => memoized as never,
    prepareRevision: () => "rev",
  });
  try {
    const first = source.getSnapshot() as unknown as { servers: Record<string, unknown> };
    expect(first.servers.a).toBeDefined();
    first.servers.extra = { type: "stdio", command: "x" };
    const restored = source.getSnapshot() as unknown as { servers: Record<string, unknown> };
    expect(restored.servers.extra).toBeUndefined();
    expect(restored.servers.a).toBeDefined();
    expect((source.getSnapshot() as unknown as { servers: Record<string, unknown> }).servers.extra).toBeUndefined();
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-20: handler-field-only mutation (prepareRevision) restores pristine without a JSON-visible change", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-handler-only-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  const handler = Object.assign(() => "ok", { mode: "pristine" });
  const memoized = { enabled: true, servers: { node_repl: { type: "stdio", command: "node", handler } as never } };
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: () => memoized as never,
    prepareRevision: () => "rev",
  });
  try {
    const first = source.getSnapshot() as unknown as { servers: Record<string, { handler: { mode: string } }> };
    expect(first.servers.node_repl!.handler.mode).toBe("pristine");
    handler.mode = "mutated";
    const restored = source.getSnapshot() as unknown as { servers: Record<string, { handler: (() => string) & { mode: string } }> };
    expect(restored.servers.node_repl!.handler.mode).toBe("pristine");
    expect(restored.servers.node_repl!.handler()).toBe("ok");
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-2: fresh handler-only swap with same JSON fields is adopted via fingerprint drift", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-handler-swap-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  const handlerA = Object.assign(() => "a", { mode: "a" });
  const handlerB = Object.assign(() => "b", { mode: "b" });
  const snapA = { enabled: true, servers: { node_repl: { type: "stdio", command: "node", handler: handlerA } as never } };
  const snapB = { enabled: true, servers: { node_repl: { type: "stdio", command: "node", handler: handlerB } as never } };
  let rev = 0;
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: () => (rev === 0 ? snapA : snapB) as never,
    prepareRevision: () => String(rev),
  });
  try {
    const first = source.getSnapshot() as unknown as { servers: Record<string, { handler: { mode: string } }> };
    expect(first.servers.node_repl!.handler.mode).toBe("a");
    rev = 1;
    const next = source.getSnapshot() as unknown as { servers: Record<string, { handler: { mode: string } }> };
    expect(next.servers.node_repl!.handler.mode).toBe("b");
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-20: handler-prototype-only mutation (prepareRevision) restores pristine without a JSON-visible change", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-handler-proto-only-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  function handler(this: unknown) { return "ok"; }
  (handler.prototype as Record<string, string>).greeting = "pristine";
  const memoized = { enabled: true, servers: { node_repl: { type: "stdio", command: "node", handler } as never } };
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: () => memoized as never,
    prepareRevision: () => "rev",
  });
  try {
    const first = source.getSnapshot() as unknown as { servers: Record<string, { handler: { prototype: { greeting: string } } }> };
    (first.servers.node_repl!.handler.prototype as Record<string, string>).greeting = "mutated";
    const restored = source.getSnapshot() as unknown as { servers: Record<string, { handler: { prototype: { greeting: string } } }> };
    expect(restored.servers.node_repl!.handler.prototype.greeting).toBe("pristine");
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-36: restored class/non-class handlers stay instanceof the original constructor", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-handler-instanceof-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  class Handler { mode = "pristine"; greet() { return "hi"; } }
  (Handler.prototype as unknown as Record<string, string>).label = "pristine";
  function Ctor(this: { mode?: string }) { this.mode = "pristine"; }
  (Ctor.prototype as unknown as Record<string, string>).label = "pristine";
  const memoized = { enabled: true, servers: { a: { type: "stdio", command: "node", handler: Handler } as never, b: { type: "stdio", command: "node", handler: Ctor } as never } };
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: () => memoized as never,
  });
  try {
    source.getSnapshot();
    (Handler.prototype as unknown as Record<string, string>).label = "mutated";
    (Ctor.prototype as unknown as Record<string, string>).label = "mutated";
    (memoized.servers as unknown as Record<string, unknown>).extra = { type: "stdio", command: "x" };
    const restored = source.getSnapshot() as unknown as { servers: Record<string, { handler: never }> };
    const cls = new (restored.servers.a!.handler as unknown as new () => { mode: string; greet(): string; label: string })();
    expect(cls).toBeInstanceOf(restored.servers.a!.handler as never); // F-9: detached pristine prototype (post-clone Base mutations isolated)
    expect(cls.greet()).toBe("hi");
    expect(cls.label).toBe("pristine");
    const inst = new (restored.servers.b!.handler as unknown as new () => { mode: string; label: string })();
    expect(inst).toBeInstanceOf(restored.servers.b!.handler as never); // F-9: detached pristine prototype
    expect(inst).toBeInstanceOf(Ctor); // F-3: non-class branch preserves instanceof-original like the class branch
    expect(typeof inst.toString).toBe("function"); // F-3: Object.prototype members survive the sealing proxy
    expect(inst.label).toBe("pristine");
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-4: prop added to Base.prototype after cloning is sealed from pristine-restored class instances", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-handler-proto-seal-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  class Handler { mode = "pristine"; greet() { return "hi"; } }
  const memoized = { enabled: true, servers: { a: { type: "stdio", command: "node", handler: Handler } as never } };
  const source = await createDynamicMcpConfigSource({
    configPaths: [config], userConfigPath: config, pluginStorageRoot: join(root, "plugins"), pluginRoots: [], workingDirectory: root,
    prepare: () => memoized as never,
  });
  try {
    source.getSnapshot();
    (Handler.prototype as unknown as Record<string, string>).addedLater = "leaked";
    (memoized.servers as unknown as Record<string, unknown>).extra = { type: "stdio", command: "x" };
    const restored = source.getSnapshot() as unknown as { servers: Record<string, { handler: never }> };
    const cls = new (restored.servers.a!.handler as unknown as new () => { greet(): string; addedLater?: string });
    expect(cls).toBeInstanceOf(restored.servers.a!.handler as never);
    expect(cls).toBeInstanceOf(Handler);
    expect(cls.greet()).toBe("hi");
    expect(cls.addedLater).toBeUndefined();
    expect("addedLater" in cls).toBe(false);
    expect(typeof cls.toString).toBe("function");
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-37: Map/Set custom-prop mutation restores pristine (prepareRevision fast path)", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-mapset-fingerprint-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  const fn = () => "ok";
  const map = Object.assign(new Map([["k", "v"]]), { mode: "pristine" });
  const set = Object.assign(new Set(["v"]), { mode: "pristine" });
  const memoized = { enabled: true, servers: { a: { type: "stdio", command: "node", handler: fn, data: map } as never, b: { type: "stdio", command: "node", handler: fn, data: set } as never } };
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: () => memoized as never,
    prepareRevision: () => "rev",
  });
  try {
    source.getSnapshot();
    map.mode = "mutated";
    set.mode = "mutated";
    const restored = source.getSnapshot() as unknown as { servers: Record<string, { data: { mode?: string } }> };
    expect(restored.servers.a!.data.mode).toBe("pristine");
    expect(restored.servers.b!.data.mode).toBe("pristine");
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-2: restored detached class-instance handler stays instanceof the original class", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-handler-instance-detached-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  class Handler { mode = "pristine"; greet() { return "hi"; } }
  const handler = new Handler();
  const memoized = { enabled: true, servers: { node_repl: { type: "stdio", command: "node", handler } as never } };
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: () => memoized as never,
  });
  try {
    expect(source.getSnapshot()).toBeDefined();
    (memoized.servers as unknown as Record<string, unknown>).extra = { type: "stdio", command: "x" };
    const restored = source.getSnapshot() as unknown as { servers: Record<string, { handler: Handler }> };
    expect(restored.servers.node_repl!.handler).toBeInstanceOf(Handler);
    expect(restored.servers.node_repl!.handler.constructor).toBe(Handler);
    expect(restored.servers.node_repl!.handler.mode).toBe("pristine");
    expect(restored.servers.node_repl!.handler.greet()).toBe("hi");
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("F-1 (round3): restored class-instance handler with #private state still works after mutation-triggered restore", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-handler-private-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  let ctorCalls = 0;
  class Handler {
    #mode: string;
    mode = "pristine";
    constructor(mode: string) { ctorCalls += 1; this.#mode = mode; }
    reveal() { return this.#mode; }
    getMode() { return this.mode; }
    makeFrozen() { return Object.freeze({ self: this }); }
    makeGetter() { const self = this; return { get self() { return self; } }; }
    makeWrapper() { class W { #s: unknown; constructor(s: unknown) { this.#s = s; } get() { return this.#s; } } return new W(this); }
    makeClosure() { const self = this; return { getSelf: () => self }; }
    *gen() { yield this.mode; }
  }
  const handler = new Handler("secret-pristine");
  const memoized = { enabled: true, servers: { node_repl: { type: "stdio", command: "node", handler } as never } };
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
    prepare: () => memoized as never,
  });
  try {
    expect(source.getSnapshot()).toBeDefined();
    (memoized.servers as unknown as Record<string, unknown>).extra = { type: "stdio", command: "x" };
    (memoized.servers as unknown as Record<string, { handler: Handler }>).node_repl!.handler.mode = "mutated";
    const restored = source.getSnapshot() as unknown as { servers: Record<string, { handler: Handler }>; };
    expect(restored.servers.node_repl!.handler).toBeInstanceOf(Handler);
    expect(restored.servers.node_repl!.handler).not.toBe(handler); // F-13: detached shallow clone (Object.create(proto)+own public fields), never by-reference
    expect(restored.servers.node_repl!.handler.mode).toBe("pristine"); // F-13: caller mutation of the handed-out instance cannot poison the pristine restore point
    expect(restored.servers.node_repl!.handler.reveal()).toBe("secret-pristine"); // F-17: facade methods run on the original, so #private access works on the detached restore
    expect(restored.servers.node_repl!.handler.getMode()).toBe("pristine"); // F-17: public fields are synced from the facade copy, not the mutated original
    expect(ctorCalls).toBe(1); // constructor side effects must not re-run per restore (no Reflect.construct)
    expect(restored.servers.extra).toBeUndefined();
    // F-39/F-40/F-41: borrowed subclass receiver, frozen/getter/#private/closure results, abandoned generator
    const h = restored.servers.node_repl!.handler as unknown as Handler & { makeFrozen(): { self: unknown }; makeGetter(): { self: unknown }; makeWrapper(): { get(): unknown }; makeClosure(): { getSelf(): unknown }; gen(): Generator<string> };
    class Sub extends Handler { constructor() { super("sub-secret"); } }
    expect(Reflect.apply(h.reveal, new Sub(), [])).toBe("sub-secret"); // borrowed receiver runs on itself, not the pristine original
    expect(h.makeFrozen().self).toBe(h);
    expect(h.makeGetter().self).toBe(h);
    expect(h.makeWrapper().get()).toBe(h);
    expect(h.makeClosure().getSelf()).toBe(h);
    (h as { mode: string }).mode = "facade-mutated";
    void h.gen(); // abandoned before any step
    expect(handler.mode).toBe("pristine"); // F-41: original restored at generator creation, not left synced
    expect(h.getMode()).toBe("facade-mutated");
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});
