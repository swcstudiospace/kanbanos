import { describe, expect, it } from "vitest";

import { aggregateSlashCommands } from "../src/collisions.js";
import { CONNECTOR_IDS } from "../src/contract.js";
import type { ConnectorId, ConnectorSnapshot, ConnectorState } from "../src/contract.js";
import { manifest } from "./helpers.js";

function snapshot(
  commands: Partial<Record<ConnectorId, string[]>>,
  states: Partial<Record<ConnectorId, ConnectorState>> = {},
): ConnectorSnapshot {
  return Object.fromEntries(
    CONNECTOR_IDS.map((id) => [
      id,
      {
        manifest: manifest(id),
        status: { state: states[id] ?? "ready", reasons: states[id] === "unavailable" ? ["not checked out"] : [], checkedAt: "t" },
        surface: { slashCommands: (commands[id] ?? []).map((name) => ({ name })) },
      },
    ]),
  ) as unknown as ConnectorSnapshot;
}

const none = new Set<string>();

describe("aggregateSlashCommands", () => {
  it("gives unique commands both a qualified key and a bare alias", () => {
    const { commands, collisions } = aggregateSlashCommands(snapshot({ core: ["gsd-poteto"], swarm: ["swarm"] }), { builtinNames: none });
    expect(commands.map((c) => [c.qualified, c.bare])).toEqual([
      ["core:gsd-poteto", "gsd-poteto"],
      ["swarm:swarm", "swarm"],
    ]);
    expect(collisions).toEqual([]);
  });

  it("resolves /realm to Swarm by default ownership (Ultrathink copy stays reachable by qualified name)", () => {
    const { commands, collisions } = aggregateSlashCommands(snapshot({ swarm: ["realm"], ultrathink: ["realm"] }), { builtinNames: none });
    expect(collisions).toEqual([{ name: "realm", winner: "swarm", losers: ["ultrathink"], reason: "ownership" }]);
    expect(commands.filter((c) => c.bare === "realm").map((c) => c.connector)).toEqual(["swarm"]);
    expect(commands.map((c) => c.qualified)).toEqual(["swarm:realm", "ultrathink:realm"]);
  });

  it("a Realm-owned /realm wins when ownership says so", () => {
    const { collisions } = aggregateSlashCommands(snapshot({ swarm: ["realm"], realm: ["realm"] }), { builtinNames: none, ownership: { realm: "realm" } });
    expect(collisions[0]).toMatchObject({ winner: "realm", losers: ["swarm"], reason: "ownership" });
  });

  it("falls back to precedence when there is no designated owner", () => {
    const { collisions, commands } = aggregateSlashCommands(snapshot({ substrate: ["shared"], core: ["shared"], realm: ["shared"] }), { builtinNames: none });
    expect(collisions).toEqual([{ name: "shared", winner: "core", losers: ["substrate", "realm"], reason: "precedence" }]);
    expect(commands.find((c) => c.connector === "core")?.bare).toBe("shared");
  });

  it("never lets a connector shadow a KanbanOS built-in", () => {
    const { commands, shadowedBuiltins } = aggregateSlashCommands(snapshot({ core: ["mcp", "x"] }), { builtinNames: new Set(["mcp"]) });
    expect(shadowedBuiltins).toEqual(["mcp"]);
    expect(commands.find((c) => c.qualified === "core:mcp")?.bare).toBeUndefined();
    expect(commands.find((c) => c.qualified === "core:x")?.bare).toBe("x");
  });

  it("lists commands of an unavailable connector as unavailable with the reason", () => {
    const { commands } = aggregateSlashCommands(snapshot({ realm: ["realm-up"] }, { realm: "unavailable" }), { builtinNames: none });
    expect(commands).toEqual([
      expect.objectContaining({ qualified: "realm:realm-up", available: false, unavailableReason: "not checked out" }),
    ]);
  });

  it("withholds a version_mismatch connector (unpinned code) while still listing its commands", () => {
    const { commands } = aggregateSlashCommands(snapshot({ swarm: ["swarm"] }, { swarm: "version_mismatch" }), { builtinNames: none });
    expect(commands[0]).toMatchObject({ qualified: "swarm:swarm", available: false });
  });

  it("gives the bare alias to an available loser when the precedence winner is unavailable", () => {
    const { commands, collisions } = aggregateSlashCommands(
      snapshot({ core: ["shared"], swarm: ["shared"] }, { core: "unavailable" }),
      { builtinNames: none },
    );
    expect(commands.find((c) => c.connector === "swarm")?.bare).toBe("shared");
    expect(commands.find((c) => c.connector === "core")?.bare).toBeUndefined();
    expect(collisions).toEqual([{ name: "shared", winner: "swarm", losers: ["core"], reason: "precedence" }]);
  });

  it("gives the bare alias to an available loser when the ownership winner is version_mismatch", () => {
    const { commands, collisions } = aggregateSlashCommands(
      snapshot({ swarm: ["realm"], ultrathink: ["realm"] }, { swarm: "version_mismatch" }),
      { builtinNames: none },
    );
    expect(commands.find((c) => c.connector === "ultrathink")?.bare).toBe("realm");
    expect(collisions[0]).toMatchObject({ winner: "ultrathink", reason: "ownership" });
  });

  it("assigns no bare alias when every provider is unavailable", () => {
    const { commands } = aggregateSlashCommands(
      snapshot({ core: ["shared"], swarm: ["shared"] }, { core: "unavailable", swarm: "unavailable" }),
      { builtinNames: none },
    );
    expect(commands.every((c) => c.bare === undefined)).toBe(true);
    expect(commands.map((c) => c.qualified)).toEqual(["core:shared", "swarm:shared"]);
  });

  it("keeps degraded connectors' commands available", () => {
    const { commands } = aggregateSlashCommands(snapshot({ swarm: ["swarm"] }, { swarm: "degraded" }), { builtinNames: none });
    expect(commands[0]?.available).toBe(true);
  });
});
