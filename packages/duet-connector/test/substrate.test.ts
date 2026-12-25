import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { createSubstrateUpstream, type SubstrateUpstream } from "../src/substrate.js";
import { createCatalog, type Catalog } from "../src/tools/catalog.js";
import { SUBSTRATE_READ_TOOLS, SUBSTRATE_WRITE_TOOLS } from "../src/tools/substrate.js";
import type { ToolDef } from "../src/tools/types.js";
import { fakeRun, textOf } from "./fixture.js";
import { startFakeUpstream, type FakeUpstream } from "./fake-upstream.js";

const SECRET = "substrate-secret-value";

function fakeSubstrate(overrides: Partial<SubstrateUpstream> = {}): SubstrateUpstream {
  return {
    listTools: vi.fn(async () => [
      {
        name: "memory_brief",
        description: "Brief the memory for a topic.",
        inputSchema: { type: "object", properties: { topic: { type: "string" } } },
      },
    ]),
    callTool: vi.fn(async (name: string) => ({ content: [{ type: "text", text: `ok ${name}` }] })),
    close: vi.fn(async () => undefined),
    ...overrides,
  };
}

function catalogWith(
  substrate: SubstrateUpstream | undefined,
  now: () => number = () => 0,
): Catalog {
  const config = loadConfig({ SUBSTRATE_TOKEN: SECRET });
  return createCatalog({ config, run: fakeRun(), substrate, now });
}

async function entry(catalog: Catalog, name: string): Promise<ToolDef> {
  const found = await catalog.get(name);
  if (found === undefined) throw new Error(`tool not listed: ${name}`);
  return found.def;
}

describe("substrate tools", () => {
  it("lists exactly the allowed names and nothing else", async () => {
    const catalog = catalogWith(fakeSubstrate());
    const names = (await catalog.list()).map((listed) => listed.def.name);
    const allowed = [...SUBSTRATE_READ_TOOLS, ...SUBSTRATE_WRITE_TOOLS];
    expect(allowed).toHaveLength(21);
    for (const name of allowed) expect(names).toContain(name);
    expect(await catalog.get("admin_wipe")).toBeUndefined();
  });

  it("takes the description from upstream and states whether the tool writes", async () => {
    const catalog = catalogWith(fakeSubstrate());
    const brief = await entry(catalog, "memory_brief");
    const emit = await entry(catalog, "events_emit");
    expect(brief.description).toBe("Brief the memory for a topic. Reads only.");
    expect(brief.readOnly).toBe(true);
    expect(emit.readOnly).toBe(false);
    expect(emit.description).toContain("Write: changes shared substrate state.");
  });

  it("forwards the tool name and its arguments unchanged", async () => {
    const substrate = fakeSubstrate();
    const catalog = catalogWith(substrate);
    const tool = await entry(catalog, "memory_brief");
    await tool.run({ topic: "deploys" }, catalog.context);
    expect(substrate.callTool).toHaveBeenCalledWith("memory_brief", { topic: "deploys" });
  });

  it("removes the substrate token from text returned by substrate", async () => {
    const substrate = fakeSubstrate({
      callTool: vi.fn(async () => ({ content: [{ type: "text", text: `leaked ${SECRET} here` }] })),
    });
    const catalog = catalogWith(substrate);
    const tool = await entry(catalog, "memory_brief");
    const result = await tool.run({}, catalog.context);
    expect(textOf(result)).toBe("leaked [redacted] here");
    expect(result.isError).toBeUndefined();
  });

  it("reports an upstream failure as a redacted tool error", async () => {
    const substrate = fakeSubstrate({
      callTool: vi.fn(async () => {
        throw new Error(`socket to ${SECRET} closed`);
      }),
    });
    const catalog = catalogWith(substrate);
    const tool = await entry(catalog, "memory_brief");
    const result = await tool.run({}, catalog.context);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("substrate-mcp call failed: socket to [redacted] closed");
  });

  it("keeps the tools listed with fallback descriptions when tools/list fails", async () => {
    const substrate = fakeSubstrate({
      listTools: vi.fn(async () => {
        throw new Error("connection refused");
      }),
    });
    const catalog = catalogWith(substrate);
    const brief = await entry(catalog, "memory_brief");
    expect(brief.description).toBe("Substrate tool memory_brief. Reads only.");
    const listed = await catalog.list();
    expect(listed.find((item) => item.def.name === "memory_brief")?.unavailable).toBeUndefined();
  });

  it("marks every substrate tool unavailable when no token is configured", async () => {
    const catalog = createCatalog({ config: loadConfig({}), run: fakeRun(), substrate: undefined });
    const listed = await catalog.list();
    const substrateEntries = listed.filter((item) => item.def.module === "substrate");
    expect(substrateEntries).toHaveLength(21);
    for (const item of substrateEntries) {
      expect(item.unavailable).toBe("SUBSTRATE_TOKEN is not set");
    }
  });

  it("caches tools/list for the cache window and refreshes after it", async () => {
    let clock = 0;
    const substrate = fakeSubstrate();
    const catalog = catalogWith(substrate, () => clock);
    await catalog.list();
    await catalog.list();
    expect(substrate.listTools).toHaveBeenCalledTimes(1);
    clock = 61_000;
    await catalog.list();
    expect(substrate.listTools).toHaveBeenCalledTimes(2);
  });
});

describe("createSubstrateUpstream over HTTP", () => {
  let upstream: FakeUpstream;

  beforeEach(async () => {
    upstream = await startFakeUpstream("upstream-token-value");
  });

  afterEach(async () => {
    await upstream.close();
  });

  it("sends the bearer token, lists the upstream tools and calls one", async () => {
    const client = createSubstrateUpstream({
      url: upstream.url,
      token: "upstream-token-value",
      clientVersion: "0.0.0-test",
    });
    try {
      const tools = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["echo"]);
      const result = (await client.callTool("echo", { text: "hi" })) as {
        content: { text: string }[];
      };
      expect(result.content[0]?.text).toBe("echo:hi");
      expect(upstream.authorizations.length).toBeGreaterThan(0);
      for (const header of upstream.authorizations) {
        expect(header).toBe("Bearer upstream-token-value");
      }
    } finally {
      await client.close();
    }
  });

  it("fails when the upstream refuses the token", async () => {
    const client = createSubstrateUpstream({
      url: upstream.url,
      token: "wrong-token-value",
      clientVersion: "0.0.0-test",
    });
    try {
      await expect(client.listTools()).rejects.toThrow();
    } finally {
      await client.close();
    }
  });
});
