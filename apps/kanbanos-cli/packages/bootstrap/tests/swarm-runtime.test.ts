import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookEventName } from "@kanbanos/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSessionHookAssembler } from "../src/core-prompt-router.js";
import {
  createSwarmRuntime,
  swarmUnavailableMessage,
  type SwarmRuntimeOptions,
} from "../src/swarm-runtime.js";

const logger = {
  child: () => logger,
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as unknown as SwarmRuntimeOptions["logger"];

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "swarm-runtime-"));
  const checkout = join(root, "connectors/swarm");
  await mkdir(join(checkout, ".claude/agents"), { recursive: true });
  const agents = Array.from({ length: 30 }, (_, index) => {
    const number = String(index + 1).padStart(2, "0");
    return {
      id: `A${number}`,
      slug: `a${number}-agent`,
      name: `Agent ${number}`,
      description: "does work",
      tools: ["Read"],
      registered_tools: [{ name: "swarm_status" }],
    };
  });
  await writeFile(
    join(checkout, "agents.json"),
    JSON.stringify({ schema: "swarm.manifest.v1", agents }),
  );
  await writeFile(
    join(checkout, ".claude/agents/a01-agent.md"),
    "---\nname: a01-agent\n---\nOrchestrate the swarm.\n",
  );
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const boot = {
  rootsReady: Promise.resolve(),
  connectorsRoot: () => root,
  snapshot: () => ({ swarm: { status: { state: "ready" } } }),
} as unknown as SwarmRuntimeOptions["boot"];

describe("swarm runtime", () => {
  it("turns the roster into 30 callable agent profiles", async () => {
    const runtime = createSwarmRuntime({ boot, logger });
    await runtime.ready;
    const profiles = runtime.agentProfiles();
    expect(profiles).toHaveLength(30);
    expect(profiles[0]).toMatchObject({
      name: "a01-agent",
      systemPrompt: "Orchestrate the swarm.",
      tools: ["Read", "swarm_status"],
    });
  });

  it("falls back to manifest instructions when one agent .md is unreadable (non-ENOENT)", async () => {
    const lateRoot = await mkdtemp(join(tmpdir(), "swarm-runtime-unreadable-"));
    try {
      const checkout = join(lateRoot, "connectors/swarm");
      // A directory where a01's .md should be: readFile fails EISDIR, not ENOENT.
      await mkdir(join(checkout, ".claude/agents/a01-agent.md"), { recursive: true });
      const agents = ["a01", "a02"].map((slug, index) => ({
        id: `A0${index + 1}`,
        slug: `${slug}-agent`,
        name: `Agent ${index + 1}`,
        description: "does work",
        tools: ["Read"],
        registered_tools: [{ name: "swarm_status" }],
      }));
      await writeFile(join(checkout, "agents.json"), JSON.stringify({ schema: "swarm.manifest.v1", agents }));
      const lateBoot = {
        rootsReady: Promise.resolve(),
        connectorsRoot: () => lateRoot,
        snapshot: () => ({ swarm: { status: { state: "ready" } } }),
      } as unknown as SwarmRuntimeOptions["boot"];
      const runtime = createSwarmRuntime({ boot: lateBoot, logger });
      await runtime.ready;
      const profiles = runtime.agentProfiles();
      expect(profiles).toHaveLength(2);
      expect(profiles[0]?.systemPrompt).toContain("does work");
      expect(profiles[0]?.systemPrompt).toContain("`a01-agent`");
      // 部分 profile 读取失败不得藏起全部 swarm_*（名册已解析即注册）。
      expect(runtime.tools()).toHaveLength(8);
    } finally {
      await rm(lateRoot, { recursive: true, force: true });
    }
  });

  it("withdraws agents and tools on toggle-off", async () => {
    const runtime = createSwarmRuntime({ boot, logger });
    await runtime.ready;
    runtime.setEnabled(false);
    expect(runtime.agentProfiles()).toEqual([]);
    expect(runtime.tools()).toEqual([]);
  });

  it("does not misattribute a load failure (enabled but unavailable) as toggle-off", () => {
    // 开关未收敛（undefined，load 在途）同样不得报 disabled。
    expect(swarmUnavailableMessage(undefined, false)).toContain("load-failed");
    expect(swarmUnavailableMessage(undefined, false)).not.toContain("disabled");
    expect(swarmUnavailableMessage(true, false)).toContain("load-failed");
    expect(swarmUnavailableMessage(true, false)).not.toContain("disabled");
    expect(swarmUnavailableMessage(false, false)).toContain("disabled");
    expect(swarmUnavailableMessage(true, true)).toContain("no-wire-contract");
  });

  it("registers no swarm tools when the roster cannot be loaded", async () => {
    const emptyRoot = await mkdtemp(join(tmpdir(), "swarm-runtime-empty-"));
    try {
      const lateBoot = {
        rootsReady: Promise.resolve(),
        connectorsRoot: () => emptyRoot,
        snapshot: () => ({ swarm: { status: { state: "ready" } } }),
      } as unknown as SwarmRuntimeOptions["boot"];
      const runtime = createSwarmRuntime({ boot: lateBoot, logger });
      await runtime.ready;
      expect(runtime.agentProfiles()).toEqual([]);
      expect(runtime.tools()).toEqual([]);
    } finally {
      await rm(emptyRoot, { recursive: true, force: true });
    }
  });

  it("refuses already-registered swarm tools after toggle-off", async () => {
    const runtime = createSwarmRuntime({ boot, logger });
    await runtime.ready;
    const [tool] = runtime.tools();
    runtime.setEnabled(false);
    await expect(tool!.handler({}, {} as never)).resolves.toMatchObject({
      result: false,
      message: expect.stringContaining("disabled"),
    });
  });

  it("exposes the typed unavailable message for the host-tool wrapper after toggle-off (F-15)", async () => {
    const runtime = createSwarmRuntime({ boot, logger });
    await runtime.ready;
    const [tool] = runtime.tools();
    runtime.setEnabled(false);
    expect(tool!.unavailableMessage?.()).toContain("disabled");
    expect(tool!.unavailableMessage?.()).not.toContain("not available in this session");
  });

  it("re-reads the snapshot after rootsReady instead of latching boot-disabled (F-17)", async () => {
    let state = "ready";
    let resolveRoots!: () => void;
    const rootsReady = new Promise<void>((resolve) => {
      resolveRoots = resolve;
    });
    const lateBoot = {
      rootsReady,
      connectorsRoot: () => root,
      snapshot: () => ({ swarm: { status: { state } } }),
    } as unknown as SwarmRuntimeOptions["boot"];
    const runtime = createSwarmRuntime({ boot: lateBoot, logger });
    state = "disabled";
    resolveRoots();
    await runtime.ready;
    expect(runtime.tools()).toEqual([]);
    expect(runtime.agentProfiles()).toEqual([]);
  });

  it("answers swarm tools with a typed unavailable failure", async () => {
    const runtime = createSwarmRuntime({ boot, logger });
    await runtime.ready;
    const tools = runtime.tools();
    expect(tools.map((tool) => tool.metadata.name)).toEqual([
      "swarm_status",
      "swarm_assignment",
      "swarm_plan",
      "swarm_ingest",
      "swarm_transition",
      "swarm_gate",
      "swarm_catalog",
      "swarm_tool_call",
    ]);
    for (const tool of tools) {
      await expect(tool.handler({}, {} as never)).resolves.toMatchObject({
        result: false,
        message: expect.stringContaining("swarm unavailable"),
      });
    }
  });
});

describe("session internalHooks", () => {
  it("include the Core router next to host and built-in hooks", () => {
    const host = { event: HookEventName.SessionStart, callback: () => undefined };
    const builtIn = { event: HookEventName.UserPromptSubmit, callback: () => undefined };
    const assemble = createSessionHookAssembler(
      { isCoreReady: () => true, connectorsRoot: () => root },
      [builtIn],
    );
    const hooks = assemble([host]);
    expect(hooks).toHaveLength(3);
    expect(hooks[0]).toBe(host);
    expect(hooks[1]?.descriptor?.commandDisplay).toBe("Core router");
    expect(hooks[2]).toBe(builtIn);
    // 同一个路由 hook 实例供所有会话复用。
    expect(assemble()[0]).toBe(hooks[1]);
  });
});
