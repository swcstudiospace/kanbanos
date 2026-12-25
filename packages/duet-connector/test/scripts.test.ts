import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { runProcess, type ProcessOptions } from "../src/exec.js";
import { createCatalog, type Catalog } from "../src/tools/catalog.js";
import type { ToolDef } from "../src/tools/types.js";
import { fakeRun, makeFixture, textOf, type Fixture } from "./fixture.js";

const SECRET = "substrate-secret-value";

async function entry(catalog: Catalog, name: string): Promise<ToolDef> {
  const found = await catalog.get(name);
  if (found === undefined) throw new Error(`tool not listed: ${name}`);
  return found.def;
}

function envFor(fixture: Fixture, extra: Record<string, string> = {}): Record<string, string> {
  return {
    DUET_REPO_ROOTS: fixture.repoRoot,
    SWARM_ROOT: fixture.swarmRoot,
    GSD_PSTACK_ROOT: fixture.gsdRoot,
    SUBSTRATE_TOKEN: SECRET,
    ...extra,
  };
}

describe("script tools, real child process", () => {
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await makeFixture();
  });

  afterEach(async () => {
    await fixture.cleanup();
  });

  it("runs the swarm script with a fixed argument vector in the repository", async () => {
    const catalog = createCatalog({
      config: loadConfig(envFor(fixture)),
      run: runProcess,
      substrate: undefined,
    });
    const tool = await entry(catalog, "swarm_status");
    const result = await tool.run({ repo: fixture.repo }, catalog.context);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      argv: ["--repo", fixture.repo, "--json"],
      cwd: fixture.repo,
    });
  });

  it("passes a plan brief as one argument, never through a shell", async () => {
    const catalog = createCatalog({
      config: loadConfig(envFor(fixture)),
      run: runProcess,
      substrate: undefined,
    });
    const brief = "add a route; rm -rf $HOME `id` && echo pwned";
    const tool = await entry(catalog, "swarm_plan");
    const result = await tool.run(
      { repo: fixture.repo, brief, pattern: "feature", risk_class: "low" },
      catalog.context,
    );
    expect(result.structuredContent).toEqual({
      argv: [
        "--repo",
        fixture.repo,
        "--brief-text",
        brief,
        "--pattern",
        "feature",
        "--risk-class",
        "low",
        "--json",
      ],
      cwd: fixture.repo,
    });
  });

  it("returns the core scripts' JSON object as structured content", async () => {
    const catalog = createCatalog({
      config: loadConfig(envFor(fixture)),
      run: runProcess,
      substrate: undefined,
    });
    const tool = await entry(catalog, "gsd_planning_stats");
    const result = await tool.run({ repo: fixture.repo }, catalog.context);
    expect(result.structuredContent).toEqual({ argv: ["--root", fixture.repo], cwd: fixture.repo });
  });

  it("passes a changed-paths file to blast_radius_scan after resolving it inside the repository", async () => {
    const changed = join(fixture.repo, "changed.txt");
    await writeFile(changed, "src/server.ts\n", "utf8");
    const catalog = createCatalog({
      config: loadConfig(envFor(fixture)),
      run: runProcess,
      substrate: undefined,
    });
    const tool = await entry(catalog, "gsd_blast_radius_scan");
    const result = await tool.run({ repo: fixture.repo, changed_file: changed }, catalog.context);
    expect(result.structuredContent).toEqual({
      argv: ["--root", fixture.repo, "--changed", changed],
      cwd: fixture.repo,
    });
  });

  it("refuses a changed-paths file that lies outside the repository", async () => {
    const outsideFile = join(fixture.outside, "changed.txt");
    await writeFile(outsideFile, "src/server.ts\n", "utf8");
    const run = fakeRun();
    const catalog = createCatalog({
      config: loadConfig(envFor(fixture)),
      run,
      substrate: undefined,
    });
    const tool = await entry(catalog, "gsd_blast_radius_scan");
    const result = await tool.run(
      { repo: fixture.repo, changed_file: outsideFile },
      catalog.context,
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("file is outside the repository");
    expect(textOf(result)).not.toContain(fixture.outside);
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses a repository outside every root without echoing its path or starting a process", async () => {
    const run = fakeRun();
    const catalog = createCatalog({
      config: loadConfig(envFor(fixture)),
      run,
      substrate: undefined,
    });
    const tool = await entry(catalog, "swarm_status");
    const result = await tool.run({ repo: fixture.outside }, catalog.context);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("outside every root");
    expect(textOf(result)).not.toContain(fixture.outside);
    expect(run).not.toHaveBeenCalled();
  });

  it("reports a script missing from the checkout without starting anything", async () => {
    const catalog = createCatalog({
      config: loadConfig(envFor(fixture, { SWARM_ROOT: fixture.emptyRoot })),
      run: runProcess,
      substrate: undefined,
    });
    const tool = await entry(catalog, "swarm_status");
    const result = await tool.run({ repo: fixture.repo }, catalog.context);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "script not found in the configured checkout: scripts/orch_status.py",
    );
  });

  it("refuses an argument the schema does not declare", async () => {
    const catalog = createCatalog({
      config: loadConfig(envFor(fixture)),
      run: runProcess,
      substrate: undefined,
    });
    const tool = await entry(catalog, "swarm_status");
    const result = await tool.run({ repo: fixture.repo, extra: "x" }, catalog.context);
    expect(textOf(result)).toBe("unknown argument: extra");
  });
});

describe("script tools, fake process runner", () => {
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await makeFixture();
  });

  afterEach(async () => {
    await fixture.cleanup();
  });

  it("treats exit 1 as findings: the result stays a success and says so", async () => {
    const run = fakeRun({ exitCode: 1, stdout: "{}" });
    const catalog = createCatalog({
      config: loadConfig(envFor(fixture)),
      run,
      substrate: undefined,
    });
    const tool = await entry(catalog, "swarm_status");
    const result = await tool.run({ repo: fixture.repo }, catalog.context);
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("exit code 1: the script reported findings");
  });

  it("treats exit 2 as an error and removes the substrate token from the excerpt", async () => {
    const run = fakeRun({ exitCode: 2, stdout: "", stderr: `taxonomy error near ${SECRET}` });
    const catalog = createCatalog({
      config: loadConfig(envFor(fixture)),
      run,
      substrate: undefined,
    });
    const tool = await entry(catalog, "swarm_status");
    const result = await tool.run({ repo: fixture.repo }, catalog.context);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "swarm_status failed with exit code 2: taxonomy error near [redacted]",
    );
  });

  it("reports a killed process with no exit code as an error", async () => {
    const run = fakeRun({ exitCode: null, stdout: "", stderr: "" });
    const catalog = createCatalog({
      config: loadConfig(envFor(fixture)),
      run,
      substrate: undefined,
    });
    const tool = await entry(catalog, "swarm_status");
    const result = await tool.run({ repo: fixture.repo }, catalog.context);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("failed with exit code null");
  });

  it("treats exit 1 with no stdout as a crash, not findings", async () => {
    const run = fakeRun({
      exitCode: 1,
      stdout: "",
      stderr: "Traceback: ImportError in swarm._native",
    });
    const catalog = createCatalog({
      config: loadConfig(envFor(fixture)),
      run,
      substrate: undefined,
    });
    const tool = await entry(catalog, "gsd_planning_health");
    const result = await tool.run({ repo: fixture.repo }, catalog.context);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "gsd_planning_health exited 1 without a report: Traceback: ImportError in swarm._native",
    );
  });

  it("requires a changed-paths file for blast_radius_scan", async () => {
    const run = fakeRun();
    const catalog = createCatalog({
      config: loadConfig(envFor(fixture)),
      run,
      substrate: undefined,
    });
    const tool = await entry(catalog, "gsd_blast_radius_scan");
    const result = await tool.run({ repo: fixture.repo }, catalog.context);
    expect(textOf(result)).toBe("missing required argument: changed_file");
    expect(run).not.toHaveBeenCalled();
  });

  it("reports a timeout as an error", async () => {
    const run = fakeRun({ exitCode: null, timedOut: true });
    const catalog = createCatalog({
      config: loadConfig(envFor(fixture)),
      run,
      substrate: undefined,
    });
    const tool = await entry(catalog, "swarm_status");
    const result = await tool.run({ repo: fixture.repo }, catalog.context);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("timed out after 120 s");
  });

  it("reports truncated output as an error rather than a partial answer", async () => {
    const run = fakeRun({ exitCode: 0, stdout: '{"partial":', truncated: true });
    const catalog = createCatalog({
      config: loadConfig(envFor(fixture)),
      run,
      substrate: undefined,
    });
    const tool = await entry(catalog, "swarm_status");
    const result = await tool.run({ repo: fixture.repo }, catalog.context);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("exceeded 262144 bytes");
  });

  it("refuses JSON-expecting output that is not a JSON object", async () => {
    const catalog = createCatalog({
      config: loadConfig(envFor(fixture)),
      run: fakeRun({ stdout: "not json" }),
      substrate: undefined,
    });
    const tool = await entry(catalog, "swarm_status");
    const result = await tool.run({ repo: fixture.repo }, catalog.context);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("swarm_status did not print a JSON object");
  });

  it("refuses JSON-expecting output that parses to an array or a scalar", async () => {
    for (const stdout of ["[1, 2]", "42", "null"]) {
      const catalog = createCatalog({
        config: loadConfig(envFor(fixture)),
        run: fakeRun({ stdout }),
        substrate: undefined,
      });
      const tool = await entry(catalog, "swarm_status");
      const result = await tool.run({ repo: fixture.repo }, catalog.context);
      expect(result.isError, `stdout ${stdout}`).toBe(true);
      expect(textOf(result), `stdout ${stdout}`).toBe("swarm_status did not print a JSON object");
    }
  });

  it("does not hand the server's bearer tokens to the child process", async () => {
    const saved = { substrate: process.env.SUBSTRATE_TOKEN, duet: process.env.DUET_MCP_TOKEN };
    process.env.SUBSTRATE_TOKEN = SECRET;
    process.env.DUET_MCP_TOKEN = "duet-bearer-value";
    try {
      const run = fakeRun();
      const catalog = createCatalog({
        config: loadConfig(envFor(fixture)),
        run,
        substrate: undefined,
      });
      const tool = await entry(catalog, "gsd_planning_health");
      await tool.run({ repo: fixture.repo }, catalog.context);
      const options = run.mock.calls[0]?.[0] as ProcessOptions | undefined;
      expect(options).toBeDefined();
      expect(options?.env).not.toHaveProperty("SUBSTRATE_TOKEN");
      expect(options?.env).not.toHaveProperty("DUET_MCP_TOKEN");
      expect(options?.args).toEqual([
        expect.stringMatching(/planning_health\.py$/),
        "--root",
        fixture.repo,
      ]);
      expect(options?.cwd).toBe(fixture.repo);
    } finally {
      restore("SUBSTRATE_TOKEN", saved.substrate);
      restore("DUET_MCP_TOKEN", saved.duet);
    }
  });
});

function restore(key: "SUBSTRATE_TOKEN" | "DUET_MCP_TOKEN", value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
