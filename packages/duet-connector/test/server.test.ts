import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import type { ProcessResult } from "../src/exec.js";
import { createDuetServer } from "../src/server.js";
import { createCatalog, type Catalog } from "../src/tools/catalog.js";
import { fakeRun, makeFixture, textOf, type Fixture } from "./fixture.js";

const SECRET = "substrate-secret-value";

/** The version-1 catalog, pinned: adding or removing a tool must change this list on purpose. */
const EXPECTED_NAMES = [
  "coord_drift_scan",
  "coord_handoff",
  "coord_handoff_verify",
  "docs_search",
  "events_emit",
  "events_query",
  "events_verify",
  "graph_claim",
  "graph_complete",
  "graph_frontier",
  "graph_get",
  "graph_health",
  "graph_heartbeat",
  "graph_release",
  "gsd_blast_radius_scan",
  "gsd_milestone_close_check",
  "gsd_planning_health",
  "gsd_planning_stats",
  "gsd_progress_report",
  "htil_answer",
  "htil_ask",
  "loop_health",
  "memory_brief",
  "memory_recall",
  "memory_search",
  "memory_write",
  "swarm_live",
  "swarm_plan",
  "swarm_receipt_export",
  "swarm_status",
];

/** Connects a client to a fresh server over in-memory transports, the same protocol path a host uses. */
async function connect(catalog: Catalog) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createDuetServer(catalog);
  await server.connect(serverSide);
  const client = new Client({ name: "server-test", version: "0.0.0" });
  await client.connect(clientSide);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const fixture = await makeFixture();
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe("createDuetServer", () => {
  it("lists the full catalog with read-only hints and marks unconfigured tools unavailable", async () => {
    await withFixture(async (fixture) => {
      const config = loadConfig({
        DUET_REPO_ROOTS: fixture.repoRoot,
        SWARM_ROOT: fixture.swarmRoot,
        GSD_PSTACK_ROOT: fixture.gsdRoot,
      });
      const session = await connect(
        createCatalog({ config, run: fakeRun(), substrate: undefined }),
      );
      try {
        const { tools } = await session.client.listTools();
        const byName = new Map(tools.map((tool) => [tool.name, tool]));
        expect(tools.map((tool) => tool.name).sort()).toEqual(EXPECTED_NAMES);
        expect(byName.get("swarm_status")?.annotations?.readOnlyHint).toBe(true);
        expect(byName.get("swarm_plan")?.annotations?.readOnlyHint).toBe(false);
        expect(byName.get("memory_brief")?.description).toContain(
          "Unavailable: SUBSTRATE_TOKEN is not set.",
        );
        expect(byName.get("swarm_status")?.description).not.toContain("Unavailable");
      } finally {
        await session.close();
      }
    });
  });

  it("names the missing module root in the description of its tools", async () => {
    await withFixture(async (fixture) => {
      const config = loadConfig({ DUET_REPO_ROOTS: fixture.repoRoot });
      const session = await connect(
        createCatalog({ config, run: fakeRun(), substrate: undefined }),
      );
      try {
        const { tools } = await session.client.listTools();
        const status = tools.find((tool) => tool.name === "swarm_status");
        expect(status?.description).toContain("Unavailable: SWARM_ROOT is not set.");
      } finally {
        await session.close();
      }
    });
  });

  it("refuses an unknown tool name as a protocol error", async () => {
    await withFixture(async () => {
      const session = await connect(
        createCatalog({ config: loadConfig({}), run: fakeRun(), substrate: undefined }),
      );
      try {
        await expect(
          session.client.callTool({ name: "rm_everything", arguments: {} }),
        ).rejects.toThrow(/unknown tool/);
      } finally {
        await session.close();
      }
    });
  });

  it("returns an argument problem as a tool error and never starts the script", async () => {
    await withFixture(async (fixture) => {
      const run = fakeRun();
      const config = loadConfig({
        DUET_REPO_ROOTS: fixture.repoRoot,
        SWARM_ROOT: fixture.swarmRoot,
      });
      const session = await connect(createCatalog({ config, run, substrate: undefined }));
      try {
        const result = await session.client.callTool({ name: "swarm_status", arguments: {} });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toBe("missing required argument: repo");
        expect(run).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    });
  });

  it("refuses a call to a tool whose module root is not configured", async () => {
    await withFixture(async (fixture) => {
      const run = fakeRun();
      const config = loadConfig({ DUET_REPO_ROOTS: fixture.repoRoot });
      const session = await connect(createCatalog({ config, run, substrate: undefined }));
      try {
        const result = await session.client.callTool({
          name: "swarm_status",
          arguments: { repo: fixture.repo },
        });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("SWARM_ROOT is not set");
        expect(run).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    });
  });

  it("turns a thrown error into a tool error with secret values removed", async () => {
    await withFixture(async (fixture) => {
      const run = vi.fn(async (): Promise<ProcessResult> => {
        throw new Error(`spawn failed while reading ${SECRET}`);
      });
      const config = loadConfig({
        DUET_REPO_ROOTS: fixture.repoRoot,
        SWARM_ROOT: fixture.swarmRoot,
        SUBSTRATE_TOKEN: SECRET,
      });
      const session = await connect(createCatalog({ config, run, substrate: undefined }));
      try {
        const result = await session.client.callTool({
          name: "swarm_status",
          arguments: { repo: fixture.repo },
        });
        expect(result.isError).toBe(true);
        const text = textOf(result);
        expect(text).toBe("swarm_status failed: spawn failed while reading [redacted]");
        expect(text).not.toContain(SECRET);
      } finally {
        await session.close();
      }
    });
  });
});
