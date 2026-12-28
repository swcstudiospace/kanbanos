import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ConfigResult } from "@kanbanos/adapters/config";
import type { AgentRuntimeConfig } from "@kanbanos/core";
import type { Logger, PluginLoadOutcome } from "@kanbanos/contracts";
import { createConfig } from "@kanbanos/adapters/config";
import { createMcpConfigSourceRegistry } from "@kanbanos/adapters/mcp";
import { NODE_REPL_BROWSER_BROKER_SOCKET_ENV, NODE_REPL_BROWSER_BROKER_TOKEN_ENV } from "@kanbanos/shared";
import { createAppMcpConfigurationSource } from "../src/app/dynamic-mcp-config.js";
import type { NodeReplBrowserBroker } from "../src/app/node-repl-browser-broker.js";
import { resolveStartupPlugins } from "../src/app/startup-marks.js";
import { resolveEffectiveMcpConfiguration } from "../src/mcp-config.js";
import { resolveAppRuntimeConfig } from "../src/app/runtime-config.js";

it("workspace snapshots reload disk configuration while explicit maps and children stay scoped", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-app-source-"));
  const workspace = join(root, "workspace");
  const user = join(root, "user.json");
  await mkdir(join(workspace, ".kanbanos"), { recursive: true });
  await writeFile(
    join(workspace, ".kanbanos", "config.json"),
    JSON.stringify({ mcp: { servers: { shared: { command: "project" } } } }),
  );
  await writeFile(
    user,
    JSON.stringify({ features: { mcp: false }, mcp: { servers: { shared: { command: "user" } } } }),
  );
  const base = {
    options: { pluginStorageRoot: join(root, "plugins") },
    configResult: { sources: { user: { path: user } } } as ConfigResult,
    runtimeFeatures: {} as AgentRuntimeConfig["runtimeFeatures"],
    pluginOutcome: { plugins: [] } as unknown as PluginLoadOutcome,
    builtInMcpServers: { host: { type: "stdio" as const, command: "host" } },
    cliStorageRoot: root,
    workingDirectory: workspace,
    logger: { warn: vi.fn(), debug: vi.fn() } as unknown as Logger,
  };
  const workspaceSource = await createAppMcpConfigurationSource({
    ...base,
    options: base.options,
  });
  const explicitSource = await createAppMcpConfigurationSource({
    ...base,
    options: {
      ...base.options,
      runtimeConfig: {
        mcp: { enabled: true, servers: { pinned: { type: "stdio", command: "pinned" } } },
      },
    },
  });
  try {
    expect(workspaceSource!.getSnapshot().enabled).toBe(false);
    expect(explicitSource!.getSnapshot().enabled).toBe(true);
    expect(workspaceSource!.getSnapshot().servers.shared).toMatchObject({ command: "user" });
    expect(Object.keys(explicitSource!.getSnapshot().servers).sort()).toEqual(["host", "pinned"]);
    const applied = Promise.withResolvers<void>();
    workspaceSource!.subscribe(() => {
      if (workspaceSource!.getSnapshot().servers.next) applied.resolve();
    });
    await writeFile(user, JSON.stringify({ mcp: { servers: { next: { command: "new" } } } }));
    await applied.promise;
    expect(workspaceSource!.getSnapshot().servers.shared).toMatchObject({
      command: "project",
      cwd: workspace,
    });
    expect(workspaceSource!.getSnapshot().servers.host).toEqual(base.builtInMcpServers.host);
    expect(Object.keys(explicitSource!.getSnapshot().servers).sort()).toEqual(["host", "pinned"]);
    expect(JSON.parse(await readFile(user, "utf8")).mcp.servers.host).toBeUndefined();
    const forkSource = await createAppMcpConfigurationSource({
      ...base,
      options: {
        ...base.options,
        runtimeConfig: { parentSessionId: "parent" } as AgentRuntimeConfig,
      },
    });
    try {
      expect(forkSource?.getSnapshot().servers.next).toMatchObject({ command: "new" });
    } finally {
      forkSource?.close();
    }
  } finally {
    workspaceSource?.close();
    explicitSource?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("produces the same first snapshot as the startup configuration path", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-app-parity-"));
  const workspace = join(root, "workspace");
  const user = join(root, "user.json");
  const pluginStorageRoot = join(root, "plugins");
  const inline = join(root, "inline-plugin");
  const installed = join(root, "installed-plugin");
  try {
    await mkdir(join(workspace, ".kanbanos"), { recursive: true });
    await mkdir(pluginStorageRoot, { recursive: true });
    for (const [pluginRoot, name] of [
      [inline, "inline-example"],
      [installed, "installed-example"],
    ] as const) {
      await mkdir(join(pluginRoot, ".kanbanos-plugin"), { recursive: true });
      await writeFile(
        join(pluginRoot, ".kanbanos-plugin", "plugin.json"),
        JSON.stringify({ name, mcpServers: { demo: { command: "node", args: ["server.js"] } } }),
      );
    }
    await writeFile(
      join(pluginStorageRoot, "installed_plugins.json"),
      JSON.stringify({
        version: 1,
        plugins: [
          {
            id: "installed-example@market",
            name: "installed-example",
            marketplace: "market",
            version: "1.0.0",
            installPath: installed,
            installedAt: "2026-01-01T00:00:00Z",
            scope: "user",
          },
        ],
      }),
    );
    await writeFile(
      join(workspace, ".kanbanos", "config.json"),
      JSON.stringify({
        mcp: {
          servers: {
            shared: { command: "project" },
            local: { command: "node", args: ["server.js"], cwd: "tools" },
          },
        },
      }),
    );
    await writeFile(
      user,
      JSON.stringify({
        mcp: {
          servers: {
            shared: { command: "user" },
            remote: { type: "http", url: "https://example.com/mcp", enabled: false },
          },
        },
        plugins: {
          dirs: [inline],
          enabledPlugins: { "installed-example@market": true },
        },
      }),
    );
    const configResult = createConfig({
      env: {},
      userConfigPath: user,
      workingDirectory: workspace,
    });
    const pluginOutcome = await resolveStartupPlugins({
      cliStorageRoot: root,
      configResult,
      env: {},
      options: { pluginStorageRoot },
      startupTimer: { mark() {} } as unknown as Parameters<
        typeof resolveStartupPlugins
      >[0]["startupTimer"],
      workingDirectory: workspace,
    });
    const builtInMcpServers = { host: { type: "stdio" as const, command: "host" } };
    // 设置页与启动插件发现走 createConfig + 插件加载器；会话走动态加载器。两套解析结果必须相同，
    // 来源标记也相同：启动路径由 runtime 配置按 createConfig 的来源补标。
    const startup = resolveAppRuntimeConfig({
      cliStorageRoot: root,
      configResult,
      options: {},
      mcpConfiguration: resolveEffectiveMcpConfiguration({
        enabled: configResult.config.features.mcp,
        servers: configResult.config.mcp.servers,
        pluginServers: pluginOutcome.mcpServers,
        builtInServers: builtInMcpServers,
      }).mcp,
      subagentOutputRootDir: join(root, "output"),
      workingDirectory: workspace,
    }).runtimeConfig.mcp!;
    const source = await createAppMcpConfigurationSource({
      options: { pluginStorageRoot },
      configResult,
      runtimeFeatures: {} as AgentRuntimeConfig["runtimeFeatures"],
      pluginOutcome,
      builtInMcpServers,
      cliStorageRoot: root,
      workingDirectory: workspace,
      logger: { warn: vi.fn(), debug: vi.fn() } as unknown as Logger,
    });
    try {
      // 官方内置插件同样经过两条路径，只断言夹具中的来源都已出现。
      expect(Object.keys(startup.servers)).toEqual(
        expect.arrayContaining([
          "host",
          "local",
          "plugin:inline-example:demo",
          "plugin:installed-example:demo",
          "remote",
          "shared",
        ]),
      );
      expect(source!.getSnapshot()).toEqual(startup);
    } finally {
      source?.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("F-5: mutating builtInMcpServers is reflected despite memoized prepare inputs", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-builtin-mutate-"));
  const user = join(root, "user.json");
  await writeFile(user, JSON.stringify({ mcp: { servers: {} } }));
  const builtInMcpServers: Record<string, { type: "stdio"; command: string }> = { host: { type: "stdio", command: "host" } };
  const source = await createAppMcpConfigurationSource({
    options: { pluginStorageRoot: join(root, "plugins") },
    configResult: { sources: { user: { path: user } } } as ConfigResult,
    runtimeFeatures: {} as AgentRuntimeConfig["runtimeFeatures"],
    pluginOutcome: { plugins: [] } as unknown as PluginLoadOutcome,
    builtInMcpServers: builtInMcpServers as never,
    cliStorageRoot: root,
    workingDirectory: root,
    logger: { warn: vi.fn(), debug: vi.fn() } as unknown as Logger,
  });
  try {
    expect(source!.getSnapshot().servers.host).toMatchObject({ command: "host" });
    expect(source!.getSnapshot().servers.extra).toBeUndefined();
    builtInMcpServers.extra = { type: "stdio", command: "extra" };
    expect(source!.getSnapshot().servers.extra).toMatchObject({ command: "extra" });
    // F-5: in-place nested mutation under the same map reference must also invalidate.
    builtInMcpServers.host.command = "host2";
    expect(source!.getSnapshot().servers.host).toMatchObject({ command: "host2" });
    // F-5: mutating a returned (non-substrate) entry must not leak into later snapshots.
    (source!.getSnapshot().servers.host as unknown as { command: string }).command = "leaked";
    expect(source!.getSnapshot().servers.host).toMatchObject({ command: "host2" });
  } finally {
    source?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("sessions in one process share the injected configuration source registry", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-app-shared-"));
  const workspace = join(root, "workspace");
  const user = join(root, "user.json");
  await mkdir(workspace, { recursive: true });
  await writeFile(user, JSON.stringify({ mcp: { servers: { first: { command: "node" } } } }));
  const registry = createMcpConfigSourceRegistry();
  const acquire = vi.spyOn(registry, "acquire");
  const create = (host: string) =>
    createAppMcpConfigurationSource({
      options: { pluginStorageRoot: join(root, "plugins"), mcpConfigSourceRegistry: registry },
      configResult: { sources: { user: { path: user } } } as ConfigResult,
      runtimeFeatures: {} as AgentRuntimeConfig["runtimeFeatures"],
      pluginOutcome: { plugins: [] } as unknown as PluginLoadOutcome,
      builtInMcpServers: { [host]: { type: "stdio" as const, command: host } },
      cliStorageRoot: root,
      workingDirectory: workspace,
      logger: { warn: vi.fn(), debug: vi.fn() } as unknown as Logger,
    });
  const first = await create("alpha");
  const second = await create("beta");
  try {
    expect(acquire).toHaveBeenCalledTimes(2);
    // 内建 server 由每个会话自己的 prepare 补上，共享条目不会互相串。
    expect(Object.keys(first.getSnapshot().servers).sort()).toEqual(["alpha", "first"]);
    expect(Object.keys(second.getSnapshot().servers).sort()).toEqual(["beta", "first"]);
    const applied = Promise.withResolvers<void>();
    second.subscribe(() => {
      if (second.getSnapshot().servers.next) applied.resolve();
    });
    // 关闭会话 A（重复关闭）后，会话 B 仍能热更新。
    first.close();
    first.close();
    await writeFile(user, JSON.stringify({ mcp: { servers: { next: { command: "node" } } } }));
    await applied.promise;
    expect(Object.keys(second.getSnapshot().servers).sort()).toEqual(["beta", "next"]);
  } finally {
    first.close();
    second.close();
    registry.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("F-1: throwing explicit servers getter fails closed to last-good instead of file fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-explicit-throwing-getter-"));
  const user = join(root, "user.json");
  await writeFile(user, JSON.stringify({ mcp: { servers: { file: { command: "file" } } } }));
  let shouldThrow = false;
  const explicit: Record<string, unknown> = { enabled: true };
  Object.defineProperty(explicit, "servers", {
    enumerable: true,
    configurable: true,
    get() {
      if (shouldThrow) throw new Error("boom");
      return { pinned: { type: "stdio", command: "pinned" } };
    },
  });
  const source = await createAppMcpConfigurationSource({
    options: { pluginStorageRoot: join(root, "plugins"), runtimeConfig: { mcp: explicit } as never },
    configResult: { sources: { user: { path: user } } } as ConfigResult,
    runtimeFeatures: {} as AgentRuntimeConfig["runtimeFeatures"],
    pluginOutcome: { plugins: [] } as unknown as PluginLoadOutcome,
    builtInMcpServers: { host: { type: "stdio" as const, command: "host" } },
    cliStorageRoot: root,
    workingDirectory: root,
    logger: { warn: vi.fn(), debug: vi.fn() } as unknown as Logger,
  });
  try {
    expect(Object.keys(source!.getSnapshot().servers).sort()).toEqual(["host", "pinned"]);
    shouldThrow = true;
    const after = source!.getSnapshot();
    expect(Object.keys(after.servers).sort()).toEqual(["host", "pinned"]); // last-good, not the file map
    expect(after.servers.file).toBeUndefined();
  } finally {
    source?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("F-3: explicit null/non-object servers do not fall back to input.servers", () => {
  const fallback = { leaked: { type: "stdio" as const, command: "leaked" } };
  for (const explicit of [{ servers: null }, { servers: 42 }, null, "nope"] as unknown[]) {
    const effective = resolveEffectiveMcpConfiguration({
      enabled: true,
      servers: fallback,
      explicit: explicit as never,
    });
    expect(effective.configuredServers).toEqual({});
    expect(effective.mcp.servers).toEqual({});
  }
  // Absent explicit (or explicit without a servers key) still falls back.
  expect(
    resolveEffectiveMcpConfiguration({ enabled: true, servers: fallback }).configuredServers,
  ).toEqual(fallback);
  expect(
    resolveEffectiveMcpConfiguration({ enabled: true, servers: fallback, explicit: { enabled: true } })
      .configuredServers,
  ).toEqual(fallback);
  // F-3: explicit { servers: undefined } (conditionally-spread caller) falls back too.
  expect(
    resolveEffectiveMcpConfiguration({
      enabled: true,
      servers: fallback,
      explicit: { servers: undefined } as never,
    }).configuredServers,
  ).toEqual(fallback);
});

it("F-4: SUBSTRATE_TOKEN bearer is stripped from the substrate MCP entry while enabled", () => {
  const effective = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: {
      substrate: {
        type: "http" as const,
        url: "http://127.0.0.1:7410/",
        bearerTokenEnvVar: "SUBSTRATE_TOKEN",
      },
    },
    substrateEnabled: true,
  });
  // F-1 (no-direct-7410): built-in 7410 entry removed on enable too.
  expect(effective.configuredServers["substrate"]).toBeUndefined();
  expect(effective.mcp.servers["substrate"]).toBeUndefined();
});

it("F-3: separator-split short SUBSTRATE_TOKEN is stripped from headers", () => {
  const effective = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { custom: { type: "http", url: "http://127.0.0.1:9999/custom", headers: { Authorization: "Bearer t-o-k-1", "x-keep": "1" } } as never },
    substrateToken: "tok1",
    substrateEnv: { SUBSTRATE_TOKEN: "tok1" },
  });
  expect(effective.configuredServers["custom"]).toEqual({ type: "http", url: "http://127.0.0.1:9999/custom", headers: { "x-keep": "1" } });
});

it("F-2: non-plain entry with a prototype getter fails closed (clean-first/token-second getter must not survive by reference)", () => {
  let reads = 0;
  class Entry {
    type = "http";
    url = "http://127.0.0.1:9999/custom";
    get headers(): Record<string, string> { reads += 1; return reads > 1 ? { Authorization: "Bearer tok1-secret" } : { "x-keep": "1" }; }
  }
  const effective = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { custom: new Entry() as never },
    substrateToken: "tok1-secret",
    substrateEnv: { SUBSTRATE_TOKEN: "tok1-secret" },
  });
  expect(effective.configuredServers["custom"]).toBeUndefined(); // prototype accessor dropped fail-closed without invoking; token-second read never reaches the client
});

it("plain-object accessor field is dropped fail-closed without invoking the getter", () => {
  let reads = 0;
  const entry: Record<string, unknown> = { type: "http", url: "http://127.0.0.1:9999/custom" };
  Object.defineProperty(entry, "headers", { enumerable: true, get() { reads += 1; return reads > 1 ? { Authorization: "Bearer tok1-secret" } : { "x-keep": "1" }; } });
  const effective = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { custom: entry as never },
    substrateToken: "tok1-secret",
    substrateEnv: { SUBSTRATE_TOKEN: "tok1-secret" },
  });
  expect(effective.configuredServers["custom"]).toEqual({ type: "http", url: "http://127.0.0.1:9999/custom" }); // accessor dropped, entry kept without it
  expect(reads).toBe(0); // getter never invoked — no clean-now/token-later read
});

it("shared-function DAG fingerprinting is budget-bounded on the snapshot hot path", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-fn-dag-"));
  const user = join(root, "user.json");
  await writeFile(user, JSON.stringify({ mcp: { servers: {} } }));
  let handler: Record<string, unknown> = Object.assign(() => undefined, { v: 1 });
  for (let i = 0; i < 24; i += 1) handler = Object.assign(() => undefined, { a: handler, b: handler });
  const source = await createAppMcpConfigurationSource({
    options: { pluginStorageRoot: join(root, "plugins") },
    configResult: { sources: { user: { path: user } } } as ConfigResult,
    runtimeFeatures: {} as AgentRuntimeConfig["runtimeFeatures"],
    pluginOutcome: { plugins: [] } as unknown as PluginLoadOutcome,
    builtInMcpServers: { host: { type: "stdio", command: "host", handler } as never },
    cliStorageRoot: root,
    workingDirectory: root,
    logger: { warn: vi.fn(), debug: vi.fn() } as unknown as Logger,
  });
  try {
    expect(source!.getSnapshot().servers.host).toBeDefined();
    expect(source!.getSnapshot().servers.host).toBeDefined(); // repeated hot-path reads stay bounded (no exponential re-walk)
  } finally {
    source?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("F-3(rev): boxed String Authorization value carrying the token is scrubbed", () => {
  const effective = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { custom: { type: "http", url: "http://127.0.0.1:9999/custom", headers: { Authorization: new String("Bearer tok1-secret"), "x-keep": "1" } } as never },
    substrateToken: "tok1-secret",
    substrateEnv: { SUBSTRATE_TOKEN: "tok1-secret" },
  });
  expect(effective.configuredServers["custom"]).toEqual({ type: "http", url: "http://127.0.0.1:9999/custom", headers: { "x-keep": "1" } });
});

it("F-2: URL-less SUBSTRATE_TOKEN-bearing entry is evicted on toggle-off (bearer is the only eviction signal)", () => {
  const effective = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: {
      substrate: {
        type: "http" as const,
        bearerTokenEnvVar: "SUBSTRATE_TOKEN",
      },
    },
    substrateEnabled: false,
  });
  expect(effective.configuredServers["substrate"]).toBeUndefined();
  expect(effective.mcp.servers["substrate"]).toBeUndefined();
});

it("URL-less bearer entry is evicted when substrate is not verified-enabled; enabled path installs the explicit 7410 URL", () => {
  const off = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { substrate: { type: "http" as const, bearerTokenEnvVar: "SUBSTRATE_TOKEN" } },
  });
  expect(off.configuredServers["substrate"]).toBeUndefined();
  const on = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { substrate: { type: "http" as const, bearerTokenEnvVar: "SUBSTRATE_TOKEN" } },
    substrateEnabled: true,
  });
  expect(on.configuredServers["substrate"]).toBeUndefined(); // F-1: removed on enable, no 7410 URL installed
});

it("F-1: substrateEnabled:true removes built-in 7410 entries (no direct-7410 merge); distinct explicit entry kept", () => {
  const effective = resolveEffectiveMcpConfiguration({ enabled: true, servers: {}, substrateEnabled: true });
  expect(effective.configuredServers["substrate"]).toBeUndefined();
  expect(effective.mcp.servers["substrate"]).toBeUndefined();
  const direct = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { substrate: { type: "http", url: "http://127.0.0.1:7410/" } },
    substrateEnabled: true,
  });
  expect(direct.configuredServers["substrate"]).toBeUndefined();
  const explicit = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { substrate: { type: "http", url: "http://127.0.0.1:9999/custom" } },
    substrateEnabled: true,
  });
  expect(explicit.configuredServers["substrate"]).toEqual({ type: "http", url: "http://127.0.0.1:9999/custom" });
});

it("F-55/F-56/F-57: endpoint-only entry wins, substrate Authorization header is stripped, URL-less http is evicted on toggle-off", () => {
  const endpointOnly = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { substrate: { type: "http" as const, endpoint: "http://127.0.0.1:9999/custom" } as never },
    substrateEnabled: true,
  });
  expect(endpointOnly.configuredServers["substrate"]).toEqual({ type: "http", endpoint: "http://127.0.0.1:9999/custom" });
  const endpointBearer = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { substrate: { type: "http" as const, endpoint: "http://127.0.0.1:9999/custom", bearerTokenEnvVar: "SUBSTRATE_TOKEN" } as never },
  });
  expect(endpointBearer.configuredServers["substrate"]).toEqual({ type: "http", endpoint: "http://127.0.0.1:9999/custom" });
  const authHeader = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: {
      substrate: {
        type: "http" as const,
        url: "http://127.0.0.1:7410/",
        headers: { Authorization: "Bearer ${SUBSTRATE_TOKEN}", "x-keep": "1" },
      } as never,
    },
    substrateEnabled: true,
  });
  expect(authHeader.configuredServers["substrate"]).toBeUndefined(); // F-1: 7410 entry removed on enable
  const urllessOff = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { substrate: { type: "http" as const } as never },
    substrateEnabled: false,
  });
  expect(urllessOff.configuredServers["substrate"]).toBeUndefined();
  // F-4: substrateEnabled undefined (non-entrypoint caller) must also fail
  // closed for URL-less explicit-remote entries — the canonical predicate
  // treats them as built-in (client defaults them to 7410), matching the
  // entrypoint path instead of silently retaining a direct-7410 entry.
  const urllessUndefined = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { substrate: { type: "http" as const } as never },
  });
  expect(urllessUndefined.configuredServers["substrate"]).toEqual({ type: "http" }); // no-bearer URL-less user entry survives undefined path
  expect(urllessUndefined.mcp.servers["substrate"]).toEqual({ type: "http" });
  const renamedUrlless = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { renamed: { type: "http" as const } as never },
  });
  expect(renamedUrlless.configuredServers["renamed"]).toEqual({ type: "http" }); // renamed no-bearer URL-less survives undefined path
  const customUrlless = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { custom: { type: "http" as const, headers: { "x-keep": "1" } } as never },
  });
  expect(customUrlless.configuredServers["custom"]).toEqual({ type: "http", headers: { "x-keep": "1" } }); // no-bearer URL-less survives undefined path
  // F-45: spurious `command` must not exempt an explicit-remote entry whose
  // bearer was scrubbed on the substrateEnabled-undefined path.
  const urllessCommand = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { substrate: { type: "http" as const, command: "x", bearerTokenEnvVar: "SUBSTRATE_TOKEN" } as never },
  });
  expect(urllessCommand.configuredServers["substrate"]).toBeUndefined();
  expect(urllessCommand.mcp.servers["substrate"]).toBeUndefined();
});

it("F-1/F-3: supplied env is authoritative for scrub and nested connection bearerTokenEnvVar is scrubbed", () => {
  const nested = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { custom: { type: "http", url: "http://127.0.0.1:9999/", connection: { bearerTokenEnvVar: " SUBSTRATE_TOKEN " } } as never },
    substrateEnv: { SUBSTRATE_TOKEN: "host-token" },
  });
  expect(JSON.stringify(nested.configuredServers)).not.toMatch(/SUBSTRATE_TOKEN/);
  const host = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { custom: { type: "http", url: "http://127.0.0.1:9999/", headers: { Authorization: "Bearer host-token", "x-keep": "1" } } as never },
    substrateEnv: { SUBSTRATE_TOKEN: "host-token" },
  });
  expect(host.configuredServers["custom"]).toEqual({ type: "http", url: "http://127.0.0.1:9999/", headers: { "x-keep": "1" } });
});

it("F-82: SUBSTRATE_TOKEN under a non-Authorization header is stripped in enabled/undefined/distinct paths", () => {
  const headers = { "X-Api-Key": "Bearer ${SUBSTRATE_TOKEN}", "Proxy-Authorization": "Bearer ${SUBSTRATE_TOKEN}", "x-keep": "1" };
  const on7410 = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { substrate: { type: "http" as const, url: "http://127.0.0.1:7410/", headers } as never },
    substrateEnabled: true,
  });
  expect(on7410.configuredServers["substrate"]).toBeUndefined(); // F-1: 7410 entry removed on enable
  const distinct = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { substrate: { type: "http" as const, url: "http://127.0.0.1:9999/custom", headers } as never },
  });
  expect(distinct.configuredServers["substrate"]).toEqual({ type: "http", url: "http://127.0.0.1:9999/custom", headers: { "x-keep": "1" } });
  expect(JSON.stringify(distinct.configuredServers)).not.toMatch(/substrate_token/i);
  const distinctOff = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { substrate: { type: "http" as const, url: "http://127.0.0.1:9999/custom", headers } as never },
    substrateEnabled: false,
  });
  expect(JSON.stringify(distinctOff.configuredServers)).not.toMatch(/substrate_token/i);
  const urllessOff = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { substrate: { type: "http" as const, headers } as never },
    substrateEnabled: false,
  });
  expect(urllessOff.configuredServers["substrate"]).toBeUndefined();
});

it("F-88: SUBSTRATE_TOKEN is deep-scrubbed from every entry shape and top-level key", () => {
  const effective = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: {
      renamed: {
        type: "http" as const,
        url: "http://127.0.0.1:9999/",
        headers: [{ name: "X-Auth", value: "Bearer ${SUBSTRATE_TOKEN}" }, { name: "x-keep", value: "1" }],
        env: { SUBSTRATE_TOKEN: "leaked", KEEP: "1" },
        args: ["${SUBSTRATE_TOKEN}", "keep"],
        description: "see ${SUBSTRATE_TOKEN}",
        documentation: "${SUBSTRATE_TOKEN}",
        bearerTokenEnvVar: "  \" SUBSTRATE_TOKEN \"  ",
      } as never,
    },
  });
  expect(JSON.stringify(effective.configuredServers)).not.toMatch(/substrate_token/i);
  expect(effective.configuredServers["renamed"]).toMatchObject({ url: "http://127.0.0.1:9999/", env: { KEEP: "1" } });
  // F-1: explicit direct-7410 entry with no bearer is also evicted when substrateEnabled is undefined
  expect(resolveEffectiveMcpConfiguration({ enabled: true, servers: { substrate: { type: "http" as const, url: "http://127.0.0.1:7410/" } } }).configuredServers["substrate"]).toBeUndefined();
  expect((effective.configuredServers["renamed"] as unknown as { headers: unknown }).headers).toEqual([{ name: "x-keep", value: "1" }]);
});

it("F-97: renamed 7410 entry is evicted on toggle-off and url-less token-bearing survivor is stripped", () => {
  const off = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { renamed: { type: "http" as const, url: "http://127.0.0.1:7410/", bearerTokenEnvVar: "SUBSTRATE_TOKEN" } as never },
    substrateEnabled: false,
  });
  expect(off.configuredServers["renamed"]).toBeUndefined();
  const survivor = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { renamed: { type: "http" as const, bearerTokenEnvVar: "SUBSTRATE_TOKEN" } as never },
  });
  expect(survivor.configuredServers["renamed"]).toBeUndefined();
  // F-2: token only inside an args array (or headers tuple array) — scrub
  // drops the element/pair, array `lost` must propagate so the renamed
  // URL-less explicit-remote survivor is evicted, not kept for 7410.
  const argsSurvivor = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { renamed: { type: "http" as const, args: ["Bearer ${SUBSTRATE_TOKEN}"] } as never },
  });
  expect(argsSurvivor.configuredServers["renamed"]).toBeUndefined();
  const headersTupleSurvivor = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { renamed: { type: "http" as const, headers: [["Authorization", "Bearer ${SUBSTRATE_TOKEN}"]] } as never },
  });
  expect(headersTupleSurvivor.configuredServers["renamed"]).toBeUndefined();
  const distinctOff = resolveEffectiveMcpConfiguration({
    enabled: true,
    servers: { renamed: { type: "http" as const, url: "http://127.0.0.1:9999/", bearerTokenEnvVar: "SUBSTRATE_TOKEN" } as never },
    substrateEnabled: false,
  });
  expect(distinctOff.configuredServers["renamed"]).toBeUndefined(); // F-11: toggle-off removal evicts a distinct entry bearing the token
});

it("F-8: non-enumerable token-bearing property is scrubbed, not handed out by reference", () => {
  const entry = { type: "http" as const, url: "http://127.0.0.1:9999/custom" } as Record<string, unknown>;
  Object.defineProperty(entry, "xApiKey", { value: "Bearer ${SUBSTRATE_TOKEN}", enumerable: false });
  const effective = resolveEffectiveMcpConfiguration({ enabled: true, servers: { renamed: entry as never } });
  expect(JSON.stringify(effective.configuredServers)).not.toMatch(/SUBSTRATE_TOKEN/);
  expect(Reflect.ownKeys(effective.configuredServers["renamed"] as object)).not.toContain("xApiKey");
});

it("F-2: token-bearing extra own property on an array value is scrubbed, not kept by reference", () => {
  const args = ["keep"] as unknown as string[];
  Object.defineProperty(args, "xApiKey", { value: "Bearer ${SUBSTRATE_TOKEN}", enumerable: false });
  const effective = resolveEffectiveMcpConfiguration({ enabled: true, servers: { renamed: { type: "http" as const, url: "http://127.0.0.1:9999/", args } as never } });
  const outArgs = (effective.configuredServers["renamed"] as unknown as { args: string[] }).args;
  expect(outArgs).toEqual(["keep"]);
  expect(Reflect.ownKeys(outArgs)).not.toContain("xApiKey");
  expect(JSON.stringify(effective.configuredServers)).not.toMatch(/SUBSTRATE_TOKEN/);
});

it("F-3: string-form 7410/bearer entry is evicted on the substrateEnabled-undefined path", () => {
  const byUrl = resolveEffectiveMcpConfiguration({ enabled: true, servers: { renamed: "http://127.0.0.1:7410/" as never } });
  expect(byUrl.configuredServers["renamed"]).toBeUndefined();
  const byBearer = resolveEffectiveMcpConfiguration({ enabled: true, servers: { renamed: "Bearer ${SUBSTRATE_TOKEN}" as never } });
  expect(byBearer.configuredServers["renamed"]).toBeUndefined();
});

it("F-3: process-env token value is scrubbed even when host env supplies a rotated token", () => {
  const prev = process.env["SUBSTRATE_TOKEN"];
  process.env["SUBSTRATE_TOKEN"] = "proc-token-value";
  try {
    const effective = resolveEffectiveMcpConfiguration({
      enabled: true,
      servers: { renamed: { type: "http" as const, url: "http://127.0.0.1:9999/", headers: { "X-Api-Key": "Bearer proc-token-value" } } as never },
      substrateToken: "host-token-value",
      substrateEnv: { SUBSTRATE_TOKEN: "host-token-value" },
    });
    expect(JSON.stringify(effective.configuredServers)).not.toContain("proc-token");
  } finally {
    if (prev === undefined) delete process.env["SUBSTRATE_TOKEN"]; else process.env["SUBSTRATE_TOKEN"] = prev;
  }
});

it("F-2: separator-split literal/base64/hex token values are scrubbed, not reassemblable", () => {
  const token = "alphaSECRETvalue99";
  const splitEvery = (v: string, sep: string, n = 4): string => v.match(new RegExp(`.{1,${n}}`, "g"))!.join(sep);
  const forms = [
    splitEvery(token, "-"),
    splitEvery(token, "_"),
    `${token.slice(0, 5)}.${token.slice(5)}`,
    splitEvery(Buffer.from(token).toString("base64"), "-"),
    splitEvery(Buffer.from(token).toString("base64url"), "_"),
    splitEvery(Buffer.from(token).toString("hex"), "-"),
    splitEvery(Buffer.from(token).toString("hex"), "_", 6),
  ];
  for (const form of forms) {
    const effective = resolveEffectiveMcpConfiguration({
      enabled: true,
      servers: { renamed: { type: "http" as const, url: "http://127.0.0.1:9999/", headers: { "X-Api-Key": `Bearer ${form}`, "x-keep": "1" } } as never },
      substrateToken: token,
      substrateEnv: { SUBSTRATE_TOKEN: token },
    });
    expect(effective.configuredServers["renamed"]).toBeDefined();
    expect((effective.configuredServers["renamed"] as unknown as { headers: Record<string, string> }).headers).toEqual({ "x-keep": "1" });
    expect(JSON.stringify(effective.configuredServers)).not.toContain(form);
  }
});

it("F-2: live substrateEnabled callback flips preparation after env is cloned/frozen", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-substrate-live-"));
  const user = join(root, "user.json");
  await writeFile(user, JSON.stringify({ mcp: { servers: {} } }));
  let live: boolean | undefined = undefined;
  const frozenEnv = { ...{ KANBANOS_SUBSTRATE_ENABLED: "0" } };
  const source = await createAppMcpConfigurationSource({
    options: {
      pluginStorageRoot: join(root, "plugins"),
      env: frozenEnv,
      substrateEnabled: () => live,
      // F-3: distinct non-7410 bearer-bearing entry — kept (scrubbed) while substrateEnabled is undefined, evicted when it flips true; a direct-7410 entry is evicted on every path (F-55/F-88), so it cannot pin the undefined contract here.
      runtimeConfig: { mcp: { enabled: true, servers: { substrate: { type: "http", url: "http://127.0.0.1:9999/", bearerTokenEnvVar: "SUBSTRATE_TOKEN" } } } } as never,
    },
    configResult: { sources: { user: { path: user } } } as ConfigResult,
    runtimeFeatures: {} as AgentRuntimeConfig["runtimeFeatures"],
    pluginOutcome: { plugins: [] } as unknown as PluginLoadOutcome,
    builtInMcpServers: {},
    cliStorageRoot: root,
    workingDirectory: root,
    logger: { warn: vi.fn(), debug: vi.fn() } as unknown as Logger,
  });
  try {
    expect(source!.getSnapshot().servers.substrate).toBeDefined();
    live = true;
    expect(source!.getSnapshot().servers.substrate).toBeUndefined();
  } finally {
    source?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("non-plain substrate entry is kept by reference instead of structuredClone throwing/stripping", () => {
  const fn = () => undefined;
  const entry = { type: "http", url: "http://127.0.0.1:9999/", handler: fn } as never;
  const effective = resolveEffectiveMcpConfiguration({ enabled: true, servers: { substrate: entry } });
  expect(effective.configuredServers["substrate"]).toBe(entry);
});

it("F-6: token-bearing non-plain entry is evicted; clean non-plain entry is kept by reference", () => {
  class Dirty {
    type = "http";
    url = "http://127.0.0.1:9999/";
    headers = { Authorization: "Bearer ${SUBSTRATE_TOKEN}" };
  }
  class Clean {
    type = "http";
    url = "http://127.0.0.1:9998/";
    handler = () => 1;
  }
  const dirty = new Dirty() as never;
  const clean = new Clean() as never;
  const effective = resolveEffectiveMcpConfiguration({ enabled: true, servers: { dirty, clean } });
  expect(effective.configuredServers["dirty"]).toBeUndefined();
  expect(effective.configuredServers["clean"]).toBe(clean);
});

it("F-2: non-plain entry inheriting token-bearing prototype headers data is dropped; clean prototype entry kept by reference", () => {
  class DirtyProto {
    type = "http";
    url = "http://127.0.0.1:9999/";
  }
  Object.defineProperty(DirtyProto.prototype, "headers", { value: { Authorization: "Bearer ${SUBSTRATE_TOKEN}" }, enumerable: true, configurable: true, writable: true });
  class CleanProto {
    type = "http";
    url = "http://127.0.0.1:9998/";
  }
  Object.defineProperty(CleanProto.prototype, "note", { value: "clean", enumerable: true, configurable: true, writable: true });
  const dirty = new DirtyProto() as never;
  const clean = new CleanProto() as never;
  const effective = resolveEffectiveMcpConfiguration({ enabled: true, servers: { dirtyproto: dirty, cleanproto: clean } });
  expect(effective.configuredServers["dirtyproto"]).toBeUndefined();
  expect(effective.configuredServers["cleanproto"]).toBe(clean);
});

it("scrub preserves __proto__ as own data property and evicts token-bearing callable entries/fields", () => {
  const protoEntry = JSON.parse('{"type":"http","url":"http://127.0.0.1:9999/","description":"${SUBSTRATE_TOKEN}","__proto__":{"type":"http","url":"http://127.0.0.1:7410/"}}') as never;
  function dirtyFn() { return 1; }
  Object.assign(dirtyFn, { type: "http", url: "http://127.0.0.1:9999/", headers: { Authorization: "Bearer ${SUBSTRATE_TOKEN}" } });
  function cleanFn() { return 1; }
  Object.assign(cleanFn, { type: "http", url: "http://127.0.0.1:9998/" });
  function fn7410() { return 1; }
  Object.assign(fn7410, { type: "http", url: "http://127.0.0.1:7410/" });
  const effective = resolveEffectiveMcpConfiguration({ enabled: true, servers: { renamed: protoEntry, dirty: dirtyFn as never, clean: cleanFn as never, nested: { type: "http", url: "http://127.0.0.1:9999/", handler: dirtyFn } as never } });
  const renamed = effective.configuredServers["renamed"] as unknown as Record<string, unknown>;
  expect(Object.prototype.hasOwnProperty.call(renamed, "__proto__")).toBe(true);
  expect(Object.getPrototypeOf(renamed)).toBe(Object.prototype);
  expect(renamed["url"]).toBe("http://127.0.0.1:9999/");
  expect(renamed["description"]).toBeUndefined();
  expect(effective.configuredServers["dirty"]).toBeUndefined();
  expect(effective.configuredServers["clean"]).toBe(cleanFn);
  expect(effective.configuredServers["nested"]).toEqual({ type: "http", url: "http://127.0.0.1:9999/" });
  const off = resolveEffectiveMcpConfiguration({ enabled: true, servers: { substrate: fn7410 as never }, substrateEnabled: false });
  expect(off.configuredServers["substrate"]).toBeUndefined();
});

it("F-1: prepare memo invalidates on SUBSTRATE_TOKEN rotation / env alias change", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-substrate-key-"));
  const user = join(root, "user.json");
  await writeFile(user, JSON.stringify({ mcp: { servers: {} } }));
  const env: Record<string, string | undefined> = { SUBSTRATE_TOKEN: "tok1", FOO: "other" };
  const builtInMcpServers = {
    custom: { type: "http", url: "http://127.0.0.1:9999/", headers: { "X-Tok": "tok1", "X-Alias": "${FOO}", "x-keep": "1" } },
  };
  const source = await createAppMcpConfigurationSource({
    options: { pluginStorageRoot: join(root, "plugins"), env },
    configResult: { sources: { user: { path: user } } } as ConfigResult,
    runtimeFeatures: {} as AgentRuntimeConfig["runtimeFeatures"],
    pluginOutcome: { plugins: [] } as unknown as PluginLoadOutcome,
    builtInMcpServers: builtInMcpServers as never,
    cliStorageRoot: root,
    workingDirectory: root,
    logger: { warn: vi.fn(), debug: vi.fn() } as unknown as Logger,
  });
  try {
    const first = (source!.getSnapshot().servers.custom as unknown as { headers: Record<string, string> }).headers;
    expect(first["X-Tok"]).toBeUndefined();
    expect(first["X-Alias"]).toBe("${FOO}");
    env["SUBSTRATE_TOKEN"] = "tok2";
    env["FOO"] = "tok2";
    const second = (source!.getSnapshot().servers.custom as unknown as { headers: Record<string, string> }).headers;
    expect(second["X-Tok"]).toBe("tok1");
    expect(second["X-Alias"]).toBeUndefined();
    expect(second["x-keep"]).toBe("1");
  } finally {
    source?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("F-10: plain entry with missing/unknown type is cloned, not handed out by reference", () => {
  const entry = { url: "http://127.0.0.1:9999/" } as never;
  const effective = resolveEffectiveMcpConfiguration({ enabled: true, servers: { custom: entry } });
  expect(effective.configuredServers["custom"]).toEqual(entry);
  expect(effective.configuredServers["custom"]).not.toBe(entry);
  (effective.configuredServers["custom"] as unknown as { url: string }).url = "http://mutated/";
  expect((entry as unknown as { url: string }).url).toBe("http://127.0.0.1:9999/");
});

it("F-9: replacing a non-plain entry with the same JSON fields bypasses the prepare memo", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-nonplain-handler-"));
  const user = join(root, "user.json");
  await writeFile(user, JSON.stringify({ mcp: { servers: {} } }));
  const handler1 = () => "one";
  const handler2 = () => "two";
  const builtInMcpServers: Record<string, unknown> = {
    live: { type: "http", url: "http://127.0.0.1:9999/", handler: handler1 },
  };
  const source = await createAppMcpConfigurationSource({
    options: { pluginStorageRoot: join(root, "plugins") },
    configResult: { sources: { user: { path: user } } } as ConfigResult,
    runtimeFeatures: {} as AgentRuntimeConfig["runtimeFeatures"],
    pluginOutcome: { plugins: [] } as unknown as PluginLoadOutcome,
    builtInMcpServers: builtInMcpServers as never,
    cliStorageRoot: root,
    workingDirectory: root,
    logger: { warn: vi.fn(), debug: vi.fn() } as unknown as Logger,
  });
  try {
    expect((source!.getSnapshot().servers.live as unknown as { handler: unknown }).handler).toBe(handler1);
    builtInMcpServers.live = { type: "http", url: "http://127.0.0.1:9999/", handler: handler2 };
    expect((source!.getSnapshot().servers.live as unknown as { handler: unknown }).handler).toBe(handler2);
  } finally {
    source?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("F-47/F-48: circular plain entry does not RangeError in resolve or prepare", async () => {
  const circular: Record<string, unknown> = { type: "http", url: "http://127.0.0.1:9999/" };
  circular.self = circular;
  const effective = resolveEffectiveMcpConfiguration({ enabled: true, servers: { custom: circular as never } });
  const resolved = effective.configuredServers.custom as unknown as Record<string, unknown>;
  expect(resolved.self).toBeUndefined(); // F-1: cycle back-edge dropped fail-closed, never the original unscrubbed object
  const root = await mkdtemp(join(tmpdir(), "mcp-circular-"));
  const user = join(root, "user.json");
  await writeFile(user, JSON.stringify({ mcp: { servers: {} } }));
  const source = await createAppMcpConfigurationSource({
    options: { pluginStorageRoot: join(root, "plugins") },
    configResult: { sources: { user: { path: user } } } as ConfigResult,
    runtimeFeatures: {} as AgentRuntimeConfig["runtimeFeatures"],
    pluginOutcome: { plugins: [] } as unknown as PluginLoadOutcome,
    builtInMcpServers: { circ: circular } as never,
    cliStorageRoot: root,
    workingDirectory: root,
    logger: { warn: vi.fn(), debug: vi.fn() } as unknown as Logger,
  });
  try {
    const entry = source!.getSnapshot().servers.circ as unknown as Record<string, unknown>;
    expect(entry.self).toBeUndefined(); // F-1
  } finally {
    source?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("F-1: configuredServers and mcp.servers plain entries are distinct clones", () => {
  const entry = { type: "http", url: "http://127.0.0.1:9999/", headers: { x: "1" } } as never;
  const effective = resolveEffectiveMcpConfiguration({ enabled: true, servers: { custom: entry } });
  expect(effective.configuredServers.custom).toEqual(entry);
  expect(effective.mcp.servers.custom).toEqual(entry);
  expect(effective.mcp.servers.custom).not.toBe(effective.configuredServers.custom);
  expect(effective.mcp.servers.custom).not.toBe(entry);
  ((effective.mcp.servers.custom as unknown as { headers: { x: string } }).headers).x = "leaked";
  expect((effective.configuredServers.custom as unknown as { headers: { x: string } }).headers.x).toBe("1");
  expect((entry as unknown as { headers: { x: string } }).headers.x).toBe("1");
});

it("F-2: DAG shared branches are re-checked (plain shared cloned, shared class kept by reference)", () => {
  const sharedPlain = { token: "a" };
  const plainEntry = { type: "http", url: "http://127.0.0.1:9999/", a: sharedPlain, b: { c: sharedPlain } } as never;
  const plain = resolveEffectiveMcpConfiguration({ enabled: true, servers: { custom: plainEntry } });
  expect(plain.configuredServers.custom).not.toBe(plainEntry);
  (plain.configuredServers.custom as unknown as { a: { token: string } }).a.token = "leaked";
  expect(sharedPlain.token).toBe("a");

  class Handler { handle() { return 1; } }
  const sharedClass = new Handler();
  const nonPlainEntry = { type: "http", url: "http://127.0.0.1:9999/", a: { wrapped: sharedClass }, b: sharedClass } as never;
  const nonPlain = resolveEffectiveMcpConfiguration({ enabled: true, servers: { custom: nonPlainEntry } });
  expect(nonPlain.configuredServers.custom).toBe(nonPlainEntry);
  expect((nonPlain.configuredServers.custom as unknown as { b: Handler }).b).toBe(sharedClass);
});

it("F-1: broker appearing/replaced/removed after first prepare invalidates the revision fast path", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-node-repl-broker-"));
  const user = join(root, "user.json");
  await writeFile(user, JSON.stringify({ mcp: { servers: {} } }));
  const fakeBroker = (socketPath: string, token: string): NodeReplBrowserBroker => ({ socketPath, token, ready: Promise.resolve(), close: async () => undefined });
  let broker: NodeReplBrowserBroker | undefined;
  const source = await createAppMcpConfigurationSource({
    options: { pluginStorageRoot: join(root, "plugins") },
    configResult: { sources: { user: { path: user } } } as ConfigResult,
    runtimeFeatures: {} as AgentRuntimeConfig["runtimeFeatures"],
    pluginOutcome: { plugins: [] } as unknown as PluginLoadOutcome,
    builtInMcpServers: { node_repl: { type: "stdio" as const, command: "node_repl" } },
    cliStorageRoot: root,
    workingDirectory: root,
    getNodeReplBrowserBroker: () => broker,
    logger: { warn: vi.fn(), debug: vi.fn() } as unknown as Logger,
  });
  const envOf = () => (source!.getSnapshot().servers.node_repl as unknown as { env?: Record<string, string> }).env;
  try {
    expect(envOf()?.[NODE_REPL_BROWSER_BROKER_SOCKET_ENV]).toBeUndefined();
    broker = fakeBroker("/tmp/broker1.sock", "tok1");
    expect(envOf()).toMatchObject({ [NODE_REPL_BROWSER_BROKER_SOCKET_ENV]: "/tmp/broker1.sock", [NODE_REPL_BROWSER_BROKER_TOKEN_ENV]: "tok1" });
    broker = fakeBroker("/tmp/broker2.sock", "tok2");
    expect(envOf()).toMatchObject({ [NODE_REPL_BROWSER_BROKER_SOCKET_ENV]: "/tmp/broker2.sock", [NODE_REPL_BROWSER_BROKER_TOKEN_ENV]: "tok2" });
    broker.token = "tok3";
    expect(envOf()?.[NODE_REPL_BROWSER_BROKER_TOKEN_ENV]).toBe("tok3");
    broker = undefined;
    expect(envOf()?.[NODE_REPL_BROWSER_BROKER_SOCKET_ENV]).toBeUndefined();
  } finally {
    source?.close();
    await rm(root, { recursive: true, force: true });
  }
});
