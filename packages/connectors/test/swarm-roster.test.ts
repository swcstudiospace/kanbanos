import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSubstrateMcpEntry, decideSubstrateAttachState, parseSwarmRoster } from "../src/index.js";

const agent = (id: string, patch: Record<string, unknown> = {}) => ({
  id,
  slug: `${id.toLowerCase()}-role`,
  name: `Agent ${id}`,
  description: "d",
  tools: ["Read"],
  registered_tools: [{ name: "swarm_plan", owner: "A01" }],
  capabilities: ["x.y"],
  ...patch,
});
const manifest = (agents: unknown[]) =>
  JSON.stringify({ schema: "swarm.manifest.v1", shared_baseline: { tools: ["shared_verdict"], skills: ["swarm-core"] }, agents });

describe("parseSwarmRoster", () => {
  it("loads every valid agent with merged tools and baseline skills", () => {
    const roster = parseSwarmRoster(manifest([agent("A01"), agent("A02")]));
    expect(roster.agents.map((a) => a.id)).toEqual(["A01", "A02"]);
    expect(roster.agents[0]).toMatchObject({ slug: "a01-role", tools: ["Read", "swarm_plan", "shared_verdict"], skills: ["swarm-core"], skillDir: "skills/a01-role" });
    expect(roster.quarantined).toEqual([]);
  });

  it("quarantines malformed and duplicate entries without losing the rest", () => {
    const roster = parseSwarmRoster(
      manifest([agent("A01"), agent("A02", { tools: "Read" }), agent("A05", { registered_tools: [{ owner: "A05" }] }), { id: "A03" }, agent("A04", { slug: "a01-role" }), 7]),
    );
    expect(roster.agents.map((a) => a.id)).toEqual(["A01"]);
    expect(roster.quarantined.map((q) => q.id)).toEqual(["A02", "A05", "A03", "A04", "#5"]);
  });

  it("rejects a manifest that is not swarm.manifest.v1 or has no agents array", () => {
    expect(() => parseSwarmRoster("{")).toThrow(/not valid JSON/);
    expect(() => parseSwarmRoster(JSON.stringify({ schema: "other", agents: [] }))).toThrow(/swarm.manifest.v1/);
    expect(() => parseSwarmRoster(JSON.stringify({ schema: "swarm.manifest.v1" }))).toThrow(/agents array/);
  });

  const real = join(__dirname, "../../../connectors/swarm/agents.json");
  it.skipIf(!existsSync(real))("loads all 30 agents from the pinned swarm checkout with nothing quarantined", () => {
    const roster = parseSwarmRoster(readFileSync(real, "utf8"));
    expect(roster.agents).toHaveLength(30);
    expect(roster.quarantined).toEqual([]);
  });
});

describe("substrate attach", () => {
  it("never blocks a session: each missing precondition maps to a non-attached state", () => {
    const base = { enabled: true, hasCredential: true, reachable: true, registered: true };
    expect(decideSubstrateAttachState(base)).toBe("attached");
    expect(decideSubstrateAttachState({ ...base, enabled: false })).toBe("detached");
    expect(decideSubstrateAttachState({ ...base, hasCredential: false })).toBe("needs-credentials");
    expect(decideSubstrateAttachState({ ...base, reachable: false })).toBe("offline");
    expect(decideSubstrateAttachState({ ...base, reachable: undefined })).toBe("attaching");
    expect(decideSubstrateAttachState({ ...base, registered: false })).toBe("attaching");
  });

  it("only builds loopback http MCP entries and keeps the token out of the config", () => {
    expect(buildSubstrateMcpEntry("http://127.0.0.1:7410", "SUBSTRATE_TOKEN")).toEqual({ type: "http", url: "http://127.0.0.1:7410/", bearerTokenEnvVar: "SUBSTRATE_TOKEN" });
    // Loopback aliases are valid 7410 targets (evicted as built-in elsewhere);
    // non-loopback/https reject too.
    expect(buildSubstrateMcpEntry("http://localhost:7410", "SUBSTRATE_TOKEN")).toEqual({ type: "http", url: "http://localhost:7410/", bearerTokenEnvVar: "SUBSTRATE_TOKEN" });
    expect(buildSubstrateMcpEntry("http://[::1]:7410", "SUBSTRATE_TOKEN")).toEqual({ type: "http", url: "http://[::1]:7410/", bearerTokenEnvVar: "SUBSTRATE_TOKEN" });
    expect(() => buildSubstrateMcpEntry("https://substrate.example.com", "SUBSTRATE_TOKEN")).toThrow(/loopback/);
    expect(() => buildSubstrateMcpEntry("http://foo.localhost:7410", "SUBSTRATE_TOKEN")).toThrow(/loopback/); // F-12 (round2): builder accepts only canonical 127.0.0.1/localhost/[::1]
    expect(buildSubstrateMcpEntry("http://127.0.0.1:7410")).toEqual({ type: "http", url: "http://127.0.0.1:7410/" }); // F-9: bearer-less proxy-shaped entry compiles/mints bearer-less (mergeSubstrateMcpEntry still refuses direct-7410)
    expect(() => buildSubstrateMcpEntry("http://127.0.0.1:7410", "token value")).toThrow(/environment variable/);
  });
});
