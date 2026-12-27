import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PhoenixDispatchError } from "@kanbanos/connectors";
import { HookEventName } from "@kanbanos/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createSessionHookAssembler } from "../src/core-prompt-router.js";
import {
  createSwarmRuntime,
  type SwarmRuntimeOptions,
  type SwarmSupervisorPort,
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

function fakeSupervisor(dispatch: SwarmSupervisorPort["dispatch"]): SwarmSupervisorPort {
  return {
    start: vi.fn(async () => ({}) as never),
    drain: vi.fn(async () => {}),
    dispatch,
    healthWire: () => ({ status: "down", roster: [], quarantined: [] }),
  };
}

describe("swarm runtime", () => {
  it("turns the roster into 30 callable agent profiles", async () => {
    const runtime = createSwarmRuntime({
      boot,
      logger,
      createSupervisor: () => fakeSupervisor(async (work) => work()),
    });
    await runtime.ready;
    const profiles = runtime.agentProfiles();
    expect(profiles).toHaveLength(30);
    expect(profiles[0]).toMatchObject({
      name: "a01-agent",
      systemPrompt: "Orchestrate the swarm.",
      tools: ["Read", "swarm_status"],
    });
  });

  it("drains on toggle-off and withdraws agents and tools", async () => {
    const supervisor = fakeSupervisor(async (work) => work());
    const runtime = createSwarmRuntime({ boot, logger, createSupervisor: () => supervisor });
    await runtime.ready;
    expect(supervisor.start).toHaveBeenCalledTimes(1);
    runtime.setEnabled(false);
    expect(supervisor.drain).toHaveBeenCalledTimes(1);
    expect(runtime.agentProfiles()).toEqual([]);
    expect(runtime.tools()).toEqual([]);
  });

  it("answers swarm tools with a typed unavailable failure while Phoenix is down", async () => {
    const runtime = createSwarmRuntime({
      boot,
      logger,
      createSupervisor: () =>
        fakeSupervisor(async () => {
          throw new PhoenixDispatchError("down");
        }),
    });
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
        message: expect.stringContaining("swarm unavailable (down)"),
      });
    }
  });

  it("reports down with the real supervisor when the Phoenix binary is absent", async () => {
    const runtime = createSwarmRuntime({ boot, logger });
    await runtime.ready;
    await vi.waitFor(async () => expect((await runtime.health()).status).toBe("down"));
    await runtime.dispose();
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
